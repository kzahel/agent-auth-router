// Zero-dependency streaming RFC 6455 WebSocket proxy for provider inference
// routes (Codex `/codex/responses`). Handles gateway auth, pool selection,
// credential injection, single 401 upgrade recovery, bidirectional frame
// streaming with O(1) memory and backpressure, per-turn revocation/disable
// checks, and passive per-turn bytes/usage metering.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { CredentialUnavailable, ProviderTurnedOff, type CredentialCoordinator } from "./coordinator.ts";
import { clientSessionId } from "./events.ts";
import { authorize } from "./gateway-auth.ts";
import { inspectFramedMetadata, turnMetadataModel } from "./inspect.ts";
import { errorText, log } from "./log.ts";
import type { RequestHandle, RequestStart } from "./metrics.ts";
import { ADAPTERS, relayableResponseHeaders, type ProviderAdapter, type Route } from "./providers.ts";
import { isProvider, providerDisabledMessage, type GatewayClientRecord, type Limits, type Provider, type UpstreamCredential } from "./types.ts";
import { UsageTap } from "./usage.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_RELAYED_ERROR_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 2_000;
const CLIENT_META_HEAD_BYTES = 64 * 1024;
const CLIENT_META_TAIL_BYTES = 64 * 1024;
const VALID_SUBPROTOCOL = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FINAL_WS_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete", "error"]);

export interface WsProxyDeps {
  limits: Limits;
  origins: ReadonlyMap<Provider, URL>;
  clients: () => readonly GatewayClientRecord[];
  coordinators: ReadonlyMap<string, CredentialCoordinator>;
  onProviderResponse?: ((accountId: string, status: number, retryAfter?: string, headers?: IncomingHttpHeaders, requestId?: string) => void) | undefined;
  onCyberAccessResponse?: ((observation: { accountId: string; model: string; program: string; status: number; requestId: string }) => void) | undefined;
  observer?: { begin(start: RequestStart): RequestHandle } | undefined;
  describeClient?: ((client: GatewayClientRecord) => { name: string; poolId?: string | undefined; bindingId?: string | undefined }) | undefined;
  providerEnabled?: ((provider: Provider) => boolean) | undefined;
  sessionAccount?: ((input: { client: GatewayClientRecord; provider: Provider; poolId: string; sessionId: string | undefined; model: () => string | undefined }) => Promise<string>) | undefined;
  errorBody: (provider: Provider | undefined, status: number, message: string) => string;
  enterActive: () => boolean;
  leaveActive: () => void;
}

class UpgradeHttpError extends Error {
  readonly status: number;
  readonly headers: OutgoingHttpHeaders;
  constructor(status: number, message: string, headers: OutgoingHttpHeaders = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export function wsAcceptKey(key: string): string {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

function statusReason(status: number): string {
  return http.STATUS_CODES[status] ?? "Error";
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]/g, " ");
}

function writeSocketHttpResponse(socket: Duplex, status: number, headers: OutgoingHttpHeaders, body: Buffer | string): void {
  if (socket.destroyed) return;
  const payload = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const lines = [`HTTP/1.1 ${status} ${statusReason(status)}`];
  let hasContentLength = false;
  let hasConnection = false;
  for (const [name, raw] of Object.entries(headers)) {
    if (raw === undefined) continue;
    const lower = name.toLowerCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(lower)) continue;
    if (lower === "content-length") hasContentLength = true;
    if (lower === "connection") hasConnection = true;
    const values = Array.isArray(raw) ? raw : [String(raw)];
    for (const v of values) lines.push(`${name}: ${sanitizeHeaderValue(v)}`);
  }
  if (!hasConnection) lines.push("connection: close");
  if (!hasContentLength) lines.push(`content-length: ${payload.length}`);
  lines.push("", "");
  socket.write(lines.join("\r\n"));
  if (payload.length) socket.write(payload);
  socket.end();
}

function parseSubprotocols(header: string | string[] | undefined): string[] {
  const raw = Array.isArray(header) ? header.join(",") : header ?? "";
  return raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0 && VALID_SUBPROTOCOL.test(s));
}

function validateUpgradeHeaders(req: IncomingMessage): { clientKey: string; protocols: string[] } {
  const key = req.headers["sec-websocket-key"];
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  const connection = String(req.headers.connection ?? "").toLowerCase().split(",").map((s) => s.trim());
  if (req.method !== "GET" || upgrade !== "websocket" || !connection.includes("upgrade")
    || req.headers["sec-websocket-version"] !== "13"
    || typeof key !== "string" || Buffer.from(key, "base64").length !== 16) {
    throw new UpgradeHttpError(400, "invalid websocket upgrade request");
  }
  return { clientKey: key, protocols: parseSubprotocols(req.headers["sec-websocket-protocol"]) };
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function collectBounded(stream: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on("data", (chunk: Buffer) => {
      if (size < max) chunks.push(chunk.subarray(0, max - size));
      size += chunk.length;
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

type UpstreamDialResult =
  | { kind: "upgraded"; res: IncomingMessage; socket: Duplex; head: Buffer }
  | { kind: "unauthorized"; headers: IncomingHttpHeaders; body: Buffer }
  | { kind: "http"; status: number; headers: IncomingHttpHeaders; body: Buffer }
  | { kind: "abandoned" };

function dialUpstreamWs(
  adapter: ProviderAdapter,
  route: Route,
  origin: URL,
  credential: UpstreamCredential,
  req: IncomingMessage,
  clientSocket: Duplex,
  protocols: readonly string[],
  headersTimeoutMs: number,
): Promise<UpstreamDialResult> {
  const upstreamKey = randomBytes(16).toString("base64");
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && adapter.forwardHeader(name)) headers[name] = value;
  }
  Object.assign(headers, adapter.upstreamHeaders(credential, req.headers));
  headers.connection = "Upgrade";
  headers.upgrade = "websocket";
  headers["sec-websocket-version"] = "13";
  headers["sec-websocket-key"] = upstreamKey;
  if (protocols.length) headers["sec-websocket-protocol"] = protocols.join(", ");
  // Do not negotiate permessage-deflate so framing stays plain RFC 6455 and passive metering works without per-frame deflate state.
  delete headers["sec-websocket-extensions"];

  const query = new URL(req.url ?? "/", "http://router.invalid").search;
  const transport = origin.protocol === "https:" ? https : http;

  return new Promise<UpstreamDialResult>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clientSocket.off("close", onClientClose);
      fn();
    };
    const upstreamReq = transport.request({
      protocol: origin.protocol,
      hostname: origin.hostname.replace(/^\[|\]$/g, ""),
      port: origin.port || undefined,
      method: "GET",
      path: route.upstreamPath + query,
      headers,
    });
    const timer = setTimeout(() => {
      upstreamReq.destroy(new Error("upstream websocket upgrade timed out"));
    }, headersTimeoutMs);
    const onClientClose = () => {
      upstreamReq.destroy(new Error("client closed"));
      done(() => resolve({ kind: "abandoned" }));
    };
    clientSocket.once("close", onClientClose);

    upstreamReq.on("error", (error) => done(() => reject(error)));
    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      const expected = wsAcceptKey(upstreamKey);
      if (upstreamRes.headers["sec-websocket-accept"] !== expected) {
        upstreamSocket.destroy();
        done(() => reject(new UpgradeHttpError(502, "invalid upstream websocket handshake")));
        return;
      }
      if (clientSocket.destroyed) {
        upstreamSocket.destroy();
        done(() => resolve({ kind: "abandoned" }));
        return;
      }
      done(() => resolve({ kind: "upgraded", res: upstreamRes, socket: upstreamSocket, head: upstreamHead }));
    });
    upstreamReq.on("response", (upstreamRes) => {
      const status = upstreamRes.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        upstreamRes.resume();
        done(() => reject(new UpgradeHttpError(502, "upstream redirect refused")));
        return;
      }
      collectBounded(upstreamRes, MAX_RELAYED_ERROR_BYTES).then(
        (body) => done(() => {
          if (status === 401) resolve({ kind: "unauthorized", headers: upstreamRes.headers, body });
          else resolve({ kind: "http", status, headers: upstreamRes.headers, body });
        }),
        (error) => done(() => reject(error)),
      );
    });
    upstreamReq.end();
  });
}

// --- Streaming RFC 6455 frame relay ---

function writeFrameHeader(dest: Duplex, fin: boolean, opcode: number, length: number, mask?: Buffer): boolean {
  const maskBit = mask ? 0x80 : 0;
  const baseLen = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const hdr = Buffer.allocUnsafe(baseLen + (mask ? 4 : 0));
  hdr[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (length < 126) hdr[1] = maskBit | length;
  else if (length < 65536) { hdr[1] = maskBit | 126; hdr.writeUInt16BE(length, 2); }
  else { hdr[1] = maskBit | 127; hdr.writeBigUInt64BE(BigInt(length), 2); }
  if (mask) mask.copy(hdr, baseLen);
  return dest.write(hdr);
}

function sendCloseFrame(dest: Duplex, code: number, masked: boolean): void {
  if (dest.destroyed) return;
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  const mask = masked ? randomBytes(4) : undefined;
  writeFrameHeader(dest, true, 0x8, 2, mask);
  if (mask) {
    payload[0]! ^= mask[0]!;
    payload[1]! ^= mask[1]!;
  }
  dest.write(payload);
}

interface RelayHooks {
  /** Called at the start of each frame. Returning a close code aborts the connection with that code. */
  onFrameStart?: (opcode: number, fin: boolean, payloadLength: number) => number | undefined;
  onPayloadChunk?: (opcode: number, plain: Buffer) => void;
  onFrameEnd?: (opcode: number, fin: boolean) => void;
  onProtocolError: (code: number) => void;
  onCloseFrame: () => void;
}

class StreamRelay {
  private readonly src: Duplex;
  private readonly dest: Duplex;
  private readonly expectMasked: boolean;
  private readonly sendMasked: boolean;
  private readonly maxMessageBytes: number;
  private readonly hooks: RelayHooks;
  private headerBuf: Buffer = Buffer.alloc(0);
  private inFrame = false;
  private frameFin = true;
  private frameOpcode = 0;
  private frameRemaining = 0;
  private frameOffset = 0;
  private inMask: Buffer | undefined;
  private outMask: Buffer | undefined;
  private dataOpcode: number | undefined;
  private dataBytes = 0;
  private stopped = false;
  private waitingDrain = false;
  private readonly onDrain = () => {
    this.waitingDrain = false;
    if (!this.stopped && !this.src.destroyed) this.src.resume();
  };

  constructor(options: {
    src: Duplex;
    dest: Duplex;
    expectMasked: boolean;
    sendMasked: boolean;
    maxMessageBytes: number;
    hooks: RelayHooks;
  }) {
    this.src = options.src;
    this.dest = options.dest;
    this.expectMasked = options.expectMasked;
    this.sendMasked = options.sendMasked;
    this.maxMessageBytes = options.maxMessageBytes;
    this.hooks = options.hooks;
  }

  stop(): void {
    this.stopped = true;
    this.dest.off("drain", this.onDrain);
  }

  private applyBackpressure(ok: boolean): void {
    if (!ok && !this.waitingDrain && !this.stopped && !this.src.destroyed) {
      this.waitingDrain = true;
      this.src.pause();
      this.dest.once("drain", this.onDrain);
    }
  }

  push(chunk: Buffer): void {
    if (this.stopped || chunk.length === 0) return;
    let pos = 0;
    while (!this.stopped && pos < chunk.length) {
      if (!this.inFrame) {
        // Accumulate at most 14 header bytes without copying large chunks.
        const need = Math.min(14 - this.headerBuf.length, chunk.length - pos);
        const combined = this.headerBuf.length ? Buffer.concat([this.headerBuf, chunk.subarray(pos, pos + need)]) : chunk.subarray(pos, pos + need);
        if (combined.length < 2) {
          this.headerBuf = Buffer.from(combined);
          return;
        }
        const b0 = combined[0]!;
        const b1 = combined[1]!;
        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        const lenCode = b1 & 0x7f;
        const extBytes = lenCode === 126 ? 2 : lenCode === 127 ? 8 : 0;
        const maskBytes = masked ? 4 : 0;
        const totalHeader = 2 + extBytes + maskBytes;
        if (combined.length < totalHeader) {
          this.headerBuf = Buffer.from(combined);
          return;
        }
        // Advance pos only by the bytes of `chunk` consumed by this header.
        const consumedFromChunk = totalHeader - this.headerBuf.length;
        pos += consumedFromChunk;
        this.headerBuf = Buffer.alloc(0);

        if (rsv !== 0 || masked !== this.expectMasked) {
          this.fail(1002);
          return;
        }
        let payloadLen = lenCode;
        if (lenCode === 126) payloadLen = combined.readUInt16BE(2);
        else if (lenCode === 127) {
          const big = combined.readBigUInt64BE(2);
          if (big > BigInt(this.maxMessageBytes)) { this.fail(1009); return; }
          payloadLen = Number(big);
        }

        if (opcode >= 0x8) {
          if (!fin || payloadLen > 125 || (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa)) {
            this.fail(1002);
            return;
          }
        } else {
          if (opcode === 0x0) {
            if (this.dataOpcode === undefined) { this.fail(1002); return; }
          } else if (opcode === 0x1 || opcode === 0x2) {
            if (this.dataOpcode !== undefined) { this.fail(1002); return; }
            this.dataOpcode = opcode;
            this.dataBytes = 0;
          } else {
            this.fail(1002);
            return;
          }
          if (this.dataBytes + payloadLen > this.maxMessageBytes) {
            this.fail(1009);
            return;
          }
          this.dataBytes += payloadLen;
          if (fin) {
            this.dataOpcode = undefined;
            this.dataBytes = 0;
          }
        }

        const abortCode = this.hooks.onFrameStart?.(opcode, fin, payloadLen);
        if (abortCode !== undefined) {
          this.fail(abortCode);
          return;
        }

        this.inMask = masked ? Buffer.from(combined.subarray(2 + extBytes, totalHeader)) : undefined;
        this.outMask = this.sendMasked ? randomBytes(4) : undefined;
        this.frameFin = fin;
        this.frameOpcode = opcode;
        this.frameRemaining = payloadLen;
        this.frameOffset = 0;

        if (!this.dest.destroyed) {
          this.applyBackpressure(writeFrameHeader(this.dest, fin, opcode, payloadLen, this.outMask));
        }

        if (payloadLen === 0) {
          this.hooks.onFrameEnd?.(opcode, fin);
          if (opcode === 0x8) this.hooks.onCloseFrame();
        } else {
          this.inFrame = true;
        }
        continue;
      }

      const take = Math.min(this.frameRemaining, chunk.length - pos);
      const slice = chunk.subarray(pos, pos + take);
      pos += take;

      let plain: Buffer;
      if (this.inMask) {
        plain = Buffer.allocUnsafe(take);
        const mask = this.inMask;
        const off = this.frameOffset;
        for (let i = 0; i < take; i++) plain[i] = slice[i]! ^ mask[(off + i) & 3]!;
      } else {
        plain = slice;
      }

      this.hooks.onPayloadChunk?.(this.frameOpcode, plain);

      let out: Buffer;
      if (this.outMask) {
        out = plain === slice ? Buffer.allocUnsafe(take) : plain;
        const mask = this.outMask;
        const off = this.frameOffset;
        for (let i = 0; i < take; i++) out[i] = plain[i]! ^ mask[(off + i) & 3]!;
      } else {
        out = plain;
      }

      this.frameOffset += take;
      this.frameRemaining -= take;

      if (!this.dest.destroyed) {
        this.applyBackpressure(this.dest.write(out));
      }

      if (this.frameRemaining === 0) {
        this.inFrame = false;
        const op = this.frameOpcode;
        const fin = this.frameFin;
        this.hooks.onFrameEnd?.(op, fin);
        if (op === 0x8) this.hooks.onCloseFrame();
      }
    }
  }

  private fail(code: number): void {
    this.stopped = true;
    this.hooks.onProtocolError(code);
  }
}

/** Handles one incoming WebSocket upgrade request on the inference listener. */
export function handleInferenceUpgrade(deps: WsProxyDeps, req: IncomingMessage, clientSocket: Duplex, clientHead: Buffer): void {
  clientSocket.on("error", () => { /* Prevent unhandled socket error during async upgrade. */ });
  const upgradeRequestId = randomUUID();
  const started = Date.now();
  const meta: Record<string, string | number | undefined> = { requestId: upgradeRequestId, method: req.method, transport: "ws" };

  const rawUrl = req.url ?? "";
  if (!rawUrl.startsWith("/")) {
    writeSocketHttpResponse(clientSocket, 400, { "content-type": "application/json" }, deps.errorBody(undefined, 400, "only origin-form request targets are accepted"));
    return;
  }
  const url = new URL(rawUrl, "http://router.invalid");
  const [, prefix, ...rest] = url.pathname.split("/");
  const provider = isProvider(prefix) ? prefix : undefined;
  const subpath = "/" + rest.join("/");
  const adapter = provider ? ADAPTERS[provider] : undefined;
  const route = adapter?.routes.find((candidate) => candidate.path === subpath && candidate.websocket === true);
  if (!provider || !adapter || !route) {
    clientSocket.end("HTTP/1.1 501 Not Implemented\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    return;
  }
  meta.provider = provider;
  meta.route = route.path;

  if (!deps.enterActive()) {
    writeSocketHttpResponse(clientSocket, 503, { "content-type": "application/json", "retry-after": "1" }, deps.errorBody(provider, 503, "router is at its active request limit"));
    return;
  }

  let activeReleased = false;
  const releaseActive = () => {
    if (activeReleased) return;
    activeReleased = true;
    deps.leaveActive();
  };

  const failUpgrade = (error: unknown) => {
    const httpError =
      error instanceof UpgradeHttpError
        ? error
        : error instanceof ProviderTurnedOff
          ? new UpgradeHttpError(403, error.message)
        : error instanceof CredentialUnavailable
          ? new UpgradeHttpError(
              503,
              `upstream account unavailable: ${error.message}`,
              error.retryAfterMs ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) } : {},
            )
          : new UpgradeHttpError(502, "upstream websocket upgrade failed");
    if (!(error instanceof UpgradeHttpError || error instanceof CredentialUnavailable)) meta.error = errorText(error);
    meta.status = httpError.status;
    meta.durationMs = Date.now() - started;
    log("ws.upgrade", meta);
    writeSocketHttpResponse(clientSocket, httpError.status, { "content-type": "application/json", ...httpError.headers }, deps.errorBody(provider, httpError.status, httpError.message));
    releaseActive();
  };

  (async () => {
    const decision = authorize(deps.clients(), req.headers, provider);
    if (!decision.ok) throw new UpgradeHttpError(decision.status, decision.message);
    meta.client = decision.client.name;
    const assertEnabled = () => { if (deps.providerEnabled?.(provider) === false) throw new UpgradeHttpError(403, providerDisabledMessage(provider)); };
    assertEnabled();

    const { clientKey, protocols } = validateUpgradeHeaders(req);
    const sessionId = clientSessionId(provider, req.headers, Buffer.alloc(0));

    let accountId: string;
    if (decision.poolId === undefined) accountId = decision.accountId;
    else {
      const poolId = decision.poolId;
      meta.poolId = poolId;
      assertEnabled();
      if (!deps.sessionAccount) throw new UpgradeHttpError(503, "gateway pools are unavailable");
      accountId = await deps.sessionAccount({ client: decision.client, provider, poolId, sessionId, model: () => turnMetadataModel(req.headers) })
        .catch((error: unknown) => { assertEnabled(); throw new UpgradeHttpError(statusOf(error) === 403 ? 403 : 503, error instanceof Error ? error.message : "pool selection failed"); });
    }
    meta.account = accountId;

    const coordinator = deps.coordinators.get(accountId);
    if (!coordinator || coordinator.account.provider !== provider || coordinator.account.enabled === false) {
      throw new UpgradeHttpError(503, "assigned upstream account is not available");
    }

    const origin = deps.origins.get(provider)!;
    assertEnabled();
    let credential = await coordinator.credential();
    assertEnabled();

    let attempt = await dialUpstreamWs(adapter, route, origin, credential, req, clientSocket, protocols, deps.limits.upstreamHeadersTimeoutMs);
    if (attempt.kind === "unauthorized") {
      const recovered = clientSocket.destroyed ? undefined : await coordinator.recoverFromUnauthorized(credential);
      if (recovered && clientSocket.destroyed) { releaseActive(); return; }
      if (recovered) {
        assertEnabled();
        meta.retried = 1;
        credential = recovered;
        attempt = await dialUpstreamWs(adapter, route, origin, credential, req, clientSocket, protocols, deps.limits.upstreamHeadersTimeoutMs);
      }
      if (attempt.kind === "unauthorized") {
        if (!clientSocket.destroyed) {
          if (recovered || coordinator.status().state !== "unavailable") {
            coordinator.markRejected("upstream rejected the account credential", credential);
          }
          deps.onProviderResponse?.(accountId, 401, typeof attempt.headers["retry-after"] === "string" ? attempt.headers["retry-after"] : undefined, attempt.headers, upgradeRequestId);
        }
        meta.status = 401;
        meta.upstreamStatus = 401;
        meta.durationMs = Date.now() - started;
        log("ws.upgrade", meta);
        const headers = relayableResponseHeaders(attempt.headers);
        delete headers["content-length"];
        writeSocketHttpResponse(clientSocket, 401, headers, attempt.body);
        releaseActive();
        return;
      }
    }

    if (attempt.kind === "abandoned") {
      meta.outcome = "client_closed";
      meta.durationMs = Date.now() - started;
      log("ws.upgrade", meta);
      releaseActive();
      return;
    }

    if (attempt.kind === "http") {
      deps.onProviderResponse?.(accountId, attempt.status, typeof attempt.headers["retry-after"] === "string" ? attempt.headers["retry-after"] : undefined, attempt.headers, upgradeRequestId);
      meta.status = attempt.status;
      meta.upstreamStatus = attempt.status;
      meta.durationMs = Date.now() - started;
      log("ws.upgrade", meta);
      const headers = relayableResponseHeaders(attempt.headers);
      delete headers["content-length"];
      writeSocketHttpResponse(clientSocket, attempt.status, headers, attempt.body);
      releaseActive();
      return;
    }

    // 101 Switching Protocols!
    const { res: upstreamRes, socket: upstreamSocket, head: upstreamHead } = attempt;
    deps.onProviderResponse?.(accountId, 101, undefined, upstreamRes.headers, upgradeRequestId);

    const responseLines = [
      "HTTP/1.1 101 Switching Protocols",
      "upgrade: websocket",
      "connection: Upgrade",
      `sec-websocket-accept: ${wsAcceptKey(clientKey)}`,
    ];
    const chosenProtocol = typeof upstreamRes.headers["sec-websocket-protocol"] === "string" ? upstreamRes.headers["sec-websocket-protocol"].trim() : undefined;
    if (chosenProtocol && protocols.includes(chosenProtocol)) {
      responseLines.push(`sec-websocket-protocol: ${chosenProtocol}`);
    }
    for (const [name, raw] of Object.entries(relayableResponseHeaders(upstreamRes.headers))) {
      if (raw === undefined || name.startsWith("sec-websocket-")) continue;
      const values = Array.isArray(raw) ? raw : [String(raw)];
      for (const v of values) responseLines.push(`${name}: ${sanitizeHeaderValue(v)}`);
    }
    responseLines.push("", "");
    clientSocket.write(responseLines.join("\r\n"));

    meta.status = 101;
    meta.upstreamStatus = 101;
    log("ws.upgrade", meta);

    // Bridge frames bidirectionally with passive per-turn metering.
    const described = deps.describeClient?.(decision.client) ?? { name: decision.client.name };
    const checkStillAllowed = (): boolean => {
      if (deps.providerEnabled?.(provider) === false) return false;
      if (coordinator.account.enabled === false) return false;
      const recheck = authorize(deps.clients(), req.headers, provider);
      return recheck.ok;
    };

    interface ActiveTurn {
      requestId: string;
      handle?: RequestHandle | undefined;
      tap?: UsageTap | undefined;
      cyberAccess?: { model: string; program: string } | undefined;
    }
    let currentTurn: ActiveTurn | undefined;
    let turns = 0;

    const finishTurn = (status: number, outcome?: string) => {
      const turn = currentTurn;
      if (!turn) return;
      currentTurn = undefined;
      if (turn.cyberAccess) {
        deps.onCyberAccessResponse?.({ accountId, ...turn.cyberAccess, status, requestId: turn.requestId });
      }
      try { turn.handle?.end(status, outcome); } catch (error) { log("metrics.error", { error: errorText(error) }); }
    };

    const startTurn = (): ActiveTurn => {
      if (currentTurn) finishTurn(200, "client_closed");
      turns++;
      const turnId = randomUUID();
      const turn: ActiveTurn = { requestId: turnId };
      if (deps.observer) {
        try {
          const handle = deps.observer.begin({
            provider,
            route: route.path,
            accountId,
            client: described.name,
            poolId: described.poolId ?? decision.poolId,
            bindingId: described.bindingId,
            requestId: turnId,
            sessionId,
            tapped: true,
          });
          turn.handle = handle;
          const tap: UsageTap = new UsageTap(provider, "application/json", {
            model: (model) => handle.model(model),
            attributes: (values) => handle.attributes(values),
            delta: (change) => handle.usage(change, tap.accumulator.estimated, tap.accumulator.final),
          });
          turn.tap = tap;
        } catch (error) { log("metrics.error", { error: errorText(error) }); }
      }
      currentTurn = turn;
      return turn;
    };

    // Bounded head+tail capture for client text messages (O(1) memory even for 128 MiB frames).
    let clientMsgActive = false;
    let clientHeadChunks: Buffer[] = [];
    let clientHeadBytes = 0;
    let clientTail = Buffer.alloc(0);
    let clientOverflow = false;
    let clientTextMessage = false;

    let serverTextMessage = false;
    let cleanedUp = false;
    let closeTimer: NodeJS.Timeout | undefined;
    let clientClosedClean = false;
    let upstreamClosedClean = false;

    const cleanup = (outcome: string) => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (closeTimer) clearTimeout(closeTimer);
      c2u.stop();
      u2c.stop();
      if (currentTurn) {
        const turnStatus = outcome === "upstream_error" ? 502 : 200;
        finishTurn(turnStatus, outcome === "client_closed" ? "client_closed" : undefined);
      }
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      log("ws.close", { ...meta, turns, outcome, durationMs: Date.now() - started });
      releaseActive();
    };

    const scheduleCloseCleanup = () => {
      if (clientClosedClean && upstreamClosedClean) {
        clientSocket.end();
        upstreamSocket.end();
        return;
      }
      if (!closeTimer) {
        closeTimer = setTimeout(() => cleanup("close_timeout"), CLOSE_GRACE_MS);
        closeTimer.unref();
      }
    };

    const c2u = new StreamRelay({
      src: clientSocket,
      dest: upstreamSocket,
      expectMasked: true,
      sendMasked: true,
      maxMessageBytes: deps.limits.maxBodyBytes,
      hooks: {
        onFrameStart: (opcode, _fin, payloadLength) => {
          if (opcode === 0x1) {
            if (!checkStillAllowed()) return 1008;
            clientTextMessage = true;
            clientMsgActive = true;
            clientHeadChunks = [];
            clientHeadBytes = 0;
            clientTail = Buffer.alloc(0);
            clientOverflow = false;
            const turn = startTurn();
            turn.handle?.bytesUp(payloadLength);
            turn.handle?.bytesSent(payloadLength);
          } else if (opcode === 0x0 && clientTextMessage) {
            currentTurn?.handle?.bytesUp(payloadLength);
            currentTurn?.handle?.bytesSent(payloadLength);
          } else if (opcode === 0x2) {
            clientTextMessage = false;
          }
          return undefined;
        },
        onPayloadChunk: (opcode, plain) => {
          if (!clientMsgActive || (opcode !== 0x1 && opcode !== 0x0)) return;
          if (!clientOverflow) {
            if (clientHeadBytes + plain.length <= CLIENT_META_HEAD_BYTES) {
              clientHeadChunks.push(Buffer.from(plain));
              clientHeadBytes += plain.length;
            } else {
              const remain = CLIENT_META_HEAD_BYTES - clientHeadBytes;
              if (remain > 0) {
                clientHeadChunks.push(Buffer.from(plain.subarray(0, remain)));
                clientHeadBytes += remain;
              }
              clientOverflow = true;
              clientTail = Buffer.from(plain.subarray(Math.max(0, plain.length - CLIENT_META_TAIL_BYTES)));
            }
          } else {
            if (plain.length >= CLIENT_META_TAIL_BYTES) {
              clientTail = Buffer.from(plain.subarray(plain.length - CLIENT_META_TAIL_BYTES));
            } else {
              const combined = Buffer.concat([clientTail, plain]);
              clientTail = combined.length > CLIENT_META_TAIL_BYTES ? combined.subarray(combined.length - CLIENT_META_TAIL_BYTES) : combined;
            }
          }
        },
        onFrameEnd: (opcode, fin) => {
          if (!fin || !clientMsgActive || (opcode !== 0x1 && opcode !== 0x0)) return;
          clientMsgActive = false;
          clientTextMessage = false;
          const headStr = Buffer.concat(clientHeadChunks).toString("utf8");
          const tailStr = clientOverflow ? clientTail.toString("utf8") : "";
          clientHeadChunks = [];
          clientTail = Buffer.alloc(0);
          const parsed = inspectFramedMetadata(headStr, tailStr);
          if (parsed.model) currentTurn?.handle?.model(parsed.model);
          if (parsed.cyberAccess && currentTurn) currentTurn.cyberAccess = parsed.cyberAccess;
        },
        onProtocolError: (code) => {
          sendCloseFrame(clientSocket, code, false);
          sendCloseFrame(upstreamSocket, 1000, true);
          clientSocket.end();
          upstreamSocket.end();
          cleanup(`client_protocol_${code}`);
        },
        onCloseFrame: () => {
          clientClosedClean = true;
          scheduleCloseCleanup();
        },
      },
    });

    const u2c = new StreamRelay({
      src: upstreamSocket,
      dest: clientSocket,
      expectMasked: false,
      sendMasked: false,
      maxMessageBytes: deps.limits.maxBodyBytes,
      hooks: {
        onFrameStart: (opcode, _fin, payloadLength) => {
          if (opcode === 0x1) {
            serverTextMessage = true;
            currentTurn?.handle?.bytesDown(payloadLength);
          } else if (opcode === 0x0 && serverTextMessage) {
            currentTurn?.handle?.bytesDown(payloadLength);
          } else if (opcode === 0x2) {
            serverTextMessage = false;
          }
          return undefined;
        },
        onPayloadChunk: (opcode, plain) => {
          if (!serverTextMessage || (opcode !== 0x1 && opcode !== 0x0)) return;
          if (!currentTurn?.tap) return;
          try { currentTurn.tap.push(plain); } catch (error) { currentTurn.tap = undefined; log("metrics.error", { error: errorText(error) }); }
        },
        onFrameEnd: (opcode, fin) => {
          if (!fin || !serverTextMessage || (opcode !== 0x1 && opcode !== 0x0)) return;
          serverTextMessage = false;
          if (!currentTurn?.tap) return;
          try {
            const eventType = currentTurn.tap.flushEvent();
            if (eventType && FINAL_WS_EVENTS.has(eventType)) {
              const turnStatus = eventType === "response.failed" || eventType === "error" ? 500 : 200;
              finishTurn(turnStatus);
            }
          } catch (error) {
            if (currentTurn) currentTurn.tap = undefined;
            log("metrics.error", { error: errorText(error) });
          }
        },
        onProtocolError: (code) => {
          sendCloseFrame(upstreamSocket, code, true);
          sendCloseFrame(clientSocket, 1002, false);
          clientSocket.end();
          upstreamSocket.end();
          cleanup(`upstream_protocol_${code}`);
        },
        onCloseFrame: () => {
          upstreamClosedClean = true;
          scheduleCloseCleanup();
        },
      },
    });

    const idleMs = deps.limits.streamIdleTimeoutMs;
    const setIdle = (sock: Duplex) => {
      const candidate = sock as Duplex & { setTimeout?: (ms: number, cb: () => void) => void };
      candidate.setTimeout?.(idleMs, () => cleanup("idle_timeout"));
    };
    setIdle(clientSocket);
    setIdle(upstreamSocket);

    clientSocket.on("data", (chunk: Buffer) => c2u.push(chunk));
    upstreamSocket.on("data", (chunk: Buffer) => u2c.push(chunk));
    clientSocket.on("error", () => cleanup("client_error"));
    upstreamSocket.on("error", () => cleanup("upstream_error"));
    clientSocket.on("end", () => cleanup(clientClosedClean || upstreamClosedClean ? "closed" : "client_closed"));
    upstreamSocket.on("end", () => cleanup(clientClosedClean || upstreamClosedClean ? "closed" : "upstream_closed"));
    clientSocket.on("close", () => cleanup(clientClosedClean || upstreamClosedClean ? "closed" : "client_closed"));
    upstreamSocket.on("close", () => cleanup(clientClosedClean || upstreamClosedClean ? "closed" : "upstream_closed"));

    if (clientHead.length) c2u.push(clientHead);
    if (upstreamHead.length) u2c.push(upstreamHead);
  })().catch(failUpgrade);
}

// Zero-dependency streaming RFC 6455 WebSocket proxy for provider inference
// routes (Codex `/codex/responses`). Handles gateway auth, pool selection,
// credential injection, single 401 upgrade recovery, bidirectional frame
// streaming with O(1) memory and backpressure, per-turn revocation/disable
// checks, and passive per-turn bytes/usage metering.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { TextDecoder } from "node:util";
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
const MAX_PRE_UPGRADE_HEAD_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 2_000;
const CLIENT_META_HEAD_BYTES = 64 * 1024;
const CLIENT_META_TAIL_BYTES = 64 * 1024;
const VALID_SUBPROTOCOL = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FINAL_WS_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete", "error"]);
const MAX_MESSAGE_BYTES_HEADER = "x-codex-websocket-max-message-bytes";
/** RFC 6455 §7.4.1: the endpoint is going away (server shutdown or restart). */
export const WS_CLOSE_GOING_AWAY = 1001;

/**
 * The router refuses client frames larger than `maxBodyBytes` with 1009, so an
 * upstream that advertises a larger per-message limit is clamped to ours. A
 * value that is not a plain decimal integer is relayed unchanged: it is not a
 * limit this router can compare, and the client parses it as it would without
 * the router.
 */
export function clampMaxMessageBytesHeader(value: string, maxBodyBytes: number): string {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return value;
  return Number(trimmed) > maxBodyBytes ? String(maxBodyBytes) : value;
}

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
  sessionAccount?: ((input: { client: GatewayClientRecord; provider: Provider; poolId: string; sessionId: string | undefined; model: () => string | undefined; requireModel?: boolean }) => Promise<string>) | undefined;
  poolHasMember?: ((poolId: string, provider: Provider, accountId: string) => boolean) | undefined;
  errorBody: (provider: Provider | undefined, status: number, message: string) => string;
  /**
   * Admits a new upgrade. On success the slot holds one active-request unit for
   * the handshake and one open-connection unit; otherwise `message` explains the
   * 503 (draining, active request limit or WebSocket connection limit).
   */
  admitUpgrade: () => { ok: true; slot: WsConnectionSlot } | { ok: false; message: string };
}

/**
 * Router-side accounting for one upgraded connection. Active work
 * (`activeRequests()`) covers the handshake and each running turn; an idle open
 * connection holds only its connection-capacity unit, so it never blocks an idle
 * `aar restart`. All methods are idempotent.
 */
export interface WsConnectionSlot {
  /** Releases the handshake's active-request unit once bridged or failed. */
  handshakeDone(): void;
  /** True once the router drains or closes; a pending handshake is then refused. */
  draining(): boolean;
  /** Registers the bridged connection's drain hook; it runs at once if already draining. */
  bridged(onDrain: () => void): void;
  /** A client turn-start message began; counts as active until `turnEnded`. */
  turnStarted(): void;
  /** The turn reached a terminal event, was superseded, or the socket closed. */
  turnEnded(): void;
  /** Releases every unit the slot still holds. */
  release(): void;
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
  if (socket.destroyed || socket.writableEnded) return;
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
  endRefusedSocket(socket);
}

/**
 * Ends a socket refused before any bridge. The listener allows half-open sockets,
 * so a client that never closes its side is destroyed after CLOSE_GRACE_MS; that
 * keeps a graceful drain bounded without risking a reset before the reply is read.
 */
function endRefusedSocket(socket: Duplex, data?: string): void {
  socket.once("finish", () => setTimeout(() => socket.destroy(), CLOSE_GRACE_MS).unref());
  socket.end(data);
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

function isValidWireCloseCode(code: number): boolean {
  if (code >= 1000 && code <= 1014) return code !== 1004 && code !== 1005 && code !== 1006;
  return code >= 3000 && code <= 4999;
}

/** Drops trailing incomplete UTF-8 lead/continuation bytes so slicing a head buffer never splits a code point. */
function trimUtf8Head(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  // Walk back over at most 3 continuation bytes (10xxxxxx).
  let cont = 0;
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80 && cont < 3) { i--; cont++; }
  if (i < 0) return buf;
  const lead = buf[i]!;
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf.subarray(0, i);
  return buf.length - i < expected ? buf.subarray(0, i) : buf;
}

/** Drops leading UTF-8 continuation bytes so slicing a tail buffer starts on a code-point boundary. */
function trimUtf8Tail(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length && (buf[i]! & 0xc0) === 0x80) i++;
  return i > 0 ? buf.subarray(i) : buf;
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
  query: string,
  credential: UpstreamCredential,
  req: IncomingMessage,
  clientSocket: Duplex,
  protocols: readonly string[],
  headersTimeoutMs: number,
): Promise<UpstreamDialResult> {
  if (clientSocket.destroyed || clientSocket.readableEnded) {
    return Promise.resolve({ kind: "abandoned" });
  }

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

  const transport = origin.protocol === "https:" ? https : http;

  return new Promise<UpstreamDialResult>((resolve, reject) => {
    let settled = false;
    let activeRes: IncomingMessage | undefined;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clientSocket.off("close", onClientClose);
      clientSocket.off("end", onClientClose);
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
      done(() => resolve({ kind: "abandoned" }));
      activeRes?.destroy();
      upstreamReq.destroy(new Error("client closed"));
    };
    clientSocket.once("close", onClientClose);
    clientSocket.once("end", onClientClose);

    upstreamReq.on("error", (error) => done(() => reject(error)));
    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      const expected = wsAcceptKey(upstreamKey);
      const upgrade = String(upstreamRes.headers.upgrade ?? "").trim().toLowerCase();
      const connectionTokens = String(upstreamRes.headers.connection ?? "").toLowerCase().split(/,\s*/).map((s) => s.trim());
      const hasValidUpgrade = upgrade === "websocket" && connectionTokens.includes("upgrade");
      const hasUnsolicitedExt = upstreamRes.headers["sec-websocket-extensions"] !== undefined;
      const protoHeader = upstreamRes.headers["sec-websocket-protocol"];
      const hasInvalidProto = (() => {
        if (protoHeader === undefined) return false;
        if (protocols.length === 0 || Array.isArray(protoHeader)) return true;
        const trimmed = protoHeader.trim();
        return trimmed.length === 0 || !protocols.includes(trimmed);
      })();
      if (!hasValidUpgrade || upstreamRes.headers["sec-websocket-accept"] !== expected || hasUnsolicitedExt || hasInvalidProto) {
        done(() => reject(new UpgradeHttpError(502, "invalid upstream websocket handshake")));
        upstreamSocket.destroy();
        return;
      }
      if (clientSocket.destroyed || clientSocket.readableEnded) {
        done(() => resolve({ kind: "abandoned" }));
        upstreamSocket.destroy();
        return;
      }
      done(() => resolve({ kind: "upgraded", res: upstreamRes, socket: upstreamSocket, head: upstreamHead }));
    });
    upstreamReq.on("response", (upstreamRes) => {
      activeRes = upstreamRes;
      const status = upstreamRes.statusCode ?? 502;
      if (status < 200) {
        done(() => reject(new UpgradeHttpError(502, "invalid upstream websocket handshake")));
        upstreamRes.destroy();
        upstreamReq.destroy();
        return;
      }
      if (status >= 300 && status < 400) {
        done(() => reject(new UpgradeHttpError(502, "upstream redirect refused")));
        upstreamRes.destroy();
        upstreamReq.destroy();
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

function writeFullFrame(dest: Duplex, fin: boolean, opcode: number, plainPayload: Buffer, sendMasked: boolean): boolean {
  const mask = sendMasked ? randomBytes(4) : undefined;
  let ok = writeFrameHeader(dest, fin, opcode, plainPayload.length, mask);
  if (plainPayload.length > 0) {
    let out: Buffer;
    if (mask) {
      out = Buffer.allocUnsafe(plainPayload.length);
      for (let i = 0; i < plainPayload.length; i++) out[i] = plainPayload[i]! ^ mask[i & 3]!;
    } else {
      out = plainPayload;
    }
    ok = dest.write(out) && ok;
  }
  return ok;
}

function sendCloseFrame(dest: Duplex, code: number, masked: boolean): void {
  if (dest.destroyed || dest.writableEnded) return;
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  writeFullFrame(dest, true, 0x8, payload, masked);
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
  private frameIsText = false;
  private frameIsClose = false;
  private closePayload: Buffer[] = [];
  private frameRemaining = 0;
  private frameOffset = 0;
  private inMask: Buffer | undefined;
  private outMask: Buffer | undefined;
  private dataOpcode: number | undefined;
  private dataBytes = 0;
  private textDecoder: TextDecoder | undefined;
  private destMidFrame = false;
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

  isMidFrame(): boolean {
    return this.destMidFrame;
  }

  private applyBackpressure(ok: boolean): void {
    if (!ok && !this.waitingDrain && !this.stopped && !this.src.destroyed) {
      this.waitingDrain = true;
      this.src.pause();
      this.dest.once("drain", this.onDrain);
    }
  }

  private validateAndForwardClose(payload: Buffer): boolean {
    if (payload.length === 1) {
      this.fail(1002);
      return false;
    }
    if (payload.length >= 2) {
      const code = payload.readUInt16BE(0);
      if (!isValidWireCloseCode(code)) {
        this.fail(1002);
        return false;
      }
      if (payload.length > 2) {
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(2));
        } catch {
          this.fail(1007);
          return false;
        }
      }
    }
    if (!this.dest.destroyed && !this.dest.writableEnded) {
      this.applyBackpressure(writeFullFrame(this.dest, true, 0x8, payload, this.sendMasked));
    }
    this.hooks.onFrameEnd?.(0x8, true);
    // RFC 6455 §5.5.1: once a Close frame has been sent in this direction, stop forwarding further frames.
    this.stop();
    this.hooks.onCloseFrame();
    return true;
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
        if (lenCode === 126) {
          payloadLen = combined.readUInt16BE(2);
          if (payloadLen < 126) { this.fail(1002); return; }
        } else if (lenCode === 127) {
          // RFC 6455 §5.2: most significant bit MUST be 0 (protocol error 1002, not 1009).
          if ((combined[2]! & 0x80) !== 0) { this.fail(1002); return; }
          const big = combined.readBigUInt64BE(2);
          if (big < 65536n) { this.fail(1002); return; }
          if (big > BigInt(this.maxMessageBytes)) { this.fail(1009); return; }
          payloadLen = Number(big);
        }

        let isTextFrame = false;
        if (opcode >= 0x8) {
          if (!fin || payloadLen > 125 || (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa)) {
            this.fail(1002);
            return;
          }
          if (opcode === 0x8 && payloadLen === 1) {
            this.fail(1002);
            return;
          }
        } else {
          if (opcode === 0x0) {
            if (this.dataOpcode === undefined) { this.fail(1002); return; }
            isTextFrame = this.dataOpcode === 0x1;
          } else if (opcode === 0x1 || opcode === 0x2) {
            if (this.dataOpcode !== undefined) { this.fail(1002); return; }
            this.dataOpcode = opcode;
            this.dataBytes = 0;
            isTextFrame = opcode === 0x1;
            if (isTextFrame) this.textDecoder = new TextDecoder("utf-8", { fatal: true });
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
        // A hook may stop the relay (for example a graceful drain); forward nothing more.
        if (this.stopped) return;

        this.inMask = masked ? Buffer.from(combined.subarray(2 + extBytes, totalHeader)) : undefined;
        this.frameFin = fin;
        this.frameOpcode = opcode;
        this.frameIsText = isTextFrame;
        this.frameIsClose = opcode === 0x8;
        this.frameRemaining = payloadLen;
        this.frameOffset = 0;

        if (this.frameIsClose) {
          this.closePayload = [];
          this.outMask = undefined;
          if (payloadLen === 0) {
            this.validateAndForwardClose(Buffer.alloc(0));
            return;
          }
          this.inFrame = true;
          continue;
        }

        if (payloadLen === 0) {
          if (isTextFrame && fin && this.textDecoder) {
            try {
              this.textDecoder.decode(new Uint8Array(0), { stream: false });
            } catch {
              this.textDecoder = undefined;
              this.fail(1007);
              return;
            }
            this.textDecoder = undefined;
          }
          this.outMask = this.sendMasked ? randomBytes(4) : undefined;
          if (!this.dest.destroyed && !this.dest.writableEnded) {
            this.applyBackpressure(writeFrameHeader(this.dest, fin, opcode, 0, this.outMask));
          }
          this.hooks.onFrameEnd?.(opcode, fin);
          continue;
        }

        this.outMask = this.sendMasked ? randomBytes(4) : undefined;
        if (!this.dest.destroyed && !this.dest.writableEnded) {
          this.destMidFrame = true;
          this.applyBackpressure(writeFrameHeader(this.dest, fin, opcode, payloadLen, this.outMask));
        }
        this.inFrame = true;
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

      this.frameOffset += take;
      this.frameRemaining -= take;

      if (this.frameIsClose) {
        this.closePayload.push(Buffer.from(plain));
        if (this.frameRemaining === 0) {
          this.inFrame = false;
          const payload = Buffer.concat(this.closePayload);
          this.closePayload = [];
          this.validateAndForwardClose(payload);
          return;
        }
        continue;
      }

      if (this.frameIsText && this.textDecoder) {
        const endOfMessage = this.frameFin && this.frameRemaining === 0;
        try {
          this.textDecoder.decode(plain, { stream: !endOfMessage });
        } catch {
          this.textDecoder = undefined;
          this.fail(1007);
          return;
        }
        if (endOfMessage) this.textDecoder = undefined;
      }

      this.hooks.onPayloadChunk?.(this.frameOpcode, plain);

      let out: Buffer;
      if (this.outMask) {
        out = plain === slice ? Buffer.allocUnsafe(take) : plain;
        const mask = this.outMask;
        const off = this.frameOffset - take;
        for (let i = 0; i < take; i++) out[i] = plain[i]! ^ mask[(off + i) & 3]!;
      } else {
        out = plain;
      }

      if (!this.dest.destroyed && !this.dest.writableEnded) {
        this.applyBackpressure(this.dest.write(out));
      }

      if (this.frameRemaining === 0) {
        this.inFrame = false;
        this.destMidFrame = false;
        const op = this.frameOpcode;
        const fin = this.frameFin;
        this.hooks.onFrameEnd?.(op, fin);
      }
    }
  }

  private fail(code: number): void {
    this.stop();
    this.hooks.onProtocolError(code);
  }
}

function turnResultForClose(outcome: string): { status: number; outcome?: string } {
  if (outcome === "client_closed" || outcome === "client_error" || outcome === "closed" || outcome === "close_timeout") {
    return { status: 499, outcome: "client_closed" };
  }
  if (outcome === "idle_timeout") return { status: 504 };
  if (outcome === "going_away") return { status: 503 };
  if (outcome === "client_protocol_1008") return { status: 403 };
  if (outcome === "client_protocol_1009") return { status: 413 };
  if (outcome.startsWith("client_protocol_")) return { status: 400 };
  return { status: 502 };
}

/** Handles one incoming WebSocket upgrade request on the inference listener. */
export function handleInferenceUpgrade(deps: WsProxyDeps, req: IncomingMessage, clientSocket: Duplex, clientHead: Buffer): void {
  clientSocket.on("error", () => { /* Prevent unhandled socket error during async upgrade. */ });
  const upgradeRequestId = randomUUID();
  const started = Date.now();
  const meta: Record<string, string | number | undefined> = { requestId: upgradeRequestId, method: req.method, transport: "ws" };

  let provider: Provider | undefined;
  let adapter: ProviderAdapter | undefined;
  let route: Route | undefined;
  let url: URL;
  try {
    const rawUrl = req.url ?? "";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      writeSocketHttpResponse(clientSocket, 400, { "content-type": "application/json" }, deps.errorBody(undefined, 400, "only origin-form request targets are accepted"));
      return;
    }
    try {
      url = new URL(rawUrl, "http://router.invalid");
    } catch {
      writeSocketHttpResponse(clientSocket, 400, { "content-type": "application/json" }, deps.errorBody(undefined, 400, "invalid request target"));
      return;
    }
    const [, prefix, ...rest] = url.pathname.split("/");
    provider = isProvider(prefix) ? prefix : undefined;
    const subpath = "/" + rest.join("/");
    adapter = provider ? ADAPTERS[provider] : undefined;
    route = adapter?.routes.find((candidate) => candidate.path === subpath && candidate.websocket === true);
    if (!provider || !adapter || !route) {
      endRefusedSocket(clientSocket, "HTTP/1.1 501 Not Implemented\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
  } catch (error) {
    meta.status = 400;
    meta.error = errorText(error);
    meta.durationMs = Date.now() - started;
    log("ws.upgrade", meta);
    writeSocketHttpResponse(clientSocket, 400, { "content-type": "application/json" }, deps.errorBody(undefined, 400, "invalid websocket upgrade request"));
    return;
  }

  const matchedProvider = provider;
  const matchedAdapter = adapter;
  const matchedRoute = route;
  meta.provider = matchedProvider;
  meta.route = matchedRoute.path;

  const admission = deps.admitUpgrade();
  if (!admission.ok) {
    meta.status = 503;
    meta.error = admission.message;
    meta.durationMs = Date.now() - started;
    log("ws.upgrade", meta);
    writeSocketHttpResponse(clientSocket, 503, { "content-type": "application/json", "retry-after": "1" }, deps.errorBody(matchedProvider, 503, admission.message));
    return;
  }
  const slot = admission.slot;
  // Every pre-bridge exit releases both the handshake and the connection unit.
  const releaseActive = () => slot.release();

  // Keep clientSocket paused during auth/pool/credential/dial so premature frames cannot
  // accumulate unbounded memory before 101 Switching Protocols. Node still emits "end"/"close"
  // on TCP FIN while paused; on pre-bridge disconnect we immediately drop buffered head bytes,
  // destroy clientSocket, and abort any pending upstream dial.
  clientSocket.pause();
  let clientGoneBeforeBridge = clientSocket.destroyed || clientSocket.readableEnded;
  const headTooLarge = clientHead.length > MAX_PRE_UPGRADE_HEAD_BYTES;
  let earlyClientHead: Buffer = headTooLarge ? Buffer.alloc(0) : clientHead;
  const onClientGoneBeforeBridge = () => {
    clientGoneBeforeBridge = true;
    earlyClientHead = Buffer.alloc(0);
    if (!clientSocket.destroyed) clientSocket.destroy();
  };
  if (clientGoneBeforeBridge) {
    onClientGoneBeforeBridge();
  } else {
    clientSocket.once("close", onClientGoneBeforeBridge);
    clientSocket.once("end", onClientGoneBeforeBridge);
  }
  const detachPreBridgeListeners = () => {
    clientSocket.off("close", onClientGoneBeforeBridge);
    clientSocket.off("end", onClientGoneBeforeBridge);
  };

  const abandonUpgrade = () => {
    detachPreBridgeListeners();
    earlyClientHead = Buffer.alloc(0);
    if (!clientSocket.destroyed) clientSocket.destroy();
    meta.outcome = "client_closed";
    meta.durationMs = Date.now() - started;
    log("ws.upgrade", meta);
    releaseActive();
  };

  const failUpgrade = (error: unknown) => {
    detachPreBridgeListeners();
    earlyClientHead = Buffer.alloc(0);
    if (clientGoneBeforeBridge && !(error instanceof UpgradeHttpError)) {
      meta.outcome = "client_closed";
      meta.durationMs = Date.now() - started;
      log("ws.upgrade", meta);
      releaseActive();
      return;
    }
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
    writeSocketHttpResponse(clientSocket, httpError.status, { "content-type": "application/json", ...httpError.headers }, deps.errorBody(matchedProvider, httpError.status, httpError.message));
    releaseActive();
  };

  (async () => {
    if (headTooLarge) throw new UpgradeHttpError(400, "unexpected data before websocket upgrade");
    const decision = authorize(deps.clients(), req.headers, matchedProvider);
    if (!decision.ok) throw new UpgradeHttpError(decision.status, decision.message);
    meta.client = decision.client.name;
    const assertEnabled = () => { if (deps.providerEnabled?.(matchedProvider) === false) throw new UpgradeHttpError(403, providerDisabledMessage(matchedProvider)); };
    assertEnabled();

    const { clientKey, protocols } = validateUpgradeHeaders(req);
    const sessionId = clientSessionId(matchedProvider, req.headers, Buffer.alloc(0));
    if (clientGoneBeforeBridge) { abandonUpgrade(); return; }

    let accountId: string;
    if (decision.poolId === undefined) accountId = decision.accountId;
    else {
      const poolId = decision.poolId;
      meta.poolId = poolId;
      assertEnabled();
      const headerModel = turnMetadataModel(req.headers);
      if (sessionId === undefined && headerModel === undefined) {
        throw new UpgradeHttpError(501, "websocket pool admission requires a model hint or existing session pin");
      }
      if (!deps.sessionAccount) throw new UpgradeHttpError(503, "gateway pools are unavailable");
      accountId = await deps.sessionAccount({
        client: decision.client,
        provider: matchedProvider,
        poolId,
        sessionId,
        model: () => headerModel,
        requireModel: true,
      }).catch((error: unknown) => {
        assertEnabled();
        const code = statusOf(error);
        const status = code === 403 ? 403 : code === 501 ? 501 : code === 426 ? 426 : 503;
        throw new UpgradeHttpError(status, error instanceof Error ? error.message : "pool selection failed");
      });
    }
    meta.account = accountId;
    if (clientGoneBeforeBridge) { abandonUpgrade(); return; }

    const coordinator = deps.coordinators.get(accountId);
    if (!coordinator || coordinator.account.provider !== matchedProvider || coordinator.account.enabled === false) {
      throw new UpgradeHttpError(503, "assigned upstream account is not available");
    }

    const origin = deps.origins.get(matchedProvider)!;
    assertEnabled();
    let credential = await coordinator.credential();
    assertEnabled();
    if (clientGoneBeforeBridge) { abandonUpgrade(); return; }

    let attempt = await dialUpstreamWs(matchedAdapter, matchedRoute, origin, url.search, credential, req, clientSocket, protocols, deps.limits.upstreamHeadersTimeoutMs);
    if (attempt.kind === "unauthorized") {
      const recovered = clientGoneBeforeBridge || clientSocket.destroyed ? undefined : await coordinator.recoverFromUnauthorized(credential);
      if (clientGoneBeforeBridge || clientSocket.destroyed) { abandonUpgrade(); return; }
      if (recovered) {
        assertEnabled();
        meta.retried = 1;
        credential = recovered;
        attempt = await dialUpstreamWs(matchedAdapter, matchedRoute, origin, url.search, credential, req, clientSocket, protocols, deps.limits.upstreamHeadersTimeoutMs);
      }
      if (attempt.kind === "unauthorized") {
        if (!clientGoneBeforeBridge && !clientSocket.destroyed) {
          if (recovered || coordinator.status().state !== "unavailable") {
            coordinator.markRejected("upstream rejected the account credential", credential);
          }
          deps.onProviderResponse?.(accountId, 401, typeof attempt.headers["retry-after"] === "string" ? attempt.headers["retry-after"] : undefined, attempt.headers, upgradeRequestId);
        }
        detachPreBridgeListeners();
        earlyClientHead = Buffer.alloc(0);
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
      abandonUpgrade();
      return;
    }

    if (attempt.kind === "http") {
      detachPreBridgeListeners();
      earlyClientHead = Buffer.alloc(0);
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
    if (clientGoneBeforeBridge || clientSocket.destroyed || clientSocket.readableEnded) {
      upstreamSocket.destroy();
      abandonUpgrade();
      return;
    }
    if (earlyClientHead.length + clientSocket.readableLength > MAX_PRE_UPGRADE_HEAD_BYTES) {
      upstreamSocket.destroy();
      throw new UpgradeHttpError(400, "unexpected data before websocket upgrade");
    }
    if (slot.draining()) {
      // Drain began during the handshake: refuse rather than bridge a socket about to be closed.
      upstreamSocket.destroy();
      throw new UpgradeHttpError(503, "router is shutting down", { "retry-after": "1" });
    }
    detachPreBridgeListeners();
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
      const original = Array.isArray(raw) ? raw : [String(raw)];
      // Advertise no larger per-message limit than the router's own 1009 bound.
      const values = name === MAX_MESSAGE_BYTES_HEADER ? original.map((v) => clampMaxMessageBytesHeader(v, deps.limits.maxBodyBytes)) : original;
      if (values.some((v, i) => v !== original[i])) meta.maxMessageBytesClamped = deps.limits.maxBodyBytes;
      for (const v of values) responseLines.push(`${name}: ${sanitizeHeaderValue(v)}`);
    }
    responseLines.push("", "");
    clientSocket.write(responseLines.join("\r\n"));

    meta.status = 101;
    meta.upstreamStatus = 101;
    log("ws.upgrade", meta);
    // The handshake is done; an idle bridged connection keeps only its connection unit.
    slot.handshakeDone();

    // Bridge frames bidirectionally with passive per-turn metering.
    const described = deps.describeClient?.(decision.client) ?? { name: decision.client.name };
    const checkStillAllowed = (): boolean => {
      if (deps.providerEnabled?.(matchedProvider) === false) return false;
      if (coordinator.account.enabled === false || coordinator.account.retired === true) return false;
      if (deps.coordinators.get(accountId) !== coordinator) return false;
      const recheck = authorize(deps.clients(), req.headers, matchedProvider);
      if (!recheck.ok) return false;
      if (decision.poolId !== undefined) {
        if (recheck.poolId !== decision.poolId) return false;
        if (deps.poolHasMember && !deps.poolHasMember(decision.poolId, matchedProvider, accountId)) return false;
      } else {
        if (recheck.poolId !== undefined || recheck.accountId !== accountId) return false;
      }
      return true;
    };

    interface ActiveTurn {
      requestId: string;
      handle?: RequestHandle | undefined;
      tap?: UsageTap | undefined;
      cyberAccess?: { model: string; program: string } | undefined;
    }
    let currentTurn: ActiveTurn | undefined;
    let outOfTurnTap: UsageTap | undefined;
    let turns = 0;

    const finishTurn = (status: number, outcome?: string) => {
      const turn = currentTurn;
      if (!turn) return;
      currentTurn = undefined;
      slot.turnEnded();
      if (turn.cyberAccess) {
        deps.onCyberAccessResponse?.({ accountId, ...turn.cyberAccess, status, requestId: turn.requestId });
      }
      try { turn.handle?.end(status, outcome); } catch (error) { log("metrics.error", { error: errorText(error) }); }
    };

    const startTurn = (): ActiveTurn => {
      if (currentTurn) finishTurn(499, "client_closed");
      turns++;
      const turnId = randomUUID();
      const turn: ActiveTurn = { requestId: turnId };
      let handle: RequestHandle | undefined;
      if (deps.observer) {
        try {
          handle = deps.observer.begin({
            provider: matchedProvider,
            route: matchedRoute.path,
            accountId,
            client: described.name,
            poolId: described.poolId ?? decision.poolId,
            bindingId: described.bindingId,
            requestId: turnId,
            sessionId,
            tapped: true,
          });
          turn.handle = handle;
        } catch (error) { log("metrics.error", { error: errorText(error) }); }
      }
      // Always tap server events so in-band 429 cooldowns and cyber-access outcomes work even without an observer.
      const tap: UsageTap = new UsageTap(matchedProvider, "application/json", {
        model: (model) => handle?.model(model),
        attributes: (values) => handle?.attributes(values),
        delta: (change) => handle?.usage(change, tap.accumulator.estimated, tap.accumulator.final),
      });
      turn.tap = tap;
      currentTurn = turn;
      slot.turnStarted();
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
    let ending = false;
    let finalOutcome: string | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let clientClosedClean = false;
    let upstreamClosedClean = false;
    let clientSocketClosed = false;
    let upstreamSocketClosed = false;

    const cleanup = (outcome: string) => {
      if (cleanedUp) return;
      cleanedUp = true;
      const recordedOutcome = finalOutcome ?? outcome;
      if (closeTimer) clearTimeout(closeTimer);
      c2u.stop();
      u2c.stop();
      if (currentTurn) {
        const res = turnResultForClose(recordedOutcome);
        finishTurn(res.status, res.outcome);
      }
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      log("ws.close", { ...meta, turns, outcome: recordedOutcome, durationMs: Date.now() - started });
      releaseActive();
    };

    const ensureCloseTimer = (timeoutOutcome: string) => {
      if (!closeTimer && !cleanedUp) {
        closeTimer = setTimeout(() => cleanup(timeoutOutcome), CLOSE_GRACE_MS);
        closeTimer.unref();
      }
    };

    const maybeFinishGraceful = () => {
      if (!ending || cleanedUp) return;
      const clientDone = clientSocketClosed || clientSocket.destroyed;
      const upstreamDone = upstreamSocketClosed || upstreamSocket.destroyed;
      if (clientDone && upstreamDone) {
        cleanup(finalOutcome ?? "closed");
      } else if (clientDone && upstreamSocket.writableFinished) {
        cleanup(finalOutcome ?? "closed");
      } else if (upstreamDone && clientSocket.writableFinished) {
        cleanup(finalOutcome ?? "closed");
      }
    };

    const gracefulEnd = (outcome: string) => {
      if (cleanedUp) return;
      finalOutcome ??= outcome;
      ending = true;
      c2u.stop();
      u2c.stop();
      if (currentTurn) {
        const res = turnResultForClose(finalOutcome);
        finishTurn(res.status, res.outcome);
      }
      if (!clientSocket.destroyed) {
        if (!clientSocket.writableEnded) clientSocket.end();
        clientSocket.resume();
      }
      if (!upstreamSocket.destroyed) {
        if (!upstreamSocket.writableEnded) upstreamSocket.end();
        upstreamSocket.resume();
      }
      ensureCloseTimer(finalOutcome);
      maybeFinishGraceful();
    };

    const scheduleCloseCleanup = () => {
      if (clientClosedClean && upstreamClosedClean) {
        gracefulEnd("closed");
        return;
      }
      ensureCloseTimer("close_timeout");
    };

    // Graceful drain (idle `aar restart`, unforced shutdown). An idle connection gets
    // Close 1001 Going Away at once; a running turn finishes first and the Close
    // follows its terminal event. gracefulEnd bounds the closing handshake by
    // CLOSE_GRACE_MS and then destroys both sockets.
    let drainRequested = false;
    const goAway = () => {
      if (cleanedUp || ending) return;
      c2u.stop();
      u2c.stop();
      // A Close frame is never spliced into a partly relayed frame; that side is cut
      // instead. A Close already relayed in a direction is not sent twice (RFC 6455 §5.5.1).
      if (!upstreamClosedClean) {
        if (!u2c.isMidFrame()) sendCloseFrame(clientSocket, WS_CLOSE_GOING_AWAY, false);
        else if (!clientSocket.destroyed) clientSocket.destroy();
      }
      if (!clientClosedClean) {
        if (!c2u.isMidFrame()) sendCloseFrame(upstreamSocket, WS_CLOSE_GOING_AWAY, true);
        else if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      }
      gracefulEnd("going_away");
    };
    const onDrain = () => {
      drainRequested = true;
      if (!currentTurn) goAway();
    };

    const c2u = new StreamRelay({
      src: clientSocket,
      dest: upstreamSocket,
      expectMasked: true,
      sendMasked: true,
      maxMessageBytes: deps.limits.maxBodyBytes,
      hooks: {
        onFrameStart: (opcode, _fin, payloadLength) => {
          if (opcode === 0x1 || opcode === 0x2) {
            if (!checkStillAllowed()) return 1008;
            if (opcode === 0x2) return 1003;
            // No new turn starts once the router is draining.
            if (drainRequested) { goAway(); return undefined; }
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
              if (plain.length >= CLIENT_META_TAIL_BYTES) {
                clientTail = Buffer.from(plain.subarray(plain.length - CLIENT_META_TAIL_BYTES));
              } else {
                const combined = Buffer.concat([...clientHeadChunks, plain.subarray(remain)]);
                clientTail = combined.length > CLIENT_META_TAIL_BYTES
                  ? Buffer.from(combined.subarray(combined.length - CLIENT_META_TAIL_BYTES))
                  : combined;
              }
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
          const headBuf = Buffer.concat(clientHeadChunks);
          const headStr = (clientOverflow ? trimUtf8Head(headBuf) : headBuf).toString("utf8");
          const tailStr = clientOverflow ? trimUtf8Tail(clientTail).toString("utf8") : "";
          clientHeadChunks = [];
          clientTail = Buffer.alloc(0);
          const parsed = inspectFramedMetadata(headStr, tailStr);
          if (parsed.model) currentTurn?.handle?.model(parsed.model);
          if (parsed.cyberAccess && currentTurn) currentTurn.cyberAccess = parsed.cyberAccess;
        },
        onProtocolError: (code) => {
          const outcome = `client_protocol_${code}`;
          c2u.stop();
          u2c.stop();
          if (!u2c.isMidFrame()) sendCloseFrame(clientSocket, code, false);
          else if (!clientSocket.destroyed) clientSocket.destroy();
          if (!c2u.isMidFrame()) sendCloseFrame(upstreamSocket, 1000, true);
          else if (!upstreamSocket.destroyed) upstreamSocket.destroy();
          gracefulEnd(outcome);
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
            if (!currentTurn) {
              outOfTurnTap = new UsageTap(matchedProvider, "application/json", { model: () => {}, delta: () => {} });
            }
          } else if (opcode === 0x0) {
            currentTurn?.handle?.bytesDown(payloadLength);
          } else if (opcode === 0x2) {
            serverTextMessage = false;
            currentTurn?.handle?.bytesDown(payloadLength);
          }
          return undefined;
        },
        onPayloadChunk: (opcode, plain) => {
          if (!serverTextMessage || (opcode !== 0x1 && opcode !== 0x0)) return;
          const tap = currentTurn?.tap ?? outOfTurnTap;
          if (!tap) return;
          try { tap.push(plain); } catch (error) {
            if (currentTurn) currentTurn.tap = undefined;
            outOfTurnTap = undefined;
            log("metrics.error", { error: errorText(error) });
          }
        },
        onFrameEnd: (opcode, fin) => {
          if (!fin || !serverTextMessage || (opcode !== 0x1 && opcode !== 0x0)) return;
          serverTextMessage = false;
          const tap = currentTurn?.tap ?? outOfTurnTap;
          outOfTurnTap = undefined;
          if (!tap) return;
          try {
            const eventType = tap.flushEvent();
            if (eventType && FINAL_WS_EVENTS.has(eventType)) {
              const inBandStatus = tap.lastEventStatus;
              const inBandRetryAfter = tap.lastEventRetryAfter;
              const turnStatus = eventType === "response.failed" || eventType === "error"
                ? (inBandStatus ?? 500)
                : 200;
              if (turnStatus === 429) {
                deps.onProviderResponse?.(accountId, 429, inBandRetryAfter, undefined, currentTurn?.requestId ?? upgradeRequestId);
              }
              finishTurn(turnStatus);
              if (drainRequested) goAway();
            }
          } catch (error) {
            if (currentTurn) currentTurn.tap = undefined;
            log("metrics.error", { error: errorText(error) });
          }
        },
        onProtocolError: (code) => {
          const outcome = `upstream_protocol_${code}`;
          c2u.stop();
          u2c.stop();
          if (!c2u.isMidFrame()) sendCloseFrame(upstreamSocket, code, true);
          else if (!upstreamSocket.destroyed) upstreamSocket.destroy();
          if (!u2c.isMidFrame()) sendCloseFrame(clientSocket, 1002, false);
          else if (!clientSocket.destroyed) clientSocket.destroy();
          gracefulEnd(outcome);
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
    clientSocket.on("finish", () => maybeFinishGraceful());
    upstreamSocket.on("finish", () => maybeFinishGraceful());
    clientSocket.on("end", () => {
      c2u.stop();
      if (ending) { maybeFinishGraceful(); return; }
      if (!clientClosedClean && !upstreamClosedClean) { cleanup("client_closed"); return; }
      if (upstreamClosedClean) { gracefulEnd("closed"); return; }
      // Client sent WS Close followed by TCP FIN; let upstream finish draining or reply within CLOSE_GRACE_MS.
      ensureCloseTimer("close_timeout");
    });
    upstreamSocket.on("end", () => {
      u2c.stop();
      if (ending) { maybeFinishGraceful(); return; }
      if (!clientClosedClean && !upstreamClosedClean) { cleanup("upstream_closed"); return; }
      if (clientClosedClean) { gracefulEnd("closed"); return; }
      // Upstream sent WS Close followed by TCP FIN; keep client socket alive to drain queued Close frame and optional reply.
      ensureCloseTimer("close_timeout");
    });
    clientSocket.on("close", () => {
      clientSocketClosed = true;
      if (ending) { maybeFinishGraceful(); return; }
      c2u.stop();
      if (clientClosedClean && !upstreamSocket.destroyed && !upstreamSocket.writableFinished) {
        gracefulEnd("closed");
        return;
      }
      cleanup(clientClosedClean || upstreamClosedClean ? "closed" : "client_closed");
    });
    upstreamSocket.on("close", () => {
      upstreamSocketClosed = true;
      if (ending) { maybeFinishGraceful(); return; }
      u2c.stop();
      if (upstreamClosedClean && !clientSocket.destroyed && !clientSocket.writableFinished) {
        gracefulEnd("closed");
        return;
      }
      cleanup(clientClosedClean || upstreamClosedClean ? "closed" : "upstream_closed");
    });

    const initialClientHead = earlyClientHead;
    earlyClientHead = Buffer.alloc(0);
    slot.bridged(onDrain);
    if (cleanedUp || ending) return;
    clientSocket.resume();
    if (initialClientHead.length) c2u.push(initialClientHead);
    if (upstreamHead.length) u2c.push(upstreamHead);
  })().catch(failUpgrade);
}

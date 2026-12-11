import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import http from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { after, describe, test } from "node:test";
import { gzipSync, zstdDecompressSync } from "node:zlib";
import { CredentialCoordinator } from "../src/coordinator.ts";
import { credentialReaderFor } from "../src/credentials.ts";
import { generateGatewayToken, hashGatewayToken } from "../src/gateway-auth.ts";
import type { RenewalHelper } from "../src/helpers.ts";
import { Metrics } from "../src/metrics.ts";
import { ownerRequest } from "../src/owner.ts";
import { startPublic } from "../src/public.ts";
import { startRouter } from "../src/runtime.ts";
import { createRouter, type RouterDeps } from "../src/server.ts";
import { StateStore, writePrivateJson } from "../src/state.ts";
import { DEFAULT_LIMITS, type AccountConfig, type GatewayClientRecord, type Limits } from "../src/types.ts";
import { armRefusalTeardown, clampMaxMessageBytesHeader, WS_CLOSE_GOING_AWAY, WS_CLOSE_TRY_AGAIN_LATER, wsAcceptKey } from "../src/ws-proxy.ts";
import { captureLogs, fakeJwt, FIXTURES, listen, mockUpstream, tempDir, waitFor, writeCodexAuth } from "./support.ts";

const nowSeconds = () => Math.floor(Date.now() / 1000);
const closers: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const close of closers.splice(0)) await close();
});

// --- Minimal RFC 6455 test client & fake upstream WS server ---

interface RawFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

function encodeWsFrame(opcode: number, payload: Buffer, masked: boolean, fin = true): Buffer {
  const len = payload.length;
  const maskBit = masked ? 0x80 : 0;
  const baseLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const header = Buffer.allocUnsafe(baseLen + (masked ? 4 : 0));
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (len < 126) header[1] = maskBit | len;
  else if (len < 65536) { header[1] = maskBit | 126; header.writeUInt16BE(len, 2); }
  else { header[1] = maskBit | 127; header.writeBigUInt64BE(BigInt(len), 2); }
  if (!masked) return Buffer.concat([header, payload]);
  const mask = randomBytes(4);
  mask.copy(header, baseLen);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) body[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([header, body]);
}

class WsTestEndpoint {
  readonly socket: Duplex;
  private readonly expectMasked: boolean;
  private readonly sendMasked: boolean;
  private chunks: Buffer[] = [];
  private total = 0;
  private frags: Buffer[] = [];
  private fragOpcode = 0;
  readonly messages: { opcode: number; payload: Buffer }[] = [];
  readonly controlFrames: RawFrame[] = [];
  closed = false;
  /** The peer sent TCP FIN (half-close), even if this side is still open. */
  ended = false;
  closeCode: number | undefined;
  /** Answer a received Close with a Close, as a conforming peer does (off by default). */
  autoReplyClose = false;
  private sentClose = false;
  private waiters: (() => void)[] = [];

  constructor(socket: Duplex, head: Buffer, expectMasked: boolean, sendMasked: boolean) {
    this.socket = socket;
    this.expectMasked = expectMasked;
    this.sendMasked = sendMasked;
    socket.on("data", (chunk: Buffer) => { this.chunks.push(chunk); this.total += chunk.length; this.drain(); });
    socket.on("end", () => { this.ended = true; this.notify(); });
    socket.on("close", () => { this.closed = true; this.notify(); });
    socket.on("error", () => { this.closed = true; this.notify(); });
    if (head.length) { this.chunks.push(head); this.total += head.length; this.drain(); }
  }

  sendText(text: string): void {
    this.socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8"), this.sendMasked, true));
  }

  sendBinary(payload: Buffer): void {
    this.socket.write(encodeWsFrame(0x2, payload, this.sendMasked, true));
  }

  sendRawFrame(opcode: number, payload: Buffer, fin = true): void {
    this.socket.write(encodeWsFrame(opcode, payload, this.sendMasked, fin));
  }

  sendFragmentedText(parts: string[], interleavePing?: Buffer): void {
    parts.forEach((part, idx) => {
      const opcode = idx === 0 ? 0x1 : 0x0;
      const fin = idx === parts.length - 1;
      this.socket.write(encodeWsFrame(opcode, Buffer.from(part, "utf8"), this.sendMasked, fin));
      if (idx === 0 && interleavePing) {
        this.socket.write(encodeWsFrame(0x9, interleavePing, this.sendMasked, true));
      }
    });
  }

  sendPing(payload: Buffer): void {
    this.socket.write(encodeWsFrame(0x9, payload, this.sendMasked, true));
  }

  sendPong(payload: Buffer): void {
    this.socket.write(encodeWsFrame(0xa, payload, this.sendMasked, true));
  }

  sendClose(code = 1000, reason = ""): void {
    this.sentClose = true;
    const r = Buffer.from(reason, "utf8");
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this.socket.write(encodeWsFrame(0x8, p, this.sendMasked, true));
  }

  async nextMessage(index: number, timeoutMs = 5_000): Promise<{ opcode: number; payload: Buffer }> {
    const deadline = Date.now() + timeoutMs;
    while (this.messages.length <= index) {
      if (this.closed) throw new Error(`socket closed waiting for message #${index}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for message #${index}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return this.messages[index]!;
  }

  private notify(): void {
    for (const fn of this.waiters.splice(0)) fn();
  }

  private peek(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    for (const c of this.chunks) {
      const take = Math.min(n - off, c.length);
      c.copy(out, off, 0, take);
      off += take;
      if (off === n) break;
    }
    return out;
  }

  private consume(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const first = this.chunks[0]!;
      const take = Math.min(n - off, first.length);
      first.copy(out, off, 0, take);
      off += take;
      this.total -= take;
      if (take === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(take);
    }
    return out;
  }

  private drain(): void {
    while (this.total >= 2) {
      const b = this.peek(2);
      const fin = (b[0]! & 0x80) !== 0;
      const opcode = b[0]! & 0x0f;
      const masked = (b[1]! & 0x80) !== 0;
      const lenCode = b[1]! & 0x7f;
      const ext = lenCode === 126 ? 2 : lenCode === 127 ? 8 : 0;
      const maskLen = masked ? 4 : 0;
      const hdrLen = 2 + ext + maskLen;
      if (this.total < hdrLen) return;
      const hdr = this.peek(hdrLen);
      let len = lenCode;
      if (lenCode === 126) len = hdr.readUInt16BE(2);
      else if (lenCode === 127) len = Number(hdr.readBigUInt64BE(2));
      if (this.total < hdrLen + len) return;
      assert.equal(masked, this.expectMasked, "unexpected WebSocket mask bit");
      this.consume(hdrLen);
      const payload = this.consume(len);
      if (masked) {
        const mask = hdr.subarray(2 + ext, hdrLen);
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
      }
      if (opcode >= 0x8) {
        this.controlFrames.push({ fin, opcode, payload });
        if (opcode === 0x8 && payload.length >= 2) this.closeCode = payload.readUInt16BE(0);
        if (opcode === 0x8 && this.autoReplyClose && !this.sentClose && !this.socket.destroyed && !this.socket.writableEnded) this.sendClose(this.closeCode ?? 1000);
        this.notify();
        continue;
      }
      if (opcode !== 0x0) { this.fragOpcode = opcode; this.frags = [payload]; }
      else this.frags.push(payload);
      if (fin) {
        this.messages.push({ opcode: this.fragOpcode, payload: Buffer.concat(this.frags) });
        this.frags = [];
        this.notify();
      }
    }
  }
}

async function connectWs(
  origin: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body?: string; ws?: WsTestEndpoint }> {
  const key = randomBytes(16).toString("base64");
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path,
      method: "GET",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": key,
        ...headers,
      },
    });
    req.on("error", reject);
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("upgrade", (res, socket, head) => {
      assert.equal(res.headers["sec-websocket-accept"], wsAcceptKey(key));
      resolve({ status: 101, headers: res.headers, ws: new WsTestEndpoint(socket, head, false, true) });
    });
    req.end();
  });
}

async function mockWsUpstream(
  onUpgrade: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void,
) {
  const upgrades: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const sockets = new Set<Duplex>();
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on("upgrade", (req, socket, head) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    upgrades.push({ url: req.url ?? "", headers: req.headers });
    onUpgrade(req, socket, head);
  });
  const origin = await listen(server);
  closers.push(() => { for (const s of sockets) s.destroy(); });
  return { origin, upgrades, server };
}

function acceptUpstreamWs(req: http.IncomingMessage, socket: Duplex, head: Buffer, extraHeaders: Record<string, string> = {}): WsTestEndpoint {
  const accept = wsAcceptKey(String(req.headers["sec-websocket-key"]));
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
    "",
    "",
  ];
  socket.write(lines.join("\r\n"));
  return new WsTestEndpoint(socket, head, true, false);
}

async function codexHarness(
  upstreamOrigin: string,
  options: {
    limits?: Partial<Limits>;
    codexHelper?: RenewalHelper;
    poolId?: string;
    extraAccount?: boolean;
    sessionAccount?: RouterDeps["sessionAccount"];
    pinnedSessionAccount?: RouterDeps["pinnedSessionAccount"];
    poolHasMember?: RouterDeps["poolHasMember"];
    providerEnabled?: RouterDeps["providerEnabled"];
    onProviderResponse?: RouterDeps["onProviderResponse"];
    onCyberAccessResponse?: RouterDeps["onCyberAccessResponse"];
    requestCompression?: RouterDeps["requestCompression"];
    observer?: RouterDeps["observer"];
  } = {},
) {
  const accountA: AccountConfig = { id: "codex-a", provider: "codex", home: tempDir() };
  const jwtA = fakeJwt(nowSeconds() + 3600, "codex-a");
  writeCodexAuth(accountA.home, jwtA, "acct-a");
  const accounts = [accountA];
  if (options.extraAccount) {
    const accountB: AccountConfig = { id: "codex-b", provider: "codex", home: tempDir() };
    writeCodexAuth(accountB.home, fakeJwt(nowSeconds() + 3600, "codex-b"), "acct-b");
    accounts.push(accountB);
  }
  let helperRuns = 0;
  const helper: RenewalHelper | undefined = options.codexHelper
    ? async (ctx) => { helperRuns++; return options.codexHelper!(ctx); }
    : undefined;
  const coordinators = new Map<string, CredentialCoordinator>();
  for (const account of accounts) {
    coordinators.set(
      account.id,
      new CredentialCoordinator({
        account,
        read: credentialReaderFor("codex", account.home),
        helper: account === accountA ? helper : undefined,
        helperContext: { workDir: tempDir() },
      }),
    );
  }
  const token = generateGatewayToken();
  const clients: GatewayClientRecord[] = [
    {
      id: "c1",
      name: "ya-codex",
      tokenSha256: hashGatewayToken(token),
      createdAt: "",
      accounts: options.poolId ? {} : { codex: "codex-a" },
      ...(options.poolId ? { pools: { codex: options.poolId } } : {}),
    },
  ];
  const router = createRouter({
    config: {
      listen: { host: "127.0.0.1", port: 0 },
      upstreams: { codex: upstreamOrigin },
      ...(options.limits ? { limits: options.limits } : {}),
    },
    clients: () => clients,
    coordinators,
    ...(options.sessionAccount ? { sessionAccount: options.sessionAccount } : {}),
    ...(options.pinnedSessionAccount ? { pinnedSessionAccount: options.pinnedSessionAccount } : {}),
    ...(options.poolHasMember ? { poolHasMember: options.poolHasMember } : {}),
    ...(options.providerEnabled ? { providerEnabled: options.providerEnabled } : {}),
    ...(options.onProviderResponse ? { onProviderResponse: options.onProviderResponse } : {}),
    ...(options.onCyberAccessResponse ? { onCyberAccessResponse: options.onCyberAccessResponse } : {}),
    ...(options.requestCompression ? { requestCompression: options.requestCompression } : {}),
    ...(options.observer ? { observer: options.observer } : {}),
  });
  const origin = await listen(router.server);
  return { origin, token, clients, accountA, jwtA, coordinators, router, helperRuns: () => helperRuns };
}

describe("large HTTP body limits and 413 observability", () => {
  test("default maxBodyBytes is 128 MiB and accepts >32 MiB Codex payloads cleanly (including with zstd)", async () => {
    captureLogs();
    assert.equal(DEFAULT_LIMITS.maxBodyBytes, 128 * 1024 * 1024);
    let receivedLen = 0;
    let receivedEncoding: string | undefined;
    const upstream = await mockUpstream((req, res) => {
      receivedEncoding = req.headers["content-encoding"] as string | undefined;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"id":"resp_big","model":"gpt-6.2-sol","usage":{"input_tokens":500,"output_tokens":10}}');
    });
    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const h = await codexHarness(upstream.origin, { observer: metrics, requestCompression: () => "zstd" });

    // >34 MiB synthetic payload (exceeds the old 32 MiB cliff)
    const bigPayload = Buffer.from(JSON.stringify({
      model: "gpt-6.2-sol",
      input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64," + "A".repeat(34 * 1024 * 1024) }] }],
    }), "utf8");
    assert.ok(bigPayload.length > 34 * 1024 * 1024);

    const res = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "session-id": "01a26633-7c46-7b13-8448-1b726fa25533" },
      body: bigPayload,
    });
    assert.equal(res.status, 200);
    receivedLen = upstream.requests[0]!.raw.length;
    assert.equal(receivedEncoding, "zstd");
    assert.ok(receivedLen < bigPayload.length / 10, "compressible synthetic body shrunk over zstd");
    assert.equal(zstdDecompressSync(upstream.requests[0]!.raw).length, bigPayload.length);
    const recorded = metrics.recentRequests()[0]!;
    assert.equal(recorded.status, 200);
    assert.equal(recorded.sessionId, "01a26633-7c46-7b13-8448-1b726fa25533");
    assert.equal(recorded.bytesUp, bigPayload.length);
  });

  test("413 rejections record 0 bytes for declared-length, actual received bytes for chunked, and support pinned pool sessions", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const h = await codexHarness(upstream.origin, { limits: { maxBodyBytes: 1024, maxTotalBodyBytes: 1500 }, observer: metrics });

    // 1. Declared-length 413 -> bytesUp === 0 (never read into memory)
    const res = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "session-id": "01a26633-7c46-7b13-8448-1b726fa25533" },
      body: JSON.stringify({ model: "gpt-6.2-sol", data: "x".repeat(4096) }),
    });
    assert.equal(res.status, 413);
    assert.equal(upstream.requests.length, 0);
    await waitFor(() => metrics.recentRequests().length === 1);
    const declaredEntry = metrics.recentRequests()[0]!;
    assert.equal(declaredEntry.status, 413);
    assert.equal(declaredEntry.outcome, "error");
    assert.equal(declaredEntry.accountId, "codex-a");
    assert.equal(declaredEntry.sessionId, "01a26633-7c46-7b13-8448-1b726fa25533");
    assert.equal(declaredEntry.bytesUp, 0);

    // 2. Chunked 413 -> bytesUp records actual received bytes (> maxBodyBytes) and immediately releases buffer budget
    const chunkedStatus = await new Promise<number>((resolve, reject) => {
      const u = new URL(h.origin);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: "/codex/responses",
        method: "POST",
        headers: {
          authorization: `Bearer ${h.token}`,
          "content-type": "application/json",
          "transfer-encoding": "chunked",
          "session-id": "01a26633-7c46-7b13-8448-1b726fa25544",
        },
      }, (r) => { r.resume(); r.on("end", () => resolve(r.statusCode ?? 0)); });
      req.on("error", () => {});
      req.write("a".repeat(600));
      req.write("b".repeat(700)); // crosses 1024 at 1300 bytes
      req.end();
    });
    assert.equal(chunkedStatus, 413);
    assert.equal(upstream.requests.length, 0);
    await waitFor(() => metrics.recentRequests().length === 2);
    const chunkedEntry = metrics.recentRequests()[0]!;
    assert.equal(chunkedEntry.status, 413);
    assert.equal(chunkedEntry.outcome, "error");
    assert.ok(chunkedEntry.bytesUp >= 1300, `expected chunked bytesUp >= 1300, got ${chunkedEntry.bytesUp}`);

    // Verify chunked 413 released its aggregate byte budget immediately: a subsequent 1000-byte request succeeds.
    const okRes = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", data: "y".repeat(900) }),
    });
    assert.equal(okRes.status, 200);

    // 3. Pooled 413 when a session pin already identifies the account
    let sessionCalls = 0;
    const poolMetrics = new Metrics();
    closers.push(() => poolMetrics.close());
    const hp = await codexHarness(upstream.origin, {
      poolId: "pool-413",
      extraAccount: true,
      limits: { maxBodyBytes: 1024 },
      observer: poolMetrics,
      pinnedSessionAccount: ({ sessionId }) => sessionId === "01a26633-7c46-7b13-8448-1b726fa25599" ? "codex-b" : undefined,
      sessionAccount: async () => { sessionCalls++; return "codex-a"; },
    });
    const pooled413 = await fetch(`${hp.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${hp.token}`, "content-type": "application/json", "session-id": "01a26633-7c46-7b13-8448-1b726fa25599" },
      body: JSON.stringify({ model: "gpt-6.2-sol", data: "z".repeat(4096) }),
    });
    assert.equal(pooled413.status, 413);
    assert.equal(sessionCalls, 0);
    await waitFor(() => poolMetrics.recentRequests().length === 1);
    const pooledEntry = poolMetrics.recentRequests()[0]!;
    assert.equal(pooledEntry.status, 413);
    assert.equal(pooledEntry.accountId, "codex-b");
    assert.equal(pooledEntry.poolId, "pool-413");
    assert.equal(pooledEntry.bytesUp, 0);
  });

  test("aggregate in-flight HTTP upload buffer budget enforces 503 + retry-after and releases in finally", async () => {
    captureLogs();
    let releaseFirst!: () => void;
    let firstArrived!: () => void;
    const firstReached = new Promise<void>((r) => { firstArrived = r; });
    const upstream = await mockUpstream((_req, res) => {
      if (!releaseFirst) {
        firstArrived();
        new Promise<void>((r) => { releaseFirst = r; }).then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        });
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }
    });
    const h = await codexHarness(upstream.origin, { limits: { maxBodyBytes: 4096, maxTotalBodyBytes: 5000 } });

    const req1 = fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", data: "a".repeat(3800) }),
    });
    await firstReached;

    // Second concurrent upload would exceed maxTotalBodyBytes (3800 + 2500 > 5000) -> 503 + retry-after: 1
    const req2 = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", data: "b".repeat(2500) }),
    });
    assert.equal(req2.status, 503);
    assert.equal(req2.headers.get("retry-after"), "1");
    assert.equal(upstream.requests.length, 1);

    // Release first request -> budget freed -> next 3800-byte upload succeeds
    releaseFirst();
    assert.equal((await req1).status, 200);
    const req3 = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", data: "c".repeat(3800) }),
    });
    assert.equal(req3.status, 200);
  });

  test("compressed body inspection caps decompression against BodyBudget and releases decoded copy before sessionAccount/forward", async () => {
    captureLogs();
    let holdUpstream = false;
    let upstreamArrived!: () => void;
    let releaseUpstream!: () => void;
    const upstream = await mockUpstream((_req, res) => {
      if (holdUpstream) {
        holdUpstream = false;
        upstreamArrived();
        new Promise<void>((r) => { releaseUpstream = r; }).then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        });
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }
    });

    const pickedModels: (string | undefined)[] = [];
    let holdPool = false;
    let poolEntered!: () => void;
    let releasePool!: () => void;
    const h = await codexHarness(upstream.origin, {
      poolId: "pool-gzip",
      limits: { maxBodyBytes: 8192, maxTotalBodyBytes: 8192 },
      sessionAccount: async ({ model }) => {
        pickedModels.push(model());
        if (holdPool) {
          holdPool = false;
          poolEntered();
          await new Promise<void>((r) => { releasePool = r; });
        }
        return "codex-a";
      },
    });

    const largeJson = Buffer.from(JSON.stringify({ model: "gpt-6.2-sol", pad: "a".repeat(6000) }), "utf8");
    const gzipped = gzipSync(largeJson);
    assert.ok(gzipped.length < 300, `expected small gzipped body, got ${gzipped.length}`);

    // 1. Decoded buffer and decode budget are dropped immediately BEFORE sessionAccount:
    // while the gzipped request (~100 B wire, 6 KiB decoded) is paused inside sessionAccount,
    // a concurrent 7500-byte upload succeeds within the 8192-byte maxTotalBodyBytes budget.
    holdPool = true;
    const poolReady = new Promise<void>((r) => { poolEntered = r; });
    const rGzip = fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "content-encoding": "gzip" },
      body: gzipped,
    });
    await poolReady;
    assert.deepEqual(pickedModels, ["gpt-6.2-sol"]);

    const rConcurrent = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", pad: "b".repeat(7400) }),
    });
    assert.equal(rConcurrent.status, 200, "decode budget was released before sessionAccount");
    releasePool();
    assert.equal((await rGzip).status, 200);

    // 2. While a 7500-byte upload is in flight (leaving < 700 bytes of BodyBudget),
    // a concurrent gzipped upload that expands to 6 KiB cannot bypass BodyBudget to allocate 6 KiB.
    holdUpstream = true;
    const upReady = new Promise<void>((r) => { upstreamArrived = r; });
    const rBig = fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", pad: "c".repeat(7400) }),
    });
    await upReady;

    const rCappedGzip = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "content-encoding": "gzip" },
      body: gzipped,
    });
    assert.equal(rCappedGzip.status, 200);
    // Decompression was capped below 6 KiB so model extraction could not allocate past maxTotalBodyBytes.
    assert.equal(pickedModels.at(-1), undefined);
    releaseUpstream();
    assert.equal((await rBig).status, 200);
  });

  test("pooled chunked 413 resolves session pin at rejection time (reflecting mid-upload pin add/removal)", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const poolMetrics = new Metrics();
    closers.push(() => poolMetrics.close());
    let currentPin: string | undefined = "codex-b";
    const hp = await codexHarness(upstream.origin, {
      poolId: "pool-dynamic-413",
      extraAccount: true,
      limits: { maxBodyBytes: 1024 },
      observer: poolMetrics,
      pinnedSessionAccount: () => currentPin,
      sessionAccount: async () => "codex-a",
    });

    const sendSlowChunked413 = (sid: string, onFirstChunkSent: () => void) =>
      new Promise<number>((resolve) => {
        const u = new URL(hp.origin);
        const req = http.request({
          hostname: u.hostname,
          port: u.port,
          path: "/codex/responses",
          method: "POST",
          headers: {
            authorization: `Bearer ${hp.token}`,
            "content-type": "application/json",
            "transfer-encoding": "chunked",
            "session-id": sid,
          },
        }, (r) => { r.resume(); r.on("end", () => resolve(r.statusCode ?? 0)); });
        req.on("error", () => {});
        req.write("a".repeat(600), () => {
          setTimeout(() => {
            onFirstChunkSent();
            req.write("b".repeat(700));
            req.end();
          }, 25);
        });
      });

    // 1. Pin existed before upload started, but was removed mid-upload -> must NOT attribute to stale codex-b.
    currentPin = "codex-b";
    assert.equal(await sendSlowChunked413("01a26633-7c46-7b13-8448-1b726fa25601", () => { currentPin = undefined; }), 413);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(poolMetrics.recentRequests().length, 0);

    // 2. Pin did not exist before upload started, but was created mid-upload -> MUST attribute to codex-b.
    currentPin = undefined;
    assert.equal(await sendSlowChunked413("01a26633-7c46-7b13-8448-1b726fa25602", () => { currentPin = "codex-b"; }), 413);
    await waitFor(() => poolMetrics.recentRequests().length === 1);
    assert.equal(poolMetrics.recentRequests()[0]!.accountId, "codex-b");
    assert.equal(poolMetrics.recentRequests()[0]!.status, 413);
  });
});

describe("Codex WebSocket proxy", () => {
  test("auth, route allowlist, provider-enabled and credential isolation boundaries hold on upgrade", async () => {
    const logs = captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => { acceptUpstreamWs(req, socket, head); });
    let enabled = true;
    const h = await codexHarness(upstream.origin, { providerEnabled: () => enabled });

    assert.equal((await connectWs(h.origin, "/codex/responses", {})).status, 401);
    assert.equal((await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${generateGatewayToken()}` })).status, 401);
    assert.equal((await connectWs(h.origin, "/claude/v1/messages", { authorization: `Bearer ${h.token}` })).status, 501);
    assert.equal((await connectWs(h.origin, "/codex/models", { authorization: `Bearer ${h.token}` })).status, 501);

    enabled = false;
    assert.equal((await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` })).status, 403);
    enabled = true;

    h.clients[0]!.revokedAt = new Date().toISOString();
    assert.equal((await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` })).status, 401);
    assert.equal(upstream.upgrades.length, 0);
    assert.ok(!logs.join("\n").includes(h.token));
  });

  test("relays multi-turn incremental Codex WS traffic with credential substitution, fragmentation, ping/pong, and per-turn metrics", async () => {
    const logs = captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => {
      const ws = acceptUpstreamWs(req, socket, head, {
        "x-codex-primary-used-percent": "18",
        "set-cookie": "upstream_secret=1",
      });
      (async () => {
        // Turn 1 (fragmented + large + interleaved ping)
        const m1 = await ws.nextMessage(0);
        const f1 = JSON.parse(m1.payload.toString("utf8"));
        assert.equal(f1.type, "response.create");
        assert.ok(f1.input[0].image.length > 500_000);
        // Echo pong for ping we receive
        ws.sendText(JSON.stringify({ type: "response.created", response: { id: "resp_1", model: "gpt-6.2-sol" } }));
        ws.sendText(JSON.stringify({ type: "response.output_text.delta", delta: "turn1" }));
        ws.sendText(JSON.stringify({
          type: "response.completed",
          response: { id: "resp_1", model: "gpt-6.2-sol", service_tier: "fast", usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 200 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 10 } } },
        }));

        // Turn 2 (small incremental turn with previous_response_id, no image)
        const m2 = await ws.nextMessage(1);
        const f2 = JSON.parse(m2.payload.toString("utf8"));
        assert.equal(f2.previous_response_id, "resp_1");
        assert.ok(m2.payload.length < 512);
        ws.sendText(JSON.stringify({ type: "response.created", response: { id: "resp_2", model: "gpt-6.2-sol" } }));
        ws.sendText(JSON.stringify({
          type: "response.completed",
          response: { id: "resp_2", model: "gpt-6.2-sol", usage: { input_tokens: 1300, input_tokens_details: { cached_tokens: 1100 }, output_tokens: 15, output_tokens_details: { reasoning_tokens: 0 } } },
        }));
      })().catch(() => {});
    });

    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const providerResponses: { status: number; primary?: string | undefined }[] = [];
    const cyberEvents: { model: string; program: string; status: number }[] = [];
    const h = await codexHarness(upstream.origin, {
      observer: metrics,
      onProviderResponse: (_acct, status, _ra, headers) => providerResponses.push({ status, primary: headers?.["x-codex-primary-used-percent"] as string | undefined }),
      onCyberAccessResponse: (obs) => cyberEvents.push({ model: obs.model, program: obs.program, status: obs.status }),
    });

    const sid = "01a266a4-7908-7412-9b11-7c5558f73d0f";
    const conn = await connectWs(h.origin, "/codex/responses", {
      authorization: `Bearer ${h.token}`,
      cookie: "client_secret=1",
      "x-unlisted": "drop-me",
      "sec-websocket-extensions": "permessage-deflate",
      "openai-beta": "responses_websockets=2026-02-06",
      "session-id": sid,
      "thread-id": sid,
      "x-client-request-id": sid,
      "x-codex-window-id": `${sid}:0`,
    });
    assert.equal(conn.status, 101);
    assert.equal(conn.headers["set-cookie"], undefined, "upstream set-cookie stripped");
    // An idle bridged WebSocket is open capacity, not in-flight work.
    assert.equal(h.router.activeRequests(), 0);
    assert.equal(h.router.openWebSockets(), 1);

    const seen = upstream.upgrades[0]!;
    assert.equal(seen.url, "/backend-api/codex/responses");
    assert.equal(seen.headers.authorization, `Bearer ${h.jwtA}`);
    assert.equal(seen.headers["chatgpt-account-id"], "acct-a");
    assert.equal(seen.headers.cookie, undefined);
    assert.equal(seen.headers["x-unlisted"], undefined);
    assert.equal(seen.headers["sec-websocket-extensions"], undefined);
    assert.equal(seen.headers["session-id"], sid);
    assert.equal(seen.headers["thread-id"], sid);
    assert.equal(seen.headers["x-client-request-id"], sid);
    assert.equal(seen.headers["openai-beta"], "responses_websockets=2026-02-06");
    assert.ok(!JSON.stringify(seen.headers).includes(h.token));
    assert.deepEqual(providerResponses, [{ status: 101, primary: "18" }]);

    const client = conn.ws!;
    const turn1Json = JSON.stringify({
      type: "response.create",
      model: "gpt-6.2-sol",
      input: [{ image: "B".repeat(600_000) }],
      access_programs: { cyber: "daybreak_blue" },
    });
    // Send Turn 1 fragmented with an interleaved ping!
    client.sendFragmentedText([turn1Json.slice(0, 100_000), turn1Json.slice(100_000, 400_000), turn1Json.slice(400_000)], Buffer.from("ping-1"));
    const r1Done = JSON.parse((await client.nextMessage(2)).payload.toString("utf8"));
    assert.equal(r1Done.type, "response.completed");
    assert.equal(r1Done.response.id, "resp_1");

    // Send Turn 2 incrementally
    client.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", previous_response_id: "resp_1", input: [{ output: "ok" }] }));
    const r2Done = JSON.parse((await client.nextMessage(4)).payload.toString("utf8"));
    assert.equal(r2Done.type, "response.completed");
    assert.equal(r2Done.response.id, "resp_2");

    client.sendClose(1000);
    client.socket.end();
    await waitFor(() => h.router.activeRequests() === 0);

    const recent = metrics.recentRequests();
    assert.equal(recent.length, 2);
    // Newest first: Turn 2 then Turn 1
    assert.equal(recent[0]!.model, "gpt-6.2-sol");
    assert.equal(recent[0]!.sessionId, sid);
    assert.equal(recent[0]!.usage.input, 200);
    assert.equal(recent[0]!.usage.cacheRead, 1100);
    assert.equal(recent[0]!.usage.output, 15);
    assert.ok(recent[0]!.bytesUp < 512);

    assert.equal(recent[1]!.model, "gpt-6.2-sol");
    assert.equal(recent[1]!.serviceTier, "fast");
    assert.equal(recent[1]!.usage.input, 1000);
    assert.equal(recent[1]!.usage.cacheRead, 200);
    assert.equal(recent[1]!.usage.output, 40);
    assert.equal(recent[1]!.usage.reasoning, 10);
    assert.ok(recent[1]!.bytesUp > 600_000);

    assert.deepEqual(cyberEvents, [{ model: "gpt-6.2-sol", program: "daybreak_blue", status: 200 }]);
    const allLogs = logs.join("\n");
    for (const secret of [h.token, h.jwtA, "BBBBBBBB"]) assert.ok(!allLogs.includes(secret), secret);
  });

  test("pool selection receives sessionId and model from Codex WS upgrade headers", async () => {
    captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => { acceptUpstreamWs(req, socket, head); });
    const picks: { poolId: string; sessionId: string | undefined; model: string | undefined }[] = [];
    const h = await codexHarness(upstream.origin, {
      poolId: "pool-1",
      extraAccount: true,
      sessionAccount: async ({ poolId, sessionId, model }) => {
        picks.push({ poolId, sessionId, model: model() });
        return "codex-b";
      },
    });
    const sid = "01a266a4-7908-7412-9b11-7c5558f73d0f";
    const conn = await connectWs(h.origin, "/codex/responses", {
      authorization: `Bearer ${h.token}`,
      "session-id": sid,
      "x-codex-turn-metadata": JSON.stringify({ session_id: sid, model: "gpt-6.2-sol" }),
    });
    assert.equal(conn.status, 101);
    assert.deepEqual(picks, [{ poolId: "pool-1", sessionId: sid, model: "gpt-6.2-sol" }]);
    assert.equal(upstream.upgrades[0]!.headers["chatgpt-account-id"], "acct-b");
    conn.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);
  });

  test("upstream 401 on WS upgrade triggers one recovery and retry; persistent 401 relays 401 and marks login_required", async () => {
    captureLogs();
    const refreshedJwt = fakeJwt(nowSeconds() + 3600, "codex-a-refreshed-1");
    let mode: "recover" | "persist401" = "recover";
    const upstream = await mockWsUpstream((req, socket, head) => {
      if (mode === "persist401" || req.headers.authorization !== `Bearer ${refreshedJwt}`) {
        const body = '{"error":{"message":"token expired"}}';
        socket.end(`HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
        return;
      }
      acceptUpstreamWs(req, socket, head);
    });
    let h!: Awaited<ReturnType<typeof codexHarness>>;
    let n = 0;
    const statuses: number[] = [];
    h = await codexHarness(upstream.origin, {
      onProviderResponse: (_acct, status) => statuses.push(status),
      codexHelper: async () => {
        const nextJwt = ++n === 1 ? refreshedJwt : fakeJwt(nowSeconds() + 3600, `codex-a-refreshed-${n}`);
        writeCodexAuth(h.accountA.home, nextJwt, "acct-a");
        return { outcome: "completed" };
      },
    });

    const recovered = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(recovered.status, 101);
    assert.equal(h.helperRuns(), 1);
    assert.equal(upstream.upgrades.length, 2);
    assert.deepEqual(statuses, [101]);
    recovered.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);

    // Persistent 401
    mode = "persist401";
    const failed = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(failed.status, 401);
    assert.match(failed.body ?? "", /token expired/);
    assert.equal(h.coordinators.get("codex-a")!.status().state, "login_required");
    assert.equal(h.router.activeRequests(), 0);
  });

  test("upstream 3xx redirects are refused, 429 is relayed with retry-after, and bad accept key fails 502", async () => {
    captureLogs();
    let mode: "redirect" | "429" | "badAccept" = "redirect";
    const upstream = await mockWsUpstream((_req, socket) => {
      if (mode === "redirect") {
        socket.end("HTTP/1.1 302 Found\r\nlocation: https://evil.example/ws\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      } else if (mode === "429") {
        const body = '{"error":"rate limited"}';
        socket.end(`HTTP/1.1 429 Too Many Requests\r\nretry-after: 30\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
      } else {
        socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: wrong\r\n\r\n");
      }
    });
    const seen: { status: number; retryAfter?: string | undefined }[] = [];
    const h = await codexHarness(upstream.origin, { onProviderResponse: (_acct, status, retryAfter) => seen.push({ status, retryAfter }) });

    const r1 = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(r1.status, 502);
    assert.equal(r1.headers.location, undefined);

    mode = "429";
    const r2 = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(r2.status, 429);
    assert.equal(r2.headers["retry-after"], "30");
    assert.deepEqual(seen, [{ status: 429, retryAfter: "30" }]);

    mode = "badAccept";
    const r3 = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(r3.status, 502);
    assert.equal(h.router.activeRequests(), 0);
  });

  test("oversized WS frame triggers close 1009 and mid-session token revocation triggers close 1008", async () => {
    captureLogs();
    const upstreamMessages: string[] = [];
    const upstream = await mockWsUpstream((req, socket, head) => {
      const ws = acceptUpstreamWs(req, socket, head);
      (async () => {
        for (let i = 0; i < 4; i++) {
          const msg = await ws.nextMessage(i, 3_000);
          upstreamMessages.push(msg.payload.toString("utf8"));
          ws.sendText(JSON.stringify({ type: "response.completed", response: { id: `r${i}`, model: "gpt-6.2-sol", usage: { input_tokens: 10, output_tokens: 5 } } }));
        }
      })().catch(() => {});
    });
    const h = await codexHarness(upstream.origin, { limits: { maxBodyBytes: 2048 } });

    // Case 1: oversized frame -> 1009
    const c1 = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(c1.status, 101);
    c1.ws!.sendText("x".repeat(4096));
    await waitFor(() => c1.ws!.closed);
    assert.equal(c1.ws!.closeCode, 1009);
    assert.equal(upstreamMessages.length, 0);
    await waitFor(() => h.router.activeRequests() === 0);

    // Case 2: mid-session revocation -> turn 1 succeeds, turn 2 refused with 1008 before upstream sees it
    const c2 = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(c2.status, 101);
    c2.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await c2.ws!.nextMessage(0);
    assert.equal(upstreamMessages.length, 1);

    h.clients[0]!.revokedAt = new Date().toISOString();
    c2.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", turn: 2 }));
    await waitFor(() => c2.ws!.closed);
    assert.equal(c2.ws!.closeCode, 1008);
    assert.equal(upstreamMessages.length, 1, "revoked turn never reached upstream");
    await waitFor(() => h.router.activeRequests() === 0);
  });

  test("public listener routes /codex/responses WS upgrades with exact Host enforcement", async () => {
    captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => {
      const ws = acceptUpstreamWs(req, socket, head);
      ws.nextMessage(0).then(() => ws.sendText('{"type":"response.completed","response":{"id":"pub_1"}}')).catch(() => {});
    });
    const h = await codexHarness(upstream.origin);
    const pub = await startPublic({
      origin: "https://aar.example.com",
      port: 0,
      maxHeaderBytes: h.router.limits.maxHeaderBytes,
      requestTimeoutMs: h.router.limits.clientRequestTimeoutMs,
      surfaces: {
        inference: h.router.handleRequest,
        inferenceUpgrade: h.router.handleUpgrade,
        control: (_req, res) => { res.writeHead(404); res.end(); },
      },
    });
    closers.push(() => pub.close());

    const pubOrigin = `http://127.0.0.1:${pub.port}`;
    const wrongHost = await connectWs(pubOrigin, "/codex/responses", { host: "evil.example", authorization: `Bearer ${h.token}` });
    assert.equal(wrongHost.status, 421);

    const ok = await connectWs(pubOrigin, "/codex/responses", { host: "aar.example.com", authorization: `Bearer ${h.token}` });
    assert.equal(ok.status, 101);
    ok.ws!.sendText('{"type":"response.create","model":"gpt-6.2-sol"}');
    const reply = JSON.parse((await ok.ws!.nextMessage(0)).payload.toString("utf8"));
    assert.equal(reply.response.id, "pub_1");
    ok.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);
  });

  test("malformed upgrade and HTTP targets (e.g. //[::1) return 400 without crashing the server", async () => {
    captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => { acceptUpstreamWs(req, socket, head); });
    const h = await codexHarness(upstream.origin);
    const { port } = new URL(h.origin);

    const sendRaw = (rawReq: string) => new Promise<string>((resolve) => {
      const sock = connect(Number(port), "127.0.0.1", () => sock.write(rawReq));
      let data = "";
      sock.on("data", (chunk) => { data += chunk.toString("utf8"); });
      sock.on("end", () => resolve(data));
    });

    const key = randomBytes(16).toString("base64");
    for (const target of ["//[::1", "//[::1/codex/responses", "http://evil.example/codex/responses"]) {
      const reply = await sendRaw(
        `GET ${target} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${key}\r\nauthorization: Bearer ${h.token}\r\n\r\n`,
      );
      assert.match(reply, /^HTTP\/1\.1 400/, `target ${target}`);
    }
    const badHttp = await sendRaw(
      `POST //[::1 HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${h.token}\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`,
    );
    assert.match(badHttp, /^HTTP\/1\.1 400/);
    assert.equal(upstream.upgrades.length, 0);

    // Server stays healthy after malformed targets.
    const good = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(good.status, 101);
    good.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);
  });

  test("per-turn authorization blocks binary frames (1008 after revocation, 1003 while active) and pool member removal", async () => {
    captureLogs();
    let upstreamDataFrames = 0;
    const upstream = await mockWsUpstream((req, socket, head) => {
      const ws = acceptUpstreamWs(req, socket, head);
      (async () => {
        for (let i = 0; i < 4; i++) {
          const msg = await ws.nextMessage(i, 3_000);
          upstreamDataFrames++;
          ws.sendText(JSON.stringify({ type: "response.completed", response: { id: `r${i}`, model: "gpt-6.2-sol", usage: { input_tokens: 5, output_tokens: 2 } } }));
          void msg;
        }
      })().catch(() => {});
    });

    // 1. Authorized binary frame -> 1003; revoked binary frame -> 1008
    const h = await codexHarness(upstream.origin);
    const cBin = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(cBin.status, 101);
    cBin.ws!.sendBinary(Buffer.from("binary-data"));
    await waitFor(() => cBin.ws!.closed);
    assert.equal(cBin.ws!.closeCode, 1003);
    assert.equal(upstreamDataFrames, 0);
    await waitFor(() => h.router.activeRequests() === 0);

    const cRev = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(cRev.status, 101);
    cRev.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await cRev.ws!.nextMessage(0);
    assert.equal(upstreamDataFrames, 1);
    h.clients[0]!.revokedAt = new Date().toISOString();
    cRev.ws!.sendBinary(Buffer.from("binary-after-revoke"));
    await waitFor(() => cRev.ws!.closed);
    assert.equal(cRev.ws!.closeCode, 1008);
    assert.equal(upstreamDataFrames, 1, "binary frame after revocation never reached upstream");
    await waitFor(() => h.router.activeRequests() === 0);

    // 2. Pool member removal mid-session -> 1008 even though client still holds the pool grant
    let memberInPool = true;
    const hp = await codexHarness(upstream.origin, {
      poolId: "pool-live",
      extraAccount: true,
      sessionAccount: async () => "codex-b",
      poolHasMember: (poolId, _provider, acct) => poolId === "pool-live" && acct === "codex-b" && memberInPool,
    });
    const cp = await connectWs(hp.origin, "/codex/responses", {
      authorization: `Bearer ${hp.token}`,
      "session-id": "01a266a4-7908-7412-9b11-7c5558f73d11",
      "x-codex-turn-metadata": JSON.stringify({ model: "gpt-6.2-sol" }),
    });
    assert.equal(cp.status, 101);
    cp.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await cp.ws!.nextMessage(0);
    assert.equal(upstreamDataFrames, 2);

    memberInPool = false;
    cp.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", turn: 2 }));
    await waitFor(() => cp.ws!.closed);
    assert.equal(cp.ws!.closeCode, 1008);
    assert.equal(upstreamDataFrames, 2, "turn after pool member removal never reached upstream");
    await waitFor(() => hp.router.activeRequests() === 0);
  });

  test("forced shutdown destroys open loopback WebSockets immediately", { skip: process.platform === "win32" }, async () => {
    captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => { acceptUpstreamWs(req, socket, head); });
    const store = new StateStore(tempDir("ws-shutdown-"));
    store.init();
    const home = join(store.dir, "profiles", "codex-a");
    mkdirSync(home, { recursive: true });
    writeCodexAuth(home, fakeJwt(nowSeconds() + 3600, "codex-a"), "acct-a");
    store.saveAccounts([{ id: "codex-a", provider: "codex", home }]);
    const token = generateGatewayToken();
    store.saveClients([{ id: "c1", name: "ws-client", tokenSha256: hashGatewayToken(token), createdAt: "", accounts: { codex: "codex-a" } }]);
    writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstream.origin } });

    const running = await startRouter(
      store,
      { codexCommand: process.execPath, codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "ok"] },
      { eventLog: false },
    );
    const conn = await connectWs(running.origin, "/codex/responses", { authorization: `Bearer ${token}` });
    assert.equal(conn.status, 101);
    assert.equal(running.activeRequests(), 0);
    assert.equal(running.openWebSockets(), 1);

    const t0 = Date.now();
    await running.close(true);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `forced shutdown should finish promptly, took ${elapsed}ms`);
    await waitFor(() => conn.ws!.closed);
    assert.equal(running.activeRequests(), 0);
    assert.equal(running.openWebSockets(), 0);
    assert.equal(conn.ws!.closeCode, undefined, "forced shutdown destroys without a Close frame");
  });

  test("pending upgrade disconnects before pool/dial finish and refused 3xx redirects destroy upstream sockets", async () => {
    captureLogs();
    let redirectSocketClosed = false;
    const upstream = await mockWsUpstream((_req, socket) => {
      socket.resume();
      socket.once("end", () => { redirectSocketClosed = true; socket.end(); });
      socket.once("close", () => { redirectSocketClosed = true; });
      // Send 302 with large unfulfilled body and do NOT close socket — router must destroy it.
      socket.write("HTTP/1.1 302 Found\r\nlocation: https://evil.example/ws\r\ncontent-length: 100000\r\n\r\n");
    });

    // 1. Refused 3xx destroys upstream socket immediately
    const h1 = await codexHarness(upstream.origin);
    const r302 = await connectWs(h1.origin, "/codex/responses", { authorization: `Bearer ${h1.token}` });
    assert.equal(r302.status, 502);
    await waitFor(() => redirectSocketClosed);
    assert.equal(h1.router.activeRequests(), 0);

    // 2. Client TCP FIN ("end") during pending sessionAccount -> never dials upstream and releases active count
    let releasePool!: () => void;
    let poolEntered!: (signal: AbortSignal) => void;
    const entered = new Promise<AbortSignal>((r) => { poolEntered = r; });
    const h2 = await codexHarness(upstream.origin, {
      poolId: "pool-slow",
      sessionAccount: async ({ signal }) => {
        assert.ok(signal);
        poolEntered(signal);
        await new Promise<void>((r) => { releasePool = r; });
        return "codex-a";
      },
    });
    const upgradesBefore = upstream.upgrades.length;
    const { port } = new URL(h2.origin);
    const key = randomBytes(16).toString("base64");
    const rawClient = connect(Number(port), "127.0.0.1", () => {
      rawClient.write(
        `GET /codex/responses HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${key}\r\nauthorization: Bearer ${h2.token}\r\nx-codex-turn-metadata: {"model":"gpt-6.2-sol"}\r\n\r\n`,
      );
    });
    const poolSignal = await entered;
    rawClient.end(); // half-close TCP FIN without destroy()
    await waitFor(() => poolSignal.aborted && h2.router.activeRequests() === 0);
    releasePool();
    rawClient.destroy();
    assert.equal(upstream.upgrades.length, upgradesBefore, "abandoned pending upgrade never dialed upstream");
  });

  test("upstream 101 with missing/invalid Upgrade/Connection, empty extensions, or unoffered subprotocol fails 502 and destroys upstream socket", async () => {
    captureLogs();
    let mode: "ext" | "emptyExt" | "proto" | "emptyProto" | "badUpgrade" | "badConn" | "okProto" = "ext";
    let upstreamDestroyed = false;
    const upstream = await mockWsUpstream((req, socket, head) => {
      upstreamDestroyed = false;
      socket.once("end", () => { upstreamDestroyed = true; socket.end(); });
      socket.once("close", () => { upstreamDestroyed = true; });
      const accept = wsAcceptKey(String(req.headers["sec-websocket-key"]));
      if (mode === "ext") {
        acceptUpstreamWs(req, socket, head, { "Sec-WebSocket-Extensions": "permessage-deflate" });
      } else if (mode === "emptyExt") {
        acceptUpstreamWs(req, socket, head, { "Sec-WebSocket-Extensions": "" });
      } else if (mode === "proto") {
        acceptUpstreamWs(req, socket, head, { "Sec-WebSocket-Protocol": "unoffered-proto" });
      } else if (mode === "emptyProto") {
        acceptUpstreamWs(req, socket, head, { "Sec-WebSocket-Protocol": "" });
      } else if (mode === "badUpgrade") {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      } else if (mode === "badConn") {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: keep-alive\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      } else {
        acceptUpstreamWs(req, socket, head, { "Sec-WebSocket-Protocol": "codex-v1" });
      }
    });
    const h = await codexHarness(upstream.origin);

    for (const badMode of ["ext", "emptyExt", "proto", "emptyProto", "badUpgrade", "badConn"] as const) {
      mode = badMode;
      const res = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
      assert.equal(res.status, 502, `mode ${badMode} must fail 502`);
      await waitFor(() => upstreamDestroyed);
    }

    mode = "proto";
    const rProtoMismatch = await connectWs(h.origin, "/codex/responses", {
      authorization: `Bearer ${h.token}`,
      "sec-websocket-protocol": "codex-v1",
    });
    assert.equal(rProtoMismatch.status, 502);
    await waitFor(() => upstreamDestroyed);

    mode = "okProto";
    const rOk = await connectWs(h.origin, "/codex/responses", {
      authorization: `Bearer ${h.token}`,
      "sec-websocket-protocol": "codex-v1, codex-v2",
    });
    assert.equal(rOk.status, 101);
    assert.equal(rOk.headers["sec-websocket-protocol"], "codex-v1");
    rOk.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);
  });

  test("oversized pre-101 head fails 400 without dialing and pre-bridge TCP FIN immediately aborts pending upstream dial", async () => {
    captureLogs();
    let upstreamDialSeen!: () => void;
    let upstreamDialClosed = false;
    const dialSeen = new Promise<void>((r) => { upstreamDialSeen = r; });
    const upstream = await mockWsUpstream((_req, socket) => {
      upstreamDialSeen();
      socket.once("close", () => { upstreamDialClosed = true; });
      socket.once("end", () => { upstreamDialClosed = true; socket.end(); });
      // Intentionally stall the 101 response to test pre-bridge client disconnect.
    });
    const h = await codexHarness(upstream.origin);

    // 1. Pre-101 head > 64 KiB -> immediate 400 without dialing upstream.
    const chunks: Buffer[] = [];
    const syntheticSock = new Duplex({
      read() {},
      write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
    });
    const key = randomBytes(16).toString("base64");
    const fakeReq = {
      method: "GET",
      url: "/codex/responses",
      headers: {
        host: "127.0.0.1",
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": key,
        authorization: `Bearer ${h.token}`,
      },
    } as unknown as http.IncomingMessage;
    h.router.handleUpgrade(fakeReq, syntheticSock, Buffer.alloc(65 * 1024, 0x41));
    await waitFor(() => Buffer.concat(chunks).toString("utf8").includes("400 Bad Request"));
    assert.equal(upstream.upgrades.length, 0, "oversized pre-101 head must never dial upstream");
    assert.equal(h.router.activeRequests(), 0);

    // 2. Client TCP FIN ("end") while upstream dial is stalled -> immediately aborts upstream dial and releases active count.
    const { port } = new URL(h.origin);
    const rawClient = connect(Number(port), "127.0.0.1", () => {
      rawClient.write(
        `GET /codex/responses HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${key}\r\nauthorization: Bearer ${h.token}\r\n\r\n`,
      );
    });
    await dialSeen;
    rawClient.end();
    await waitFor(() => upstreamDialClosed);
    await waitFor(() => h.router.activeRequests() === 0);
    rawClient.destroy();
  });

  test("RFC 6455 frame validation rejects non-minimal lengths, MSB bit 63, invalid close payloads, and invalid UTF-8", async () => {
    captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => { acceptUpstreamWs(req, socket, head); });
    const h = await codexHarness(upstream.origin);

    const sendBadAndExpectClose = async (rawBytes: Buffer, expectedCode: number, label: string) => {
      const conn = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
      assert.equal(conn.status, 101, label);
      conn.ws!.socket.write(rawBytes);
      await waitFor(() => conn.ws!.closed);
      assert.equal(conn.ws!.closeCode, expectedCode, label);
      await waitFor(() => h.router.activeRequests() === 0);
    };

    const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const maskPayload = (plain: Buffer) => {
      const out = Buffer.allocUnsafe(plain.length);
      for (let i = 0; i < plain.length; i++) out[i] = plain[i]! ^ mask[i & 3]!;
      return out;
    };

    // 1. Non-minimal 126 length (len = 10 encoded with 126) -> 1002
    {
      const hdr = Buffer.alloc(2 + 2 + 4);
      hdr[0] = 0x81; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(10, 2); mask.copy(hdr, 4);
      await sendBadAndExpectClose(Buffer.concat([hdr, maskPayload(Buffer.alloc(10, 0x61))]), 1002, "non-minimal 126");
    }

    // 2. Non-minimal 127 length (len = 1000 encoded with 127) -> 1002
    {
      const hdr = Buffer.alloc(2 + 8 + 4);
      hdr[0] = 0x81; hdr[1] = 0x80 | 127; hdr.writeBigUInt64BE(1000n, 2); mask.copy(hdr, 10);
      await sendBadAndExpectClose(hdr, 1002, "non-minimal 127");
    }

    // 3. 127 length with MSB (bit 63) set -> 1002 (NOT 1009!)
    {
      const hdr = Buffer.alloc(2 + 8 + 4);
      hdr[0] = 0x81; hdr[1] = 0x80 | 127; hdr.writeBigUInt64BE(0x8000000000000000n, 2); mask.copy(hdr, 10);
      await sendBadAndExpectClose(hdr, 1002, "127 MSB set");
    }

    // 4. Close frame with 1-byte payload -> 1002
    await sendBadAndExpectClose(encodeWsFrame(0x8, Buffer.from([0x03]), true, true), 1002, "1-byte close");

    // 5. Close frames with forbidden wire codes -> 1002
    for (const badCode of [999, 1004, 1005, 1006, 1015, 2999, 5000]) {
      const p = Buffer.alloc(2);
      p.writeUInt16BE(badCode, 0);
      await sendBadAndExpectClose(encodeWsFrame(0x8, p, true, true), 1002, `forbidden close code ${badCode}`);
    }

    // 6. Close frame with invalid UTF-8 reason -> 1007
    {
      const p = Buffer.from([0x03, 0xe8, 0xff, 0xfe]); // code 1000 + invalid UTF-8
      await sendBadAndExpectClose(encodeWsFrame(0x8, p, true, true), 1007, "invalid UTF-8 close reason");
    }

    // 7. Text frame with invalid UTF-8 -> 1007
    await sendBadAndExpectClose(encodeWsFrame(0x1, Buffer.from([0x68, 0x69, 0xc3, 0x28]), true, true), 1007, "invalid UTF-8 text");

    // 8. Truncated multibyte UTF-8 split across fragments -> 1007 on final fragment
    {
      const f1 = encodeWsFrame(0x1, Buffer.from([0xe4, 0xb8]), true, false); // first 2 bytes of 3-byte char
      const f2 = encodeWsFrame(0x0, Buffer.alloc(0), true, true); // empty fin terminates incomplete sequence
      await sendBadAndExpectClose(Buffer.concat([f1, f2]), 1007, "truncated UTF-8 across fragments");
    }
  });

  test("two-sided Close handshake stops post-Close data frames, relays Ping/Pong, and drains upstream Close + TCP FIN", async () => {
    captureLogs();
    const upstreamMessages: string[] = [];
    let upstreamCloseReceived = false;
    const upstream = await mockWsUpstream((req, socket, head) => {
      const ws = acceptUpstreamWs(req, socket, head);
      // Reply to Ping with Pong, and reply to Close with Close
      const poll = setInterval(() => {
        for (const ctrl of ws.controlFrames.splice(0)) {
          if (ctrl.opcode === 0x9) ws.sendPong(ctrl.payload);
          if (ctrl.opcode === 0x8) {
            upstreamCloseReceived = true;
            ws.sendClose(1000, "bye");
            ws.socket.end();
            clearInterval(poll);
          }
        }
      }, 10);
      ws.socket.once("close", () => clearInterval(poll));
      ws.nextMessage(0, 1000).then((m) => upstreamMessages.push(m.payload.toString("utf8"))).catch(() => {});
    });
    const h = await codexHarness(upstream.origin);
    const conn = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(conn.status, 101);
    const client = conn.ws!;

    // 1. Ping/Pong relay
    client.sendPing(Buffer.from("hello-ping"));
    await waitFor(() => client.controlFrames.some((f) => f.opcode === 0xa));
    const pong = client.controlFrames.find((f) => f.opcode === 0xa)!;
    assert.equal(pong.payload.toString("utf8"), "hello-ping");

    // 2. Two-sided Close: send Close followed immediately by a trailing data frame (must NOT be forwarded!)
    const t0 = Date.now();
    client.sendClose(1000, "done");
    client.sendText('{"type":"response.create","model":"should-not-forward"}');
    await waitFor(() => client.closed);
    assert.equal(upstreamCloseReceived, true);
    assert.equal(client.closeCode, 1000);
    assert.equal(upstreamMessages.length, 0, "data frames after Close must not be forwarded");
    assert.ok(Date.now() - t0 < 1000, "two-sided Close completed without waiting for CLOSE_GRACE_MS");
    await waitFor(() => h.router.activeRequests() === 0);
  });

  test("unpinned pool WS without a model hint is refused with 501; after HTTP Turn 1 pin, Turn 2 WS uses pinned account and pool removal revokes Turn 3", { skip: process.platform === "win32" }, async () => {
    captureLogs();
    const seenHttpAccounts: string[] = [];
    const seenWsAccounts: string[] = [];
    const upstream = http.createServer((req, res) => {
      const acct = String(req.headers["chatgpt-account-id"] ?? "");
      if (req.url?.startsWith("/backend-api/codex/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        // Only acct-b advertises gpt-6.2-sol, so model-aware admission MUST pick codex-b (never blindly member[0] codex-a!).
        const models = acct === "acct-b" ? [{ slug: "gpt-6.2-sol", display_name: "Sol" }] : [{ slug: "other-model", display_name: "Other" }];
        res.end(JSON.stringify({ models }));
        return;
      }
      seenHttpAccounts.push(acct);
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "resp_http_1", model: "gpt-6.2-sol", usage: { input_tokens: 10, output_tokens: 5 } }));
      });
    });
    const wsSockets = new Set<Duplex>();
    upstream.on("upgrade", (req, socket, head) => {
      wsSockets.add(socket);
      socket.once("close", () => wsSockets.delete(socket));
      seenWsAccounts.push(String(req.headers["chatgpt-account-id"] ?? ""));
      const ws = acceptUpstreamWs(req, socket, head);
      (async () => {
        for (let i = 0; i < 3; i++) {
          await ws.nextMessage(i, 3_000);
          ws.sendText(JSON.stringify({ type: "response.completed", response: { id: `ws_${i}`, model: "gpt-6.2-sol", usage: { input_tokens: 5, output_tokens: 2 } } }));
        }
      })().catch(() => {});
    });
    const upstreamOrigin = await listen(upstream);
    closers.push(() => { for (const s of wsSockets) s.destroy(); });

    const store = new StateStore(tempDir("ws-pool-"));
    store.init();
    const homeA = join(store.dir, "profiles", "codex-a");
    const homeB = join(store.dir, "profiles", "codex-b");
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    writeCodexAuth(homeA, fakeJwt(nowSeconds() + 3600, "renewed"), "acct-a");
    writeCodexAuth(homeB, fakeJwt(nowSeconds() + 3600, "renewed"), "acct-b");
    store.saveAccounts([
      { id: "codex-a", provider: "codex", home: homeA },
      { id: "codex-b", provider: "codex", home: homeB },
    ]);
    writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstreamOrigin } });

    const running = await startRouter(
      store,
      { codexCommand: process.execPath, codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "auth-file"] },
      { eventLog: false },
    );
    closers.push(() => running.close(true));

    const poolId = randomUUID();
    await ownerRequest(store, "pools/save", {
      id: poolId, name: "codex-pool", revision: 0, provider: "codex", policy: "most-remaining", accountIds: ["codex-a", "codex-b"],
    });
    const token = generateGatewayToken();
    store.saveClients([{ id: "pool-client", name: "codex-cli", tokenSha256: hashGatewayToken(token), createdAt: "", accounts: {}, pools: { codex: poolId } }]);

    const sid = "01a266a4-7908-7412-9b11-7c5558f73d99";

    // 1. Fresh unpinned pool WS without model hint -> 501 (cannot bypass model-aware admission!)
    const unpinnedNoSession = await connectWs(running.origin, "/codex/responses", { authorization: `Bearer ${token}` });
    assert.equal(unpinnedNoSession.status, 501);
    const unpinnedWithSession = await connectWs(running.origin, "/codex/responses", { authorization: `Bearer ${token}`, "session-id": sid });
    assert.equal(unpinnedWithSession.status, 501);
    assert.equal(seenWsAccounts.length, 0);

    // 2. Turn 1 over HTTP POST with model -> picks codex-b (only member with gpt-6.2-sol) and saves session pin
    const turn1 = await fetch(`${running.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "session-id": sid },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: [] }),
    });
    assert.equal(turn1.status, 200);
    assert.deepEqual(seenHttpAccounts, ["acct-b"]);

    // 3. Turn 2 over WS with same session-id and NO model header -> succeeds 101 on pinned codex-b!
    const turn2Ws = await connectWs(running.origin, "/codex/responses", { authorization: `Bearer ${token}`, "session-id": sid });
    assert.equal(turn2Ws.status, 101);
    assert.deepEqual(seenWsAccounts, ["acct-b"]);
    turn2Ws.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await turn2Ws.ws!.nextMessage(0);

    // 4. Remove codex-b from pool mid-session -> Turn 3 over the open WS is refused with 1008!
    await ownerRequest(store, "pools/save", {
      id: poolId, name: "codex-pool", revision: 1, provider: "codex", policy: "most-remaining", accountIds: ["codex-a"],
    });
    turn2Ws.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", turn: 3 }));
    await waitFor(() => turn2Ws.ws!.closed);
    assert.equal(turn2Ws.ws!.closeCode, 1008);
    await waitFor(() => running.activeRequests() === 0);
  });

  test("WS turn metrics record non-200 on EOF/idle-timeout and trigger onProviderResponse on in-band 429", async () => {
    captureLogs();
    let mode: "eof" | "idle" | "inband429" = "inband429";
    const upstream = await mockWsUpstream((req, socket, head) => {
      const ws = acceptUpstreamWs(req, socket, head);
      (async () => {
        await ws.nextMessage(0, 3_000);
        if (mode === "inband429") {
          ws.sendText(JSON.stringify({ type: "error", status: 429, retry_after: 45, error: { code: "rate_limit_exceeded", message: "quota reached" } }));
          await ws.nextMessage(1, 3_000);
          ws.sendText(JSON.stringify({ type: "response.failed", response: { id: "rf", error: { code: "rate_limit_exceeded" } } }));
        }
        // For "eof" and "idle", never send a final event.
      })().catch(() => {});
    });

    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const providerResponses: { status: number; retryAfter?: string | undefined }[] = [];
    const h = await codexHarness(upstream.origin, {
      limits: { streamIdleTimeoutMs: 120 },
      observer: metrics,
      onProviderResponse: (_acct, status, retryAfter) => providerResponses.push({ status, retryAfter }),
    });

    // 1. In-band 429 (both `error` and `response.failed`)
    mode = "inband429";
    const c429 = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(c429.status, 101);
    c429.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await c429.ws!.nextMessage(0);
    c429.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await c429.ws!.nextMessage(1);
    c429.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);

    assert.deepEqual(providerResponses, [
      { status: 101, retryAfter: undefined },
      { status: 429, retryAfter: "45" },
      { status: 429, retryAfter: undefined },
    ]);
    assert.equal(metrics.recentRequests()[0]!.status, 429);
    assert.equal(metrics.recentRequests()[0]!.outcome, "error");
    assert.equal(metrics.recentRequests()[1]!.status, 429);
    assert.equal(metrics.recentRequests()[1]!.outcome, "error");

    // 2. Client EOF mid-turn -> status 499, outcome "client_closed" (never 200)
    mode = "eof";
    const cEof = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(cEof.status, 101);
    cEof.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await new Promise((r) => setTimeout(r, 25));
    cEof.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);
    const eofEntry = metrics.recentRequests()[0]!;
    assert.equal(eofEntry.status, 499);
    assert.equal(eofEntry.outcome, "client_closed");

    // 3. Idle timeout mid-turn -> status 504, outcome "error" (never 200)
    mode = "idle";
    const cIdle = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(cIdle.status, 101);
    cIdle.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await waitFor(() => cIdle.ws!.closed);
    await waitFor(() => h.router.activeRequests() === 0);
    const idleEntry = metrics.recentRequests()[0]!;
    assert.equal(idleEntry.status, 504);
    assert.equal(idleEntry.outcome, "error");
  });

  test("oversized WS 403 error containing nested status: 429 does not trigger 429 cooldown", async () => {
    captureLogs();
    const upstream = await mockWsUpstream((req, socket, head) => {
      const ws = acceptUpstreamWs(req, socket, head);
      ws.nextMessage(0, 3_000).then(() => {
        ws.sendText(JSON.stringify({
          type: "error",
          status: 403,
          error: {
            code: "permission_denied",
            message: `nested {"status": 429, "retry_after": 60} ${"x".repeat(1_100_000)}`,
          },
          nested: { status: 429, code: "rate_limit_exceeded", retry_after: 60 },
        }));
      }).catch(() => {});
    });
    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const providerResponses: { status: number; retryAfter?: string | undefined }[] = [];
    const h = await codexHarness(upstream.origin, {
      observer: metrics,
      onProviderResponse: (_acct, status, retryAfter) => providerResponses.push({ status, retryAfter }),
    });

    const conn = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    assert.equal(conn.status, 101);
    conn.ws!.sendText(JSON.stringify({ type: "response.create", model: "gpt-6.2-sol" }));
    await conn.ws!.nextMessage(0);
    conn.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0);

    assert.deepEqual(providerResponses, [{ status: 101, retryAfter: undefined }]);
    assert.equal(metrics.recentRequests()[0]!.status, 403);
  });
});

/** An upstream whose 101 can be held back, exposing each accepted endpoint in order. Endpoints answer a Close. */
async function gatedWsUpstream(extraHeaders: () => Record<string, string> = () => ({})) {
  const endpoints: WsTestEndpoint[] = [];
  const upgradeSockets: Duplex[] = [];
  let gate: Promise<void> = Promise.resolve();
  let open!: () => void;
  const upstream = await mockWsUpstream((req, socket, head) => {
    upgradeSockets.push(socket);
    void gate.then(() => {
      if (socket.destroyed) return;
      const ws = acceptUpstreamWs(req, socket, head, extraHeaders());
      ws.autoReplyClose = true;
      endpoints.push(ws);
    });
  });
  return {
    ...upstream,
    endpoints,
    upgradeSockets,
    /** Holds every following 101 until `release()`. */
    hold: () => { gate = new Promise<void>((resolve) => { open = resolve; }); },
    release: () => open(),
  };
}

/** Connects a client endpoint that answers a Close like a conforming peer. */
async function connectReplyingWs(origin: string, headers: Record<string, string>) {
  const conn = await connectWs(origin, "/codex/responses", headers);
  if (conn.ws) conn.ws.autoReplyClose = true;
  return conn;
}

const create = (extra: Record<string, unknown> = {}) => JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", ...extra });
const completed = (id: string) => JSON.stringify({ type: "response.completed", response: { id, model: "gpt-6.2-sol", usage: { input_tokens: 5, output_tokens: 2 } } });
const closeCodeOf = (ws: WsTestEndpoint, code: number) => ws.controlFrames.some((f) => f.opcode === 0x8 && f.payload.length >= 2 && f.payload.readUInt16BE(0) === code);
const isGoingAway = (ws: WsTestEndpoint) => closeCodeOf(ws, WS_CLOSE_GOING_AWAY);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GOING_AWAY_FRAME = Buffer.from([0x88, 0x02, 0x03, 0xe9]);

/** A raw WebSocket client that allows half-open TCP, so the test sees exactly when the router sends FIN. */
function rawWsClient(origin: string, token: string): Promise<{ socket: ReturnType<typeof connect>; data: () => Buffer; endedAt: () => number | undefined; replyClose: () => void }> {
  const { port } = new URL(origin);
  const key = randomBytes(16).toString("base64");
  const chunks: Buffer[] = [];
  let endedAt: number | undefined;
  return new Promise((resolve, reject) => {
    const socket = connect({ port: Number(port), host: "127.0.0.1", allowHalfOpen: true }, () => {
      socket.write(`GET /codex/responses HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${key}\r\nauthorization: Bearer ${token}\r\n\r\n`);
    });
    socket.on("error", () => {});
    socket.on("end", () => { endedAt ??= Date.now(); });
    socket.on("close", () => { endedAt ??= Date.now(); });
    let upgraded = false;
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (upgraded) return;
      const text = Buffer.concat(chunks).toString("latin1");
      if (!text.includes("\r\n\r\n")) return;
      upgraded = true;
      if (!text.startsWith("HTTP/1.1 101")) { reject(new Error(`expected 101, got ${text.split("\r\n")[0]}`)); return; }
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(WS_CLOSE_GOING_AWAY, 0);
      resolve({ socket, data: () => Buffer.concat(chunks), endedAt: () => endedAt, replyClose: () => socket.write(encodeWsFrame(0x8, payload, true)) });
    });
  });
}

describe("WebSocket lifecycle: active accounting, graceful drain and 101 header clamping", () => {
  test("activeRequests counts the handshake and every in-flight turn, including overlapping ones, never an idle WebSocket", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const h = await codexHarness(upstream.origin, { observer: metrics });
    const auth = { authorization: `Bearer ${h.token}` };

    // Handshake: one active unit while the upstream 101 is pending.
    upstream.hold();
    const pending = connectWs(h.origin, "/codex/responses", auth);
    await waitFor(() => upstream.upgradeSockets.length === 1);
    assert.equal(h.router.activeRequests(), 1, "upgrade handshake is in-flight work");
    assert.equal(h.router.openWebSockets(), 1);
    upstream.release();
    const conn = await pending;
    assert.equal(conn.status, 101);
    const client = conn.ws!;
    await waitFor(() => upstream.endpoints.length === 1);
    const up = upstream.endpoints[0]!;
    assert.equal(h.router.activeRequests(), 0, "an idle bridged WebSocket is not in-flight work");
    assert.equal(h.router.openWebSockets(), 1);

    // Pings on an idle connection start no turn.
    client.sendPing(Buffer.from("keepalive"));
    await waitFor(() => up.controlFrames.some((f) => f.opcode === 0x9));
    assert.equal(h.router.activeRequests(), 0);

    // Every terminal event ends its turn; non-terminal events keep it running.
    let upIndex = 0;
    let clientIndex = 0;
    for (const terminal of [
      completed("r_ok"),
      JSON.stringify({ type: "response.failed", response: { id: "r_failed", status: "failed", error: { code: "server_error" } } }),
      JSON.stringify({ type: "response.incomplete", response: { id: "r_incomplete" } }),
      JSON.stringify({ type: "error", status: 400, error: { message: "bad request" } }),
    ]) {
      client.sendText(create());
      await up.nextMessage(upIndex++);
      assert.equal(h.router.activeRequests(), 1, "response.create starts a running turn");
      up.sendText(JSON.stringify({ type: "response.created", response: { id: "r" } }));
      up.sendText(JSON.stringify({ type: "response.output_text.delta", delta: "x" }));
      await client.nextMessage(clientIndex + 1);
      assert.equal(h.router.activeRequests(), 1, "non-terminal events keep the turn running");
      up.sendText(terminal);
      await client.nextMessage(clientIndex + 2);
      clientIndex += 3;
      await waitFor(() => h.router.activeRequests() === 0);
    }

    // Overlapping turns: B starts while A runs; A's terminal event leaves B counted.
    client.sendText(create({ turn: "A" }));
    client.sendText(create({ turn: "B" }));
    await up.nextMessage(upIndex + 1);
    upIndex += 2;
    assert.equal(h.router.activeRequests(), 2, "each in-flight turn holds its own unit");
    up.sendText(completed("r_A"));
    await client.nextMessage(clientIndex++);
    await sleep(20);
    assert.equal(h.router.activeRequests(), 1, "turn B is still in flight after A completes");
    up.sendText(completed("r_B"));
    await client.nextMessage(clientIndex++);
    await waitFor(() => h.router.activeRequests() === 0);
    const [entryB, entryA] = metrics.recentRequests();
    assert.equal(entryA!.status, 200, "turn A recorded by its own terminal event, not as superseded");
    assert.equal(entryB!.status, 200);

    // A late or out-of-turn terminal event never underflows the count.
    up.sendText(completed("r_late"));
    await client.nextMessage(clientIndex++);
    await sleep(20);
    assert.equal(h.router.activeRequests(), 0);

    // Malformed JSON still starts a turn, and the upstream's error event ends it.
    client.sendText("{not json");
    await up.nextMessage(upIndex++);
    assert.equal(h.router.activeRequests(), 1);
    up.sendText(JSON.stringify({ type: "error", status: 400, error: { message: "invalid json" } }));
    await client.nextMessage(clientIndex++);
    await waitFor(() => h.router.activeRequests() === 0);

    // Client disconnect with two turns in flight returns every unit and the connection.
    client.sendText(create({ turn: "C" }));
    client.sendText(create({ turn: "D" }));
    await up.nextMessage(upIndex + 1);
    assert.equal(h.router.activeRequests(), 2);
    client.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0 && h.router.openWebSockets() === 0);

    // Upstream disconnect mid-turn does too.
    const conn2 = await connectWs(h.origin, "/codex/responses", auth);
    assert.equal(conn2.status, 101);
    await waitFor(() => upstream.endpoints.length === 2);
    const up2 = upstream.endpoints[1]!;
    conn2.ws!.sendText(create());
    await up2.nextMessage(0);
    assert.equal(h.router.activeRequests(), 1);
    up2.socket.destroy();
    await waitFor(() => conn2.ws!.closed);
    await waitFor(() => h.router.activeRequests() === 0 && h.router.openWebSockets() === 0);
  });

  test("idle WebSockets do not consume the active request limit; open connections are capped separately", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const h = await codexHarness(upstream.origin, { limits: { maxActiveRequests: 1, maxWebSocketConnections: 2 } });
    const auth = { authorization: `Bearer ${h.token}` };

    const a = await connectWs(h.origin, "/codex/responses", auth);
    const b = await connectWs(h.origin, "/codex/responses", auth);
    assert.equal(a.status, 101);
    assert.equal(b.status, 101, "an idle WebSocket does not hold the single active request slot");
    assert.equal(h.router.activeRequests(), 0);
    assert.equal(h.router.openWebSockets(), 2);

    const c = await connectWs(h.origin, "/codex/responses", auth);
    assert.equal(c.status, 503);
    assert.equal(c.headers["retry-after"], "1");
    assert.match(c.body ?? "", /WebSocket connection limit/);

    a.ws!.socket.destroy();
    await waitFor(() => h.router.openWebSockets() === 1);
    const d = await connectWs(h.origin, "/codex/responses", auth);
    assert.equal(d.status, 101, "a closed connection frees its slot");
    b.ws!.socket.destroy();
    d.ws!.socket.destroy();
    await waitFor(() => h.router.openWebSockets() === 0);
  });

  test("a turn start past maxActiveRequests closes with 1013 without reaching upstream, leaving HTTP capacity intact", async () => {
    const logs = captureLogs();
    const upstream = await gatedWsUpstream();
    const h = await codexHarness(upstream.origin, { limits: { maxActiveRequests: 1 } });
    const auth = { authorization: `Bearer ${h.token}` };
    const a = await connectReplyingWs(h.origin, auth);
    const b = await connectReplyingWs(h.origin, auth);
    await waitFor(() => upstream.endpoints.length === 2);
    const [upA, upB] = upstream.endpoints as [WsTestEndpoint, WsTestEndpoint];

    a.ws!.sendText(create());
    await upA.nextMessage(0);
    assert.equal(h.router.activeRequests(), 1);

    b.ws!.sendText(create());
    await waitFor(() => b.ws!.closed);
    assert.equal(b.ws!.closeCode, WS_CLOSE_TRY_AGAIN_LATER, "refused turn closes with 1013 Try Again Later");
    await waitFor(() => isGoingAway(upB));
    assert.equal(upB.messages.length, 0, "the refused turn never reached upstream");
    assert.equal(h.router.activeRequests(), 1, "the refused turn took no unit");
    assert.ok(logs.some((line) => line.includes("ws.close") && line.includes("active_request_limit")));

    // The running turn is unaffected and gives its unit back.
    upA.sendText(completed("r_a"));
    await a.ws!.nextMessage(0);
    await waitFor(() => h.router.activeRequests() === 0);
    assert.equal(a.ws!.closed, false);
    a.ws!.sendText(create());
    await upA.nextMessage(1);
    assert.equal(h.router.activeRequests(), 1, "capacity is available again once the turn ends");
    a.ws!.socket.destroy();
    await waitFor(() => h.router.activeRequests() === 0 && h.router.openWebSockets() === 0);
  });

  test("graceful drain sends Close 1001 to idle WebSockets, resolves promptly once peers answer and refuses new upgrades with 503", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const h = await codexHarness(upstream.origin);
    const auth = { authorization: `Bearer ${h.token}` };
    const conns = [await connectReplyingWs(h.origin, auth), await connectReplyingWs(h.origin, auth)];
    await waitFor(() => upstream.endpoints.length === 2);
    assert.equal(h.router.openWebSockets(), 2);

    const t0 = Date.now();
    await h.router.drainUpgrades();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1_000, `idle drain should resolve promptly, took ${elapsed}ms`);
    for (const conn of conns) {
      await waitFor(() => conn.ws!.closed);
      // The test endpoints assert the mask bit: unmasked toward the client, masked toward upstream.
      assert.equal(conn.ws!.closeCode, WS_CLOSE_GOING_AWAY);
    }
    for (const up of upstream.endpoints) assert.ok(isGoingAway(up));
    assert.equal(h.router.activeRequests(), 0);
    assert.equal(h.router.openWebSockets(), 0);

    const refused = await connectWs(h.origin, "/codex/responses", auth);
    assert.equal(refused.status, 503);
    assert.equal(refused.headers["retry-after"], "1");
    assert.match(refused.body ?? "", /shutting down/);
    assert.equal(upstream.upgradeSockets.length, 2, "no upstream dial during drain");
    // Repeated and empty drains resolve at once.
    await h.router.drainUpgrades();
  });

  test("graceful drain completes the closing handshake before TCP FIN, and destroys a peer that never answers at the close grace", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const h = await codexHarness(upstream.origin);
    const answering = await rawWsClient(h.origin, h.token);
    const silent = await rawWsClient(h.origin, h.token);
    await waitFor(() => upstream.endpoints.length === 2);

    const t0 = Date.now();
    const drain = h.router.drainUpgrades();
    await waitFor(() => answering.data().includes(GOING_AWAY_FRAME) && silent.data().includes(GOING_AWAY_FRAME));
    await sleep(400);
    assert.equal(answering.endedAt(), undefined, "no TCP FIN before the peer answers the Close");
    assert.equal(silent.endedAt(), undefined);
    // Upstream answered at once, so its side has finished; the client side is still open.
    assert.equal(h.router.openWebSockets(), 2);

    const replied = Date.now();
    answering.replyClose();
    await waitFor(() => answering.endedAt() !== undefined, 1_000);
    assert.ok(answering.endedAt()! - replied < 500, "FIN follows the Close reply promptly");

    await drain;
    const elapsed = Date.now() - t0;
    assert.ok(silent.endedAt() !== undefined);
    assert.ok(silent.endedAt()! - t0 >= 1_500, `silent peer kept until the close grace, cut after ${silent.endedAt()! - t0}ms`);
    assert.ok(elapsed < 4_000, `drain bounded by the close grace, took ${elapsed}ms`);
    answering.socket.destroy();
    silent.socket.destroy();
    assert.equal(h.router.openWebSockets(), 0);
  });

  test("graceful drain lets running turns finish, then closes 1001; a new turn start during drain closes at once", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const h = await codexHarness(upstream.origin);
    const auth = { authorization: `Bearer ${h.token}` };
    const busy = await connectReplyingWs(h.origin, auth);
    const idle = await connectReplyingWs(h.origin, auth);
    await waitFor(() => upstream.endpoints.length === 2);
    const [upBusy, upIdle] = upstream.endpoints as [WsTestEndpoint, WsTestEndpoint];

    // Two overlapping turns on the busy connection.
    busy.ws!.sendText(create({ turn: 1 }));
    busy.ws!.sendText(create({ turn: 2 }));
    await upBusy.nextMessage(1);
    assert.equal(h.router.activeRequests(), 2);

    let drained = false;
    const drain = h.router.drainUpgrades().then(() => { drained = true; });
    await waitFor(() => idle.ws!.closed);
    assert.equal(idle.ws!.closeCode, WS_CLOSE_GOING_AWAY, "idle connection goes away at once");
    assert.ok(isGoingAway(upIdle));

    // The busy turns keep streaming and keep the router active.
    upBusy.sendText(JSON.stringify({ type: "response.output_text.delta", delta: "still streaming" }));
    await busy.ws!.nextMessage(0);
    upBusy.sendText(completed("r_1"));
    await busy.ws!.nextMessage(1);
    await sleep(100);
    assert.equal(drained, false);
    assert.equal(isGoingAway(busy.ws!), false, "no Close while turn 2 still runs");
    assert.equal(h.router.activeRequests(), 1, "a running turn is in-flight work during drain");
    const refused = await connectWs(h.origin, "/codex/responses", auth);
    assert.equal(refused.status, 503, "new upgrades are refused during drain");

    upBusy.sendText(completed("r_2"));
    const last = await busy.ws!.nextMessage(2);
    assert.equal(JSON.parse(last.payload.toString("utf8")).type, "response.completed", "terminal event is relayed before Close");
    await waitFor(() => busy.ws!.closed);
    assert.equal(busy.ws!.closeCode, WS_CLOSE_GOING_AWAY);
    assert.ok(isGoingAway(upBusy));
    await drain;
    assert.equal(h.router.activeRequests(), 0);
    assert.equal(h.router.openWebSockets(), 0);

    // A client that starts another turn while an earlier one is finishing is closed
    // with 1001 at once; the new turn is not forwarded and the earlier one is cut.
    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const h2 = await codexHarness(upstream.origin, { observer: metrics });
    const c2 = await connectReplyingWs(h2.origin, { authorization: `Bearer ${h2.token}` });
    await waitFor(() => upstream.endpoints.length === 3);
    const up2 = upstream.endpoints[2]!;
    c2.ws!.sendText(create());
    await up2.nextMessage(0);
    const drain2 = h2.router.drainUpgrades();
    c2.ws!.sendText(create({ turn: 2 }));
    await waitFor(() => c2.ws!.closed);
    assert.equal(c2.ws!.closeCode, WS_CLOSE_GOING_AWAY);
    await drain2;
    assert.equal(up2.messages.length, 1, "turn started during drain never reached upstream");
    assert.equal(h2.router.activeRequests(), 0);
    assert.equal(metrics.recentRequests()[0]!.status, 503, "the cut turn is recorded as 503");
  });

  test("the drain deadline cuts a stalled turn kept alive by Ping/Pong with Close 1001", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const h = await codexHarness(upstream.origin, { observer: metrics, limits: { webSocketDrainTimeoutMs: 300 } });
    const conn = await connectReplyingWs(h.origin, { authorization: `Bearer ${h.token}` });
    await waitFor(() => upstream.endpoints.length === 1);
    const up = upstream.endpoints[0]!;
    conn.ws!.sendText(create());
    await up.nextMessage(0);

    const keepAlive = setInterval(() => { if (!conn.ws!.closed) conn.ws!.sendPing(Buffer.from("k")); }, 50);
    try {
      const t0 = Date.now();
      await h.router.drainUpgrades();
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 250 && elapsed < 1_500, `stalled turn cut at the drain deadline, took ${elapsed}ms`);
    } finally {
      clearInterval(keepAlive);
    }
    assert.ok(up.controlFrames.some((f) => f.opcode === 0x9), "pings were relayed while the turn ran");
    assert.equal(conn.ws!.closeCode, WS_CLOSE_GOING_AWAY);
    assert.ok(isGoingAway(up));
    assert.equal(h.router.activeRequests(), 0);
    assert.equal(metrics.recentRequests()[0]!.status, 503);
  });

  test("a drain refuses pending handshakes with 503 at once and aborts their upstream dial or pool selection", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const h = await codexHarness(upstream.origin);
    upstream.hold();
    const pending = connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
    await waitFor(() => upstream.upgradeSockets.length === 1);
    assert.equal(h.router.activeRequests(), 1);
    let upstreamCut = false;
    upstream.upgradeSockets[0]!.once("end", () => { upstreamCut = true; });
    upstream.upgradeSockets[0]!.once("close", () => { upstreamCut = true; });

    const t0 = Date.now();
    const drain = h.router.drainUpgrades();
    const res = await pending;
    assert.ok(Date.now() - t0 < 1_000, "refused without waiting for the upstream 101");
    assert.equal(res.status, 503);
    assert.equal(res.headers["retry-after"], "1");
    assert.match(res.body ?? "", /shutting down/);
    await waitFor(() => upstreamCut);
    await drain;
    assert.equal(h.router.activeRequests(), 0);
    assert.equal(h.router.openWebSockets(), 0);
    // A 101 the half-open mock still writes after the cancel bridges nothing.
    upstream.release();
    await sleep(50);
    assert.equal(h.router.openWebSockets(), 0);
    assert.equal(h.router.activeRequests(), 0);

    // A stalled pool selection is refused the same way.
    let poolEntered!: (signal: AbortSignal) => void;
    const entered = new Promise<AbortSignal>((r) => { poolEntered = r; });
    const hp = await codexHarness(upstream.origin, {
      poolId: "pool-stalled",
      sessionAccount: async ({ signal }) => {
        assert.ok(signal);
        poolEntered(signal);
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        signal.throwIfAborted();
        throw new Error("expected pool cancellation");
      },
    });
    const pendingPool = connectWs(hp.origin, "/codex/responses", { authorization: `Bearer ${hp.token}`, "x-codex-turn-metadata": JSON.stringify({ model: "gpt-6.2-sol" }) });
    const poolSignal = await entered;
    const drainPool = hp.router.drainUpgrades();
    assert.ok(poolSignal.aborted, "drain cancels admission before it can reserve an account");
    assert.equal((await pendingPool).status, 503);
    await drainPool;
    assert.equal(hp.router.activeRequests(), 0);
    assert.equal(upstream.upgradeSockets.length, 1, "the stalled handshake never dialed upstream");
  });

  test("close(false) drains loopback and public listener WebSockets with 1001; idle restart waits for a running turn", { skip: process.platform === "win32" }, async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const store = new StateStore(tempDir("ws-drain-"));
    store.init();
    const home = join(store.dir, "profiles", "codex-a");
    mkdirSync(home, { recursive: true });
    writeCodexAuth(home, fakeJwt(nowSeconds() + 3600, "codex-a"), "acct-a");
    store.saveAccounts([{ id: "codex-a", provider: "codex", home }]);
    const token = generateGatewayToken();
    store.saveClients([{ id: "c1", name: "ws-client", tokenSha256: hashGatewayToken(token), createdAt: "", accounts: { codex: "codex-a" } }]);
    writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstream.origin } });

    const restarts: boolean[] = [];
    let closed: Promise<void> | undefined;
    // `now` runs only after startRouter resolves, so the closure sees `running`.
    const running = await startRouter(
      store,
      { codexCommand: process.execPath, codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "ok"] },
      {
        eventLog: false,
        public: { origin: "https://aar.example.com", port: 0 },
        restart: { note: () => {}, check: async () => {}, now: (force) => { restarts.push(force); closed = running.close(force); } },
      },
    );
    closers.push(() => running.close(true));
    const auth = { authorization: `Bearer ${token}` };
    const loop = await connectReplyingWs(running.origin, auth);
    const pubConn = await connectWs(`http://127.0.0.1:${running.public!.port}`, "/codex/responses", { ...auth, host: "aar.example.com" });
    pubConn.ws!.autoReplyClose = true;
    assert.equal(loop.status, 101);
    assert.equal(pubConn.status, 101);
    await waitFor(() => upstream.endpoints.length === 2);
    const [upLoop] = upstream.endpoints as [WsTestEndpoint, WsTestEndpoint];
    assert.equal(running.openWebSockets(), 2);

    // A running turn on an open WebSocket holds an idle restart back.
    loop.ws!.sendText(create());
    await upLoop.nextMessage(0);
    assert.equal(running.activeRequests(), 1);
    const { routerId } = await ownerRequest(store, "overview") as { routerId: string };
    await ownerRequest(store, "restart", { routerId, quietSeconds: 1 });
    await sleep(2_000);
    assert.deepEqual(restarts, [], "idle restart deferred while a WebSocket turn runs");

    // Once the turn ends, the open-but-idle WebSockets do not hold the restart back.
    upLoop.sendText(completed("r_restart"));
    await loop.ws!.nextMessage(0);
    await waitFor(() => restarts.length === 1, 5_000);
    assert.deepEqual(restarts, [false], "idle restart closes gracefully");
    const t0 = Date.now();
    await closed;
    assert.ok(Date.now() - t0 < 1_500, "graceful close finishes promptly with only idle WebSockets open");
    for (const conn of [loop, pubConn]) {
      await waitFor(() => conn.ws!.closed);
      assert.equal(conn.ws!.closeCode, WS_CLOSE_GOING_AWAY);
    }
    for (const up of upstream.endpoints) assert.ok(isGoingAway(up));
    assert.equal(running.activeRequests(), 0);
    assert.equal(running.openWebSockets(), 0);
  });

  test("PublicListener.close() refuses late upgrades with 503 and drains or destroys inference WebSockets instead of hanging", async () => {
    captureLogs();
    const upstream = await gatedWsUpstream();
    const startPub = (h: Awaited<ReturnType<typeof codexHarness>>, drain: boolean) => startPublic({
      origin: "https://aar.example.com",
      port: 0,
      maxHeaderBytes: h.router.limits.maxHeaderBytes,
      requestTimeoutMs: h.router.limits.clientRequestTimeoutMs,
      surfaces: {
        inference: h.router.handleRequest,
        inferenceUpgrade: h.router.handleUpgrade,
        ...(drain ? { drainInferenceUpgrades: h.router.drainUpgrades } : {}),
        control: (_req, res) => { res.writeHead(404); res.end(); },
      },
    });

    // With the router's drain: the idle inference WebSocket gets 1001 and close resolves.
    const h1 = await codexHarness(upstream.origin);
    const pub1 = await startPub(h1, true);
    const c1 = await connectWs(`http://127.0.0.1:${pub1.port}`, "/codex/responses", { host: "aar.example.com", authorization: `Bearer ${h1.token}` });
    assert.equal(c1.status, 101);
    c1.ws!.autoReplyClose = true;

    // An accepted connection whose upgrade request is still arriving when close begins.
    const late = connect(pub1.port, "127.0.0.1");
    let lateReply = "";
    late.on("data", (chunk) => { lateReply += chunk.toString("latin1"); });
    late.on("error", () => {});
    await new Promise<void>((r) => late.once("connect", () => r()));
    late.write(`GET /codex/responses HTTP/1.1\r\nhost: aar.example.com\r\nconnection: Upgrade\r\nupgrade: websocket\r\n`);
    await sleep(50);

    const t0 = Date.now();
    const closing = pub1.close();
    late.write(`sec-websocket-version: 13\r\nsec-websocket-key: ${randomBytes(16).toString("base64")}\r\nauthorization: Bearer ${h1.token}\r\n\r\n`);
    await waitFor(() => lateReply.includes("\r\n\r\n"));
    assert.match(lateReply, /^HTTP\/1\.1 503/, "late upgrade after close began is refused");
    assert.match(lateReply, /retry-after: 1/i);
    await closing;
    assert.ok(Date.now() - t0 < 1_500, "standalone close does not hang on the idle inference WebSocket");
    await waitFor(() => c1.ws!.closed);
    assert.equal(c1.ws!.closeCode, WS_CLOSE_GOING_AWAY);
    late.destroy();

    // Without a drain callback, close destroys the inference WebSocket rather than hang.
    const h2 = await codexHarness(upstream.origin);
    const pub2 = await startPub(h2, false);
    const c2 = await connectWs(`http://127.0.0.1:${pub2.port}`, "/codex/responses", { host: "aar.example.com", authorization: `Bearer ${h2.token}` });
    assert.equal(c2.status, 101);
    const t1 = Date.now();
    await pub2.close();
    assert.ok(Date.now() - t1 < 1_000);
    await waitFor(() => c2.ws!.closed);
    await waitFor(() => h2.router.openWebSockets() === 0);
  });

  test("refusal teardown is armed before end(), survives a stalled write, and is cleared by a prompt close", async () => {
    // A peer that never reads: the write never finishes, so "finish" never fires.
    const stalled = new Duplex({ read() {}, write(_chunk, _enc, _cb) { /* never completes */ } });
    stalled.on("error", () => {});
    armRefusalTeardown(stalled, 50);
    stalled.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
    await waitFor(() => stalled.destroyed, 1_000);

    // A prompt close clears the timer: no second destroy later.
    const prompt = new Duplex({ read() {}, write(_chunk, _enc, cb) { cb(); } });
    let destroys = 0;
    const destroy = prompt.destroy.bind(prompt);
    prompt.destroy = (error?: Error) => { destroys++; return destroy(error); };
    armRefusalTeardown(prompt, 50);
    prompt.destroy();
    await sleep(120);
    assert.equal(destroys, 1, "timer cleared on close");
  });

  test("x-codex-websocket-max-message-bytes on 101 is clamped to maxBodyBytes, preserved below it, and left alone when malformed", async () => {
    assert.equal(clampMaxMessageBytesHeader("200000000", 1_048_576), "1048576");
    assert.equal(clampMaxMessageBytesHeader(" 99999999999999999999999 ", 1_048_576), "1048576");
    assert.equal(clampMaxMessageBytesHeader("1048577", 1_048_576), "1048576");
    assert.equal(clampMaxMessageBytesHeader("1048576", 1_048_576), "1048576");
    assert.equal(clampMaxMessageBytesHeader("4096", 1_048_576), "4096");
    // Leading zeros compare by value, not length.
    assert.equal(clampMaxMessageBytesHeader("000999999999", 1_048_576), "1048576");
    assert.equal(clampMaxMessageBytesHeader("000000065536", 1_048_576), "000000065536");
    // Exact beyond 2^53: one more than the limit still clamps.
    assert.equal(clampMaxMessageBytesHeader("9007199254740992", 9007199254740991), "9007199254740991");
    for (const malformed of ["", "abc", "-5", "+200000000", "123.45", "1.5e9", "0x7fffffff", "200000000 bytes"]) {
      assert.equal(clampMaxMessageBytesHeader(malformed, 1_048_576), malformed, `malformed ${JSON.stringify(malformed)} is relayed unchanged`);
    }
    for (const badLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      assert.equal(clampMaxMessageBytesHeader("200000000", badLimit), "200000000", `maxBodyBytes ${badLimit} gives no clamp`);
    }

    const logs = captureLogs();
    let advertised = "";
    const upstream = await gatedWsUpstream(() => ({ "X-Codex-WebSocket-Max-Message-Bytes": advertised }));
    const maxBodyBytes = 1_048_576;
    const h = await codexHarness(upstream.origin, { limits: { maxBodyBytes } });
    const cases: [string, string][] = [
      ["268435456", String(maxBodyBytes)],
      ["1048577", String(maxBodyBytes)],
      ["000999999999", String(maxBodyBytes)],
      [String(maxBodyBytes), String(maxBodyBytes)],
      ["65536", "65536"],
      ["123.45", "123.45"],
      ["unlimited", "unlimited"],
      ["-1", "-1"],
    ];
    for (const [sent, expected] of cases) {
      advertised = sent;
      const conn = await connectWs(h.origin, "/codex/responses", { authorization: `Bearer ${h.token}` });
      assert.equal(conn.status, 101);
      assert.equal(conn.headers["x-codex-websocket-max-message-bytes"], expected, `upstream ${sent}`);
      conn.ws!.socket.destroy();
    }
    await waitFor(() => h.router.openWebSockets() === 0);
    const clampedUpgrades = logs.filter((line) => line.includes("ws.upgrade") && line.includes("maxMessageBytesClamped"));
    assert.equal(clampedUpgrades.length, 3, "only clamped upgrades record the clamp");
  });
});

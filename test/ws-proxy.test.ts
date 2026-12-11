import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { after, describe, test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { CredentialCoordinator } from "../src/coordinator.ts";
import { credentialReaderFor } from "../src/credentials.ts";
import { generateGatewayToken, hashGatewayToken } from "../src/gateway-auth.ts";
import type { RenewalHelper } from "../src/helpers.ts";
import { Metrics } from "../src/metrics.ts";
import { startPublic } from "../src/public.ts";
import { createRouter, type RouterDeps } from "../src/server.ts";
import { DEFAULT_LIMITS, type AccountConfig, type GatewayClientRecord, type Limits } from "../src/types.ts";
import { wsAcceptKey } from "../src/ws-proxy.ts";
import { captureLogs, fakeJwt, listen, mockUpstream, tempDir, waitFor, writeCodexAuth } from "./support.ts";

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
  closeCode: number | undefined;
  private waiters: (() => void)[] = [];

  constructor(socket: Duplex, head: Buffer, expectMasked: boolean, sendMasked: boolean) {
    this.socket = socket;
    this.expectMasked = expectMasked;
    this.sendMasked = sendMasked;
    socket.on("data", (chunk: Buffer) => { this.chunks.push(chunk); this.total += chunk.length; this.drain(); });
    socket.on("close", () => { this.closed = true; this.notify(); });
    socket.on("error", () => { this.closed = true; this.notify(); });
    if (head.length) { this.chunks.push(head); this.total += head.length; this.drain(); }
  }

  sendText(text: string): void {
    this.socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8"), this.sendMasked, true));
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

  sendClose(code = 1000): void {
    const p = Buffer.alloc(2);
    p.writeUInt16BE(code, 0);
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

  test("413 rejections are recorded in Metrics when account is known without touching upstream", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const metrics = new Metrics();
    closers.push(() => metrics.close());
    const h = await codexHarness(upstream.origin, { limits: { maxBodyBytes: 1024 }, observer: metrics });

    const res = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "session-id": "01a26633-7c46-7b13-8448-1b726fa25533" },
      body: JSON.stringify({ model: "gpt-6.2-sol", data: "x".repeat(4096) }),
    });
    assert.equal(res.status, 413);
    assert.equal(upstream.requests.length, 0);
    await waitFor(() => metrics.recentRequests().length === 1);
    const entry = metrics.recentRequests()[0]!;
    assert.equal(entry.status, 413);
    assert.equal(entry.outcome, "error");
    assert.equal(entry.accountId, "codex-a");
    assert.equal(entry.sessionId, "01a26633-7c46-7b13-8448-1b726fa25533");
    assert.ok(entry.bytesUp > 4096);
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
    assert.equal(h.router.activeRequests(), 1);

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
});

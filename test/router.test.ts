import assert from "node:assert/strict";
import http from "node:http";
import { connect } from "node:net";
import { describe, test } from "node:test";
import { CredentialCoordinator } from "../src/coordinator.ts";
import { credentialReaderFor } from "../src/credentials.ts";
import { generateGatewayToken, hashGatewayToken } from "../src/gateway-auth.ts";
import type { RenewalHelper } from "../src/helpers.ts";
import { createRouter } from "../src/server.ts";
import type { AccountConfig, GatewayClientRecord, Limits } from "../src/types.ts";
import { gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Metrics, type RequestStart } from "../src/metrics.ts";
import { captureLogs, fakeJwt, listen, mockUpstream, tempDir, waitFor, writeClaudeCredentials, writeCodexAuth, type MockUpstream } from "./support.ts";

const CLAUDE_ACCESS = "SECRET-CLAUDE-ACCESS-1";
const nowSeconds = () => Math.floor(Date.now() / 1000);

interface Harness {
  origin: string;
  token: string;
  clients: GatewayClientRecord[];
  claude: AccountConfig;
  codex: AccountConfig;
  coordinators: Map<string, CredentialCoordinator>;
  helperRuns: () => number;
  active: () => number;
}

async function harness(
  upstream: MockUpstream,
  options: { limits?: Partial<Limits>; claudeHelper?: RenewalHelper; onProviderResponse?: Parameters<typeof createRouter>[0]["onProviderResponse"];
    requestCompression?: Parameters<typeof createRouter>[0]["requestCompression"]; observer?: Parameters<typeof createRouter>[0]["observer"] } = {},
): Promise<Harness> {
  const claude: AccountConfig = { id: "claude-a", provider: "claude", home: tempDir() };
  const codex: AccountConfig = { id: "codex-a", provider: "codex", home: tempDir() };
  writeClaudeCredentials(claude.home, CLAUDE_ACCESS, Date.now() + 3600_000);
  writeCodexAuth(codex.home, fakeJwt(nowSeconds() + 3600, "codex"), "acct-123");
  let runs = 0;
  const helper: RenewalHelper | undefined = options.claudeHelper
    ? async (context) => (runs++, options.claudeHelper!(context))
    : undefined;
  const coordinators = new Map<string, CredentialCoordinator>();
  for (const account of [claude, codex]) {
    coordinators.set(
      account.id,
      new CredentialCoordinator({
        account,
        read: credentialReaderFor(account.provider, account.home),
        helper: account === claude ? helper : undefined,
        helperContext: { workDir: tempDir() },
      }),
    );
  }
  const token = generateGatewayToken();
  const clients: GatewayClientRecord[] = [
    { id: "c1", name: "laptop", tokenSha256: hashGatewayToken(token), createdAt: "", accounts: { claude: "claude-a", codex: "codex-a" } },
  ];
  const router = createRouter({
    config: {
      listen: { host: "127.0.0.1", port: 0 },
      upstreams: { claude: upstream.origin, codex: upstream.origin },
      ...(options.limits ? { limits: options.limits } : {}),
    },
    clients: () => clients,
    coordinators,
    ...(options.onProviderResponse ? { onProviderResponse: options.onProviderResponse } : {}),
    ...(options.requestCompression ? { requestCompression: options.requestCompression } : {}),
    ...(options.observer ? { observer: options.observer } : {}),
  });
  const origin = await listen(router.server);
  return { origin, token, clients, claude, codex, coordinators, helperRuns: () => runs, active: router.activeRequests };
}

async function post(url: string, headers: Record<string, string>, body = "{}") {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

describe("router authentication and routing", () => {
  test("unauthenticated, revoked and unknown requests never reach the upstream", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream);

    assert.equal((await post(`${h.origin}/claude/v1/messages`, {})).status, 401);
    assert.equal((await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${generateGatewayToken()}` })).status, 401);
    assert.equal((await post(`${h.origin}/claude/v1/complete`, { authorization: `Bearer ${h.token}` })).status, 404);
    assert.equal((await post(`${h.origin}/openai/v1/chat/completions`, { authorization: `Bearer ${h.token}` })).status, 404);
    assert.equal((await post(`${h.origin}/claude/v1/models`, { authorization: `Bearer ${h.token}` })).status, 405);
    assert.equal((await post(`${h.origin}/claude/v1/messages/../../admin`, { authorization: `Bearer ${h.token}` })).status, 404);

    h.clients[0]!.revokedAt = new Date().toISOString();
    const revoked = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` });
    assert.equal(revoked.status, 401);
    assert.equal(JSON.parse(revoked.text).error.type, "authentication_error");
    assert.equal(upstream.requests.length, 0);
  });

  test("upstream response headers reach the provider-response hook before the body is relayed", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => {
      res.setHeader("anthropic-ratelimit-unified-5h-utilization", "0.02");
      res.setHeader("anthropic-ratelimit-unified-5h-reset", "1791214800");
      res.end("{}");
    });
    const seen: { accountId: string; status: number; retryAfter: string | undefined; utilization: string | undefined }[] = [];
    const h = await harness(upstream, { onProviderResponse: (accountId, status, retryAfter, headers) =>
      seen.push({ accountId, status, retryAfter, utilization: headers?.["anthropic-ratelimit-unified-5h-utilization"] as string | undefined }) });
    const response = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` });
    assert.equal(response.status, 200);
    assert.deepEqual(seen, [{ accountId: "claude-a", status: 200, retryAfter: undefined, utilization: "0.02" }]);
  });

  test("a client cannot use a provider it was not granted", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream);
    delete h.clients[0]!.accounts.codex;
    assert.equal((await post(`${h.origin}/codex/responses`, { authorization: `Bearer ${h.token}` })).status, 403);
    assert.equal(upstream.requests.length, 0);
  });

  test("absolute-form proxy targets are rejected", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream);
    const { port } = new URL(h.origin);
    const raw = await new Promise<string>((resolve) => {
      const socket = connect(Number(port), "127.0.0.1", () => {
        socket.write(`POST http://evil.example/claude/v1/messages HTTP/1.1\r\nhost: evil.example\r\nauthorization: Bearer ${h.token}\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`);
      });
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(data));
    });
    assert.match(raw, /^HTTP\/1.1 400/);
    assert.equal(upstream.requests.length, 0);
  });
});

describe("credential substitution", () => {
  test("claude: client auth is stripped and replaced with the account OAuth token and beta", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "upstream=1", "request-id": "req_1" });
      res.end('{"ok":true}');
    });
    const h = await harness(upstream);
    const response = await post(
      `${h.origin}/claude/v1/messages?beta=true`,
      {
        "x-api-key": h.token,
        authorization: `Bearer ${h.token}`,
        cookie: "session=client",
        "anthropic-beta": "interleaved-thinking-2025-05-14",
        "anthropic-version": "2023-06-01",
        "x-stainless-lang": "js",
        "x-forwarded-for": "10.0.0.1",
      },
      '{"model":"m"}',
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("request-id"), "req_1");

    const seen = upstream.requests[0]!;
    assert.equal(seen.url, "/v1/messages?beta=true");
    assert.equal(seen.headers.authorization, `Bearer ${CLAUDE_ACCESS}`);
    assert.equal(seen.headers["x-api-key"], undefined);
    assert.equal(seen.headers.cookie, undefined);
    assert.equal(seen.headers["x-forwarded-for"], undefined);
    assert.equal(seen.headers["anthropic-beta"], "interleaved-thinking-2025-05-14,oauth-2025-04-20");
    assert.equal(seen.headers["x-stainless-lang"], "js");
    assert.equal(seen.body, '{"model":"m"}');
    assert.ok(!JSON.stringify(seen.headers).includes(h.token));
  });

  test("claude: a client's own sign-in beside the dedicated header is neither used nor forwarded nor logged", async () => {
    const logs = captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end('{"ok":true}'));
    const h = await harness(upstream);
    const signIn = "sk-ant-oat01-CLIENT-SIGN-IN";
    const response = await post(`${h.origin}/claude/v1/messages?beta=true`, {
      "x-aar-gateway-token": h.token,
      authorization: `Bearer ${signIn}`,
      "anthropic-beta": "oauth-2025-04-20",
    });
    assert.equal(response.status, 200);
    const seen = upstream.requests[0]!;
    assert.equal(seen.headers.authorization, `Bearer ${CLAUDE_ACCESS}`);
    assert.equal(seen.headers["x-aar-gateway-token"], undefined);
    assert.equal(seen.headers["anthropic-beta"], "oauth-2025-04-20");
    const forwarded = JSON.stringify(seen.headers);
    for (const secret of [signIn, h.token]) assert.ok(!forwarded.includes(secret), secret);
    await waitFor(() => logs.some((line) => line.includes('"event":"request"')));
    for (const secret of [signIn, h.token]) assert.ok(!logs.join("\n").includes(secret), secret);
  });

  test("claude: a client sign-in without a valid gateway token is refused before the upstream", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream);
    const signIn = { authorization: "Bearer sk-ant-oat01-CLIENT-SIGN-IN" };
    assert.equal((await post(`${h.origin}/claude/v1/messages`, signIn)).status, 401);
    assert.equal((await post(`${h.origin}/claude/v1/messages`, { ...signIn, "x-aar-gateway-token": generateGatewayToken() })).status, 401);
    h.clients[0]!.revokedAt = "2026-11-04T00:00:00Z";
    assert.equal((await post(`${h.origin}/claude/v1/messages`, { ...signIn, "x-aar-gateway-token": h.token })).status, 401);
    assert.equal(upstream.requests.length, 0);
  });

  test("codex: responses route maps to the ChatGPT backend path with account id", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream);
    const response = await post(`${h.origin}/codex/responses`, { authorization: `Bearer ${h.token}`, originator: "codex_cli_rs", session_id: "s1" });
    assert.equal(response.status, 200);
    const seen = upstream.requests[0]!;
    assert.equal(seen.url, "/backend-api/codex/responses");
    assert.match(String(seen.headers.authorization), /^Bearer eyJ/);
    assert.equal(seen.headers["chatgpt-account-id"], "acct-123");
    assert.equal(seen.headers.originator, "codex_cli_rs");
    assert.equal(seen.headers.session_id, "s1");
  });

  test("upstream redirects are refused and not followed", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => {
      res.writeHead(307, { location: "https://elsewhere.example/steal" });
      res.end();
    });
    const h = await harness(upstream);
    const response = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
    assert.equal(upstream.requests.length, 1);
  });

  test("oversized bodies are rejected before credential or upstream work", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream, { limits: { maxBodyBytes: 1024 } });
    const response = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` }, "x".repeat(4096));
    assert.equal(response.status, 413);
    assert.equal(upstream.requests.length, 0);
  });

  test("websocket upgrades are explicitly refused on non-websocket routes and validated on codex", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream);
    const upgradeStatus = (path: string) => new Promise<number | undefined>((resolve) => {
      const req = http.request(`${h.origin}${path}`, {
        headers: { connection: "Upgrade", upgrade: "websocket", authorization: `Bearer ${h.token}` },
      });
      req.on("response", (res) => { res.resume(); resolve(res.statusCode); });
      req.on("upgrade", () => resolve(101));
      req.end();
    });
    assert.equal(await upgradeStatus("/claude/v1/messages"), 501);
    assert.equal(await upgradeStatus("/codex/models"), 501);
    assert.equal(await upgradeStatus("/codex/responses"), 400, "missing sec-websocket-key/version");
    assert.equal(upstream.requests.length, 0);
  });
});

describe("streaming and cancellation", () => {
  test("SSE chunks are relayed before the upstream finishes", async () => {
    captureLogs();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const upstream = await mockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      gate.then(() => res.end("event: message_stop\ndata: {}\n\n"));
    });
    const h = await harness(upstream);
    const response = await fetch(`${h.origin}/claude/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: "{}",
    });
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /message_start/);
    release();
    let rest = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += new TextDecoder().decode(chunk.value);
    assert.match(rest, /message_stop/);
  });

  test("client disconnect tears down the upstream request", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
      const timer = setInterval(() => res.write("data: tick\n\n"), 20);
      res.on("close", () => clearInterval(timer));
    });
    const h = await harness(upstream);
    const controller = new AbortController();
    const response = await fetch(`${h.origin}/claude/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    await waitFor(() => upstream.closedEarly === 1);
    await waitFor(() => h.active() === 0);
  });

  test("Codex HTTP SSE without Content-Type records usage, cost and zero unreported; 400 still records requested model", async () => {
    captureLogs();
    let now = Date.parse("2026-10-15T12:00:00Z");
    const metrics = new Metrics({ now: () => now });
    let call = 0;
    const upstream = await mockUpstream((_req, res) => {
      call++;
      if (call === 1) {
        // Real chatgpt.com/backend-api/codex/responses returns 200 chunked SSE without a Content-Type header.
        res.writeHead(200);
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { model: "gpt-5.5-codex" } })}\n\n`);
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello world" })}\n\n`);
        res.end(`event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            model: "gpt-5.5-codex",
            service_tier: "priority",
            usage: {
              input_tokens: 1000,
              input_tokens_details: { cached_tokens: 800 },
              output_tokens: 50,
              output_tokens_details: { reasoning_tokens: 20 },
            },
          },
        })}\n\n`);
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"error":{"message":"invalid request"}}');
    });
    const h = await harness(upstream, { observer: metrics });

    const ok = await post(
      `${h.origin}/codex/responses`,
      { authorization: `Bearer ${h.token}` },
      JSON.stringify({ model: "gpt-5.5", input: "hi" }),
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), null, "upstream omitted content-type");
    await waitFor(() => metrics.recentRequests().some((e) => e.outcome === "ok"));

    const sseEntry = metrics.recentRequests()[0]!;
    assert.equal(sseEntry.model, "gpt-5.5-codex", "authoritative upstream model overrides seeded request model");
    assert.deepEqual(sseEntry.usage, {
      input: 200,
      cacheRead: 800,
      cacheWrite: 0,
      output: 50,
      reasoning: 20,
      cacheWrite1h: 0,
      webSearches: 0,
    });
    assert.equal(sseEntry.serviceTier, "priority");
    assert.equal(sseEntry.estimated, false);
    assert.ok(sseEntry.cost !== null && sseEntry.cost > 0, `expected positive cost, got ${sseEntry.cost}`);

    now += 1000;
    assert.equal(metrics.snapshot().scopes["account:codex-a"]!.minute.unreported, 0);
    assert.equal(metrics.snapshot().scopes.all!.minute.unreported, 0);

    const bad = await post(
      `${h.origin}/codex/responses`,
      { authorization: `Bearer ${h.token}` },
      JSON.stringify({ model: "gpt-6.3-astra", input: "bad" }),
    );
    assert.equal(bad.status, 400);
    await waitFor(() => metrics.recentRequests().length === 2 && metrics.recentRequests()[0]!.outcome === "error");

    const errEntry = metrics.recentRequests()[0]!;
    assert.equal(errEntry.status, 400);
    assert.equal(errEntry.model, "gpt-6.3-astra", "requested model is recorded even on 4xx responses");
  });

  test("duplicate upstream Content-Type values are ambiguous for usage detection", async () => {
    captureLogs();
    const metrics = new Metrics();
    const payload = `data: ${JSON.stringify({ type: "response.completed", response: { model: "reported", usage: { input_tokens: 5 } } })}\n\n`;
    const upstream = await mockUpstream((_req, res) => {
      res.writeHead(200, ["Content-Type", "application/json", "Content-Type", "text/event-stream"]);
      res.end(payload);
    });
    const h = await harness(upstream, { observer: metrics });
    const response = await post(`${h.origin}/codex/responses`, { authorization: `Bearer ${h.token}` }, '{"model":"requested"}');
    assert.equal(response.status, 200);
    assert.equal(response.text, payload);
    await waitFor(() => metrics.recentRequests()[0]?.outcome === "ok");
    assert.equal(metrics.recentRequests()[0]!.model, "reported");
    assert.equal(metrics.recentRequests()[0]!.usage.input, 5);
  });

  test("Codex HTTP cancellation retains the seeded model and releases metrics", async () => {
    captureLogs();
    const metrics = new Metrics();
    const upstream = await mockUpstream((_req, res) => res.write(": keepalive\n\n"));
    const h = await harness(upstream, { observer: metrics });
    const controller = new AbortController();
    const response = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}` },
      body: '{"model":"requested"}',
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    await response.body!.getReader().read();
    controller.abort();
    await waitFor(() => upstream.closedEarly === 1 && metrics.recentRequests()[0]?.outcome === "client_closed");
    assert.equal(metrics.recentRequests()[0]!.model, "requested");
    assert.equal(metrics.snapshot().scopes.all!.active, 0);
  });

  test("Codex compaction uses the response model when present and the request model on errors", async () => {
    captureLogs();
    const metrics = new Metrics();
    const upstream = await mockUpstream((req, res) => {
      if (req.url?.endsWith("?bad")) { res.writeHead(400).end("{}"); return; }
      res.end(JSON.stringify({ object: "response.compaction", model: "reported", usage: { input_tokens: 7, output_tokens: 2 } }));
    });
    const h = await harness(upstream, { observer: metrics });
    const url = `${h.origin}/codex/responses/compact`;
    const headers = { authorization: `Bearer ${h.token}` };
    assert.equal((await post(url, headers, '{"model":"requested"}')).status, 200);
    await waitFor(() => metrics.recentRequests()[0]?.outcome === "ok");
    assert.equal(upstream.requests[0]!.url, "/backend-api/codex/responses/compact");
    assert.equal(metrics.recentRequests()[0]!.model, "reported");
    assert.equal(metrics.recentRequests()[0]!.usage.input, 7);
    assert.equal((await post(url + "?bad", headers, '{"model":"requested"}')).status, 400);
    await waitFor(() => metrics.recentRequests()[0]?.outcome === "error");
    assert.equal(metrics.recentRequests()[0]!.model, "requested");
  });
});

describe("upstream authentication failures", () => {
  test("a 401 triggers one coordinated renewal and a single retry", async () => {
    captureLogs();
    const upstream = await mockUpstream((req, res) => {
      if (req.headers.authorization === `Bearer ${CLAUDE_ACCESS}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}');
        return;
      }
      res.end('{"ok":true}');
    });
    let h!: Harness;
    const statuses: number[] = [];
    h = await harness(upstream, {
      onProviderResponse: (_accountId, status) => { statuses.push(status); },
      claudeHelper: async () => {
        writeClaudeCredentials(h.claude.home, "SECRET-CLAUDE-ACCESS-2", Date.now() + 3600_000);
        return { outcome: "completed" };
      },
    });
    const response = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` }, '{"n":1}');
    assert.equal(response.status, 200);
    assert.equal(h.helperRuns(), 1);
    assert.equal(upstream.requests.length, 2);
    assert.equal(upstream.requests[1]!.headers.authorization, "Bearer SECRET-CLAUDE-ACCESS-2");
    assert.equal(upstream.requests[1]!.body, '{"n":1}');
    assert.deepEqual(statuses, [200], "a recovered 401 does not report a provider rejection");
  });

  test("a client that leaves during 401 recovery gets no retry and the router keeps serving", async () => {
    captureLogs();
    const upstream = await mockUpstream((req, res) => {
      if (req.headers.authorization === `Bearer ${CLAUDE_ACCESS}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}');
        return;
      }
      res.end('{"ok":true}');
    });
    let h!: Harness;
    let renewalStarted!: () => void;
    const started = new Promise<void>((resolve) => (renewalStarted = resolve));
    let finishRenewal!: () => void;
    const renewed = new Promise<void>((resolve) => (finishRenewal = resolve));
    h = await harness(upstream, {
      claudeHelper: async () => {
        renewalStarted();
        await renewed;
        writeClaudeCredentials(h.claude.home, "SECRET-CLAUDE-ACCESS-2", Date.now() + 3600_000);
        return { outcome: "completed" };
      },
    });
    const controller = new AbortController();
    const abandoned = fetch(`${h.origin}/claude/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: "{}",
      signal: controller.signal,
    }).catch(() => undefined);
    await started;
    controller.abort();
    await abandoned;
    await waitFor(() => h.active() === 0);
    finishRenewal();
    await waitFor(() => h.coordinators.get("claude-a")!.status().helperRuns === 1);
    const next = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` });
    assert.equal(next.status, 200);
    assert.deepEqual(upstream.requests.map((request) => request.headers.authorization),
      [`Bearer ${CLAUDE_ACCESS}`, "Bearer SECRET-CLAUDE-ACCESS-2"]);
  });

  test("a persistent 401 is relayed truthfully without a replay loop", async () => {
    const logs = captureLogs();
    const upstream = await mockUpstream((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid"}}');
    });
    let h!: Harness;
    let n = 0;
    const statuses: number[] = [];
    h = await harness(upstream, {
      onProviderResponse: (_accountId, status) => { statuses.push(status); },
      claudeHelper: async () => {
        writeClaudeCredentials(h.claude.home, `SECRET-CLAUDE-ACCESS-R${++n}`, Date.now() + 3600_000);
        return { outcome: "completed" };
      },
    });
    const response = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` });
    assert.equal(response.status, 401);
    assert.match(response.text, /authentication_error/);
    assert.equal(upstream.requests.length, 2);
    assert.equal(h.helperRuns(), 1);
    assert.deepEqual(statuses, [401], "an unrecovered 401 reports one provider rejection");
    assert.equal(h.coordinators.get("claude-a")!.status().state, "login_required");
    assert.ok(!logs.join("\n").includes("SECRET-CLAUDE-ACCESS"));
    assert.ok(!logs.join("\n").includes(h.token));
  });

  test("an unavailable account returns 503 without contacting the upstream", async () => {
    captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const h = await harness(upstream);
    writeClaudeCredentials(h.claude.home, CLAUDE_ACCESS, Date.now() - 1000);
    const response = await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` });
    assert.equal(response.status, 503);
    assert.doesNotMatch(response.text, new RegExp(h.claude.home.replace(/[/.]/g, "\\$&")));
    assert.equal(upstream.requests.length, 0);
  });

  test("request logs carry metadata only", async () => {
    const logs = captureLogs();
    const upstream = await mockUpstream((_req, res) => res.end('{"content":"SECRET-RESPONSE-BODY"}'));
    const h = await harness(upstream);
    await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` }, '{"prompt":"SECRET-PROMPT"}');
    await waitFor(() => logs.some((line) => line.includes('"event":"request"')));
    const line = JSON.parse(logs.find((entry) => entry.includes('"event":"request"'))!);
    assert.equal(line.client, "laptop");
    assert.equal(line.account, "claude-a");
    assert.equal(line.upstreamStatus, 200);
    const all = logs.join("\n");
    for (const secret of ["SECRET-PROMPT", "SECRET-RESPONSE-BODY", CLAUDE_ACCESS, h.token]) assert.ok(!all.includes(secret), secret);
  });
});

describe("request body encodings", () => {
  const conversation = JSON.stringify({ model: "claude-x", metadata: { user_id: JSON.stringify({ session_id: "11111111-2222-4333-8444-555555555555" }) },
    messages: [{ role: "user", content: "the same context again ".repeat(400) }] });
  // Records what the router saw: the session it attributed and the bytes it sent upstream.
  const observer = () => {
    const seen: { sessionId?: string | undefined; sent: number[] } = { sent: [] };
    return { seen, observer: { begin: (start: RequestStart) => { seen.sessionId = start.sessionId; return {
      model() {}, attributes() {}, usage() {}, bytesUp() {}, bytesDown() {}, end() {}, bytesSent: (n: number) => seen.sent.push(n) }; } } };
  };

  test("Codex seeds only valid models from bounded request inspection", async () => {
    captureLogs();
    const metrics = new Metrics();
    const upstream = await mockUpstream((_req, res) => res.writeHead(400).end("{}"));
    const h = await harness(upstream, { observer: metrics, limits: { maxBodyBytes: 4096 } });
    const accepted = "m".repeat(200);
    const json = JSON.stringify({ model: accepted });
    const cases = [
      { body: Buffer.from(json), encoding: undefined, model: accepted },
      { body: Buffer.from(JSON.stringify({ model: "m".repeat(201) })), encoding: undefined, model: null },
      { body: Buffer.from(JSON.stringify({ model: "bad\u0000\n\u007f" })), encoding: undefined, model: null },
      { body: Buffer.from(JSON.stringify({ model: "bad\u009b" })), encoding: undefined, model: null },
      { body: gzipSync(json), encoding: "gzip", model: accepted },
      { body: zstdCompressSync(json), encoding: "zstd", model: accepted },
      { body: Buffer.from(json), encoding: "gzip", model: null },
      { body: gzipSync(JSON.stringify({ model: accepted, input: "x".repeat(8192) })), encoding: "gzip", model: null },
    ];
    for (const [i, { body, encoding, model }] of cases.entries()) {
      const response = await fetch(`${h.origin}/codex/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${h.token}`,
          "content-type": "application/json",
          ...(encoding === undefined ? {} : { "content-encoding": encoding }),
        },
        body,
      });
      assert.equal(response.status, 400);
      await response.text();
      await waitFor(() => metrics.recentRequests().length === i + 1 && metrics.recentRequests()[0]?.outcome === "error");
      assert.equal(metrics.recentRequests()[0]!.model, model, `case ${i}`);
      assert.deepEqual(upstream.requests[i]!.raw, body);
      assert.equal(upstream.requests[i]!.headers["content-encoding"], encoding);
    }
  });

  test("Codex forwards compressed bodies when the aggregate budget leaves no room for decoding", async () => {
    captureLogs();
    const metrics = new Metrics();
    const body = zstdCompressSync('{"model":"requested"}');
    const upstream = await mockUpstream((_req, res) => res.writeHead(400).end("{}"));
    const h = await harness(upstream, { observer: metrics, limits: { maxTotalBodyBytes: body.length } });
    const response = await fetch(`${h.origin}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-encoding": "zstd" },
      body,
    });
    assert.equal(response.status, 400);
    await response.text();
    await waitFor(() => metrics.recentRequests()[0]?.outcome === "error");
    assert.equal(metrics.recentRequests()[0]!.model, null);
    assert.deepEqual(upstream.requests[0]!.raw, body);
  });

  test("a client-compressed body is forwarded byte for byte with its encoding, and still read for metadata", async () => {
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const { seen, observer: watch } = observer();
    const h = await harness(upstream, { observer: watch, requestCompression: () => "gzip" });
    const compressed = gzipSync(conversation);
    const response = await fetch(`${h.origin}/claude/v1/messages`, { method: "POST", body: compressed,
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "content-encoding": "gzip" } });
    assert.equal(response.status, 200);
    const sent = upstream.requests[0]!;
    assert.equal(sent.headers["content-encoding"], "gzip");
    assert.deepEqual(sent.raw, compressed, "not recompressed or decoded");
    assert.equal(seen.sessionId, "11111111-2222-4333-8444-555555555555", "metadata from the decoded copy");
    // An unreadable body is still forwarded; the upstream decides.
    const garbage = Buffer.from("not gzip");
    await fetch(`${h.origin}/claude/v1/messages`, { method: "POST", body: garbage,
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "content-encoding": "gzip" } });
    assert.deepEqual(upstream.requests[1]!.raw, garbage);
  });

  test("decoding for metadata is bounded by the body limit", async () => {
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const { seen, observer: watch } = observer();
    const h = await harness(upstream, { observer: watch, limits: { maxBodyBytes: 16_384 } });
    // Small on the wire, far larger once decoded: forwarded, but not expanded past the limit.
    const bomb = gzipSync(Buffer.concat([Buffer.from(conversation), Buffer.alloc(5_000_000, 32)]));
    assert.ok(bomb.length < 16_384);
    const response = await fetch(`${h.origin}/claude/v1/messages`, { method: "POST", body: bomb,
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json", "content-encoding": "gzip" } });
    assert.equal(response.status, 200);
    assert.equal(seen.sessionId, undefined);
  });

  test("with compression on, the router gzips Claude bodies and zstd-compresses Codex bodies; off passes them through", async () => {
    const upstream = await mockUpstream((_req, res) => res.end("{}"));
    const { seen, observer: watch } = observer();
    let mode: "off" | "gzip" | "zstd" = "gzip";
    const h = await harness(upstream, { observer: watch, requestCompression: () => mode });
    await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` }, conversation);
    let sent = upstream.requests.at(-1)!;
    assert.equal(sent.headers["content-encoding"], "gzip");
    assert.equal(gunzipSync(sent.raw).toString(), conversation);
    assert.equal(Number(sent.headers["content-length"]), sent.raw.length);
    assert.equal(seen.sent.at(-1), sent.raw.length, "bytes sent counts the compressed body");
    assert.ok(sent.raw.length < conversation.length / 5);
    mode = "zstd";
    await post(`${h.origin}/codex/responses`, { authorization: `Bearer ${h.token}` }, conversation);
    sent = upstream.requests.at(-1)!;
    assert.equal(sent.headers["content-encoding"], "zstd");
    assert.equal(zstdDecompressSync(sent.raw).toString(), conversation);
    mode = "gzip";
    await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` }, "{}");
    assert.equal(upstream.requests.at(-1)!.headers["content-encoding"], undefined, "small bodies stay plain");
    mode = "off";
    await post(`${h.origin}/claude/v1/messages`, { authorization: `Bearer ${h.token}` }, conversation);
    sent = upstream.requests.at(-1)!;
    assert.equal(sent.headers["content-encoding"], undefined);
    assert.equal(sent.body, conversation);
  });
});


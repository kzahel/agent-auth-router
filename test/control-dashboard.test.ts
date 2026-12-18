import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { ControlRegistry, startControl } from "../src/control.ts";
import { DashboardTelemetryHub, MAX_DASHBOARD_STREAMS, MAX_DASHBOARD_STREAMS_PER_INTEGRATION } from "../src/control-dashboard.ts";
import { generateGatewayToken, hashGatewayToken } from "../src/gateway-auth.ts";
import { HistoryStore } from "../src/history.ts";
import { Metrics } from "../src/metrics.ts";
import { ownerRequest } from "../src/owner.ts";
import { startRouter } from "../src/runtime.ts";
import { StateStore, writePrivateJson } from "../src/state.ts";
import { fakeJwt, FIXTURES, mockUpstream, tempDir, waitFor, writeClaudeCredentials, writeCodexAuth } from "./support.ts";

const skip = process.platform === "win32";
const ctlToken = () => "aar_ctl_" + randomBytes(32).toString("base64url");
const fakeClaude = { claudeCommand: process.execPath, claudeArgs: [join(FIXTURES, "fake-claude-cli.ts"), "ok"] };

function controlReq(
  socketPath: string,
  path: string,
  options: { method?: string; token?: string; body?: object | string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; text: string; value: any }> {
  const rawBody = typeof options.body === "string" ? options.body : options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: options.method ?? (rawBody !== undefined ? "POST" : "GET"),
        headers: {
          host: "localhost",
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(rawBody !== undefined ? { "content-type": "application/json" } : {}),
          ...options.headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => {
          let value;
          try { value = JSON.parse(text); } catch { value = undefined; }
          resolve({ status: res.statusCode!, headers: res.headers, text, value });
        });
      },
    );
    req.on("error", reject);
    req.end(rawBody);
  });
}

interface SseEvent {
  event: string;
  data: any;
}

interface SseClient {
  status: number;
  headers: IncomingHttpHeaders;
  events: SseEvent[];
  comments: string[];
  rawText: () => string;
  ended: () => boolean;
  close: () => void;
  waitForEvent: (predicate: (e: SseEvent) => boolean, timeoutMs?: number) => Promise<SseEvent>;
}

function openSse(
  connectOptions: { socketPath: string } | { host: string; port: number },
  path: string,
  headers: Record<string, string>,
): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const events: SseEvent[] = [];
    const comments: string[] = [];
    let buffer = "";
    let rawText = "";
    let ended = false;
    const req = http.request({ ...connectOptions, path, method: "GET", headers }, (res) => {
      res.setEncoding("utf8");
      const parse = (chunk: string) => {
        rawText += chunk;
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!frame.trim()) continue;
          let eventName = "message";
          const dataLines: string[] = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith(":")) {
              comments.push(line.slice(1).trim());
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length) {
            const raw = dataLines.join("\n");
            let parsed: any = raw;
            try { parsed = JSON.parse(raw); } catch { /* leave as string */ }
            events.push({ event: eventName, data: parsed });
          }
        }
      };
      res.on("data", parse);
      res.on("end", () => { ended = true; });
      res.on("close", () => { ended = true; });
      resolve({
        status: res.statusCode!,
        headers: res.headers,
        events,
        comments,
        rawText: () => rawText,
        ended: () => ended,
        close: () => { req.destroy(); res.destroy(); },
        async waitForEvent(predicate, timeoutMs = 4000) {
          await waitFor(() => events.some(predicate), timeoutMs);
          return events.find(predicate)!;
        },
      });
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNRESET" && ended) return;
      reject(error);
    });
    req.end();
  });
}

async function multiAccountFixture(t: { after(fn: () => unknown): void }) {
  const upstream = await mockUpstream((_req, res, recorded) => {
    res.setHeader("content-type", "application/json");
    if (recorded.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-5-20250929", display_name: "Sonnet" }] }));
      return;
    }
    res.setHeader("anthropic-ratelimit-unified-5h-utilization", "0.25");
    res.setHeader("anthropic-ratelimit-unified-5h-reset", String(Math.floor(Date.now() / 1000) + 3600));
    res.setHeader("anthropic-ratelimit-unified-7d-utilization", "0.40");
    res.setHeader("anthropic-ratelimit-unified-7d-reset", String(Math.floor(Date.now() / 1000) + 86400));
    res.end(JSON.stringify({
      id: "msg_fixture",
      type: "message",
      model: "claude-sonnet-4-5-20250929",
      usage: { input_tokens: 120, output_tokens: 45, cache_creation_input_tokens: 10, cache_read_input_tokens: 30 },
    }));
  });
  const store = new StateStore(tempDir("ad-"));
  store.init();
  for (const id of ["acct-a", "acct-b", "acct-ag"]) {
    const home = join(store.profilesDir, id);
    mkdirSync(home);
    if (id !== "acct-ag") writeClaudeCredentials(home, `synthetic-secret-${id}`, Date.now() + 3600_000);
  }
  store.saveAccounts([
    { id: "acct-a", provider: "claude", home: join(store.profilesDir, "acct-a"), nickname: "Alpha", helper: { kind: "none" } },
    { id: "acct-b", provider: "claude", home: join(store.profilesDir, "acct-b"), nickname: "Beta", helper: { kind: "none" } },
    { id: "acct-ag", provider: "antigravity", home: join(store.profilesDir, "acct-ag"), nickname: "Hidden AG" },
  ]);
  const directToken = generateGatewayToken();
  store.saveClients([
    { id: randomUUID(), name: "direct-cli", tokenSha256: hashGatewayToken(directToken), createdAt: new Date().toISOString(), accounts: { claude: "acct-a" } },
  ]);
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const router = await startRouter(store, fakeClaude);
  t.after(() => router.close(true));
  return { store, router, upstream, directToken, socket: router.controlSocket! };
}

test("early Codex renewal warnings reach account lists and live overview while inference still works", { skip }, async t => {
  const store = new StateStore(tempDir("ad-renew-"));
  store.init();
  const home = join(store.profilesDir, "codex");
  mkdirSync(home);
  const now = Math.floor(Date.now() / 1000), day = 86_400;
  const expiry = now + 2 * day;
  const accessToken = fakeJwt(expiry, "due", expiry - 10 * day);
  writeCodexAuth(home, accessToken);
  store.saveAccounts([{ id: "codex", provider: "codex", home,
    helper: { kind: "codex-app-server", command: process.execPath, args: [join(FIXTURES, "fake-codex-app-server.ts"), "logged-out"] } }]);
  const gateway = generateGatewayToken();
  store.saveClients([{ id: randomUUID(), name: "fixture", tokenSha256: hashGatewayToken(gateway), createdAt: new Date().toISOString(), accounts: { codex: "codex" } }]);
  const upstream = await mockUpstream((_req, res) => res.end("{}"));
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstream.origin } });
  const router = await startRouter(store, {}, { eventLog: false });
  t.after(() => router.close(true));

  const socketPath = router.controlSocket!, token = ctlToken(), id = randomUUID();
  await controlReq(socketPath, "/v1/pair", { body: { id, name: "Codex fixture", tokenHash: hashGatewayToken(token) } });
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [], accountIds: ["codex"] });
  const stream = await openSse({ socketPath }, "/v1/dashboard/stream", { host: "localhost", authorization: `Bearer ${token}` });
  t.after(() => stream.close());
  const initial = await stream.waitForEvent(e => e.event === "snapshot");
  assert.equal(initial.data.overview.accounts[0].renewalWarning, null);

  // A credential read alone must publish the warning, before any inference or quota events.
  const coordinator = router.coordinators.get("codex")!;
  assert.equal((await coordinator.credential()).accessToken, accessToken);
  const event = await stream.waitForEvent(e => e.event === "overview" && !!e.data.accounts[0].renewalWarning);
  const expiresAt = new Date(expiry * 1000).toISOString(), warning = { state: "login_required", expiresAt };
  assert.deepEqual(event.data.accounts[0].renewalWarning, warning);
  assert.equal(event.data.accounts[0].loginExpiresAt, expiresAt);

  const listed = await controlReq(socketPath, "/v1/accounts", { token });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.value.accounts[0].renewalWarning, warning);
  const overview = await ownerRequest(store, "overview");
  assert.deepEqual(overview.accounts[0].renewalWarning, warning);
  const signIn = await ownerRequest(store, "accounts/login-status", { id: "codex" });
  assert.equal(signIn.signIn, "login_required");
  assert.equal(signIn.loginExpiresAt, expiresAt);
  assert.match(signIn.detail, /app-server reports no signed-in account/);
  assert.ok(!listed.text.includes(signIn.detail));
  assert.ok(!stream.rawText().includes(signIn.detail));

  const response = await fetch(`${router.origin}/codex/responses`, {
    method: "POST", headers: { authorization: `Bearer ${gateway}` }, body: "{}",
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(upstream.requests[0]?.headers.authorization, `Bearer ${accessToken}`);

  writeCodexAuth(home, fakeJwt(now + 10 * day, "re-login", now));
  assert.equal((await ownerRequest(store, "accounts/login-status", { id: "codex" })).signIn, "ready");
  const cleared = await stream.waitForEvent(e => e.event === "overview" && stream.events.indexOf(e) > stream.events.indexOf(event)
    && e.data.accounts[0].renewalWarning === null);
  assert.equal(cleared.data.accounts[0].loginExpiresAt, null);
});

test("POST /v1/dashboard enforces grantAll vs scoped boundaries, isSelf tagging, settings, and no secret/path leaks", { skip }, async (t) => {
  const { store, router, directToken, socket } = await multiAccountFixture(t);

  // Capability advertisement
  const info = await controlReq(socket, "/v1/info");
  assert.equal(info.status, 200);
  assert.ok(info.value.capabilities.includes("dashboard-telemetry-v1"));

  // Create pools: poolA (acct-a) and poolB (acct-b)
  const poolA = randomUUID();
  const poolB = randomUUID();
  await ownerRequest(store, "pools/save", { id: poolA, revision: 0, name: "Pool A", provider: "claude", policy: "manual", accountIds: ["acct-a"] });
  await ownerRequest(store, "pools/save", { id: poolB, revision: 0, name: "Pool B", provider: "claude", policy: "manual", accountIds: ["acct-b"] });

  // Pair two integrations: admin (grantAll: true) and scoped (only poolA / acct-a)
  const adminToken = ctlToken(), adminId = randomUUID();
  const scopedToken = ctlToken(), scopedId = randomUUID();
  await controlReq(socket, "/v1/pair", { body: { id: adminId, name: "Admin YA", tokenHash: hashGatewayToken(adminToken) } });
  await controlReq(socket, "/v1/pair", { body: { id: scopedId, name: "Scoped YA", tokenHash: hashGatewayToken(scopedToken) } });
  await ownerRequest(store, "grants/save", { id: adminId, revision: 1, grantAll: true, poolIds: [], accountIds: [] });
  await ownerRequest(store, "grants/save", { id: scopedId, revision: 1, grantAll: false, poolIds: [poolA], accountIds: [] });

  // Prepare + commit bindings for both integrations on shared acct-a, and admin on acct-b
  const adminGwA = generateGatewayToken(), adminBindingA = randomUUID();
  const adminGwB = generateGatewayToken(), adminBindingB = randomUUID();
  const scopedGwA = generateGatewayToken(), scopedBindingA = randomUUID();

  assert.equal((await controlReq(socket, "/v1/pools/prepare", { token: adminToken, body: { id: adminBindingA, poolId: poolA, accountId: "acct-a", provider: "claude", model: "claude-sonnet-4-5-20250929", tokenHash: hashGatewayToken(adminGwA) } })).status, 200);
  assert.equal((await controlReq(socket, "/v1/bindings/commit", { token: adminToken, body: { id: adminBindingA } })).status, 200);

  assert.equal((await controlReq(socket, "/v1/pools/prepare", { token: adminToken, body: { id: adminBindingB, poolId: poolB, accountId: "acct-b", provider: "claude", model: "claude-sonnet-4-5-20250929", tokenHash: hashGatewayToken(adminGwB) } })).status, 200);
  assert.equal((await controlReq(socket, "/v1/bindings/commit", { token: adminToken, body: { id: adminBindingB } })).status, 200);

  assert.equal((await controlReq(socket, "/v1/pools/prepare", { token: scopedToken, body: { id: scopedBindingA, poolId: poolA, accountId: "acct-a", provider: "claude", model: "claude-sonnet-4-5-20250929", tokenHash: hashGatewayToken(scopedGwA) } })).status, 200);
  assert.equal((await controlReq(socket, "/v1/bindings/commit", { token: scopedToken, body: { id: scopedBindingA } })).status, 200);

  // Send inference requests with distinct session IDs (plus a shared session ID collision test!)
  const infer = async (gwToken: string, sessionId: string) => {
    const res = await fetch(`${router.origin}/claude/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${gwToken}`, "content-type": "application/json", "x-claude-code-session-id": sessionId },
      body: JSON.stringify({ model: "claude-sonnet-4-5-20250929", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    await res.text();
  };
  await infer(adminGwA, "sess-admin-a");
  await infer(adminGwB, "sess-admin-b");
  await infer(scopedGwA, "sess-scoped-a");
  await infer(directToken, "sess-direct-a");
  // Also test collision on the same sessionId between scoped and admin on shared acct-a
  await infer(adminGwA, "sess-shared-id");
  await infer(scopedGwA, "sess-shared-id");

  // Validate auth/origin/host/range rejection
  assert.equal((await controlReq(socket, "/v1/dashboard", { body: {} })).status, 401);
  assert.equal((await controlReq(socket, "/v1/dashboard", { token: adminToken, body: {}, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await controlReq(socket, "/v1/dashboard", { token: adminToken, body: {}, headers: { host: "evil.example" } })).status, 403);
  assert.equal((await controlReq(socket, "/v1/dashboard", { token: adminToken, body: { range: "5y" } })).status, 400);

  // Optional empty body works and defaults to 24h
  const emptyBodyRes = await controlReq(socket, "/v1/dashboard", { method: "POST", token: adminToken, body: "" });
  assert.equal(emptyBodyRes.status, 200);
  assert.equal(emptyBodyRes.value.range, "24h");

  // Toggle settings and verify showFableQuota & limitResetsEnabled reflect store settings
  await ownerRequest(store, "settings/show-fable-quota", { enabled: false });
  await ownerRequest(store, "settings/limit-resets", { enabled: true });

  // 1) grantAll: true dashboard snapshot
  const adminDash = await controlReq(socket, "/v1/dashboard", { token: adminToken, body: { range: "1h" } });
  assert.equal(adminDash.status, 200);
  const a = adminDash.value;
  assert.equal(a.integrationId, adminId);
  assert.equal(a.integrationName, "Admin YA");
  assert.equal(a.grantAll, true);
  assert.equal(a.showFableQuota, false);
  assert.equal(a.limitResetsEnabled, true);
  assert.equal(a.range, "1h");

  // Overview excludes disabled antigravity and has no filesystem paths or secrets
  assert.deepEqual(a.overview.accounts.map((x: any) => x.id).sort(), ["acct-a", "acct-b"]);
  assert.ok("loginExpiresAt" in a.overview.accounts[0]);
  assert.deepEqual(a.overview.disabledProviders, ["antigravity"]);
  assert.doesNotMatch(adminDash.text, /synthetic-secret|tokenHash|"home"|"credentialStore"|socketPath|profiles/);

  // Live scopes include all, granted pools, visible accounts, plus quotas for visible accounts only
  assert.ok(a.live.scopes.all);
  assert.ok(a.live.scopes[`pool:${poolA}`]);
  assert.ok(a.live.scopes[`pool:${poolB}`]);
  assert.ok(a.live.scopes["account:acct-a"]);
  assert.ok(a.live.scopes["account:acct-b"]);
  assert.equal(a.live.scopes["account:acct-ag"], undefined);
  assert.ok(a.live.quota["acct-a"]?.length);
  assert.ok(a.live.quota["acct-b"]?.length);
  assert.equal(typeof a.live.quotaAt["acct-a"], "number");
  assert.ok(Array.isArray(a.live.quotaChecking));

  // Requests include all router traffic on visible accounts, accurately tagged isSelf
  assert.equal(a.requests.length, 6);
  const adminSelfReqs = a.requests.filter((r: any) => r.isSelf);
  const adminOtherReqs = a.requests.filter((r: any) => !r.isSelf);
  assert.equal(adminSelfReqs.length, 3); // adminGwA x2 + adminGwB x1
  assert.equal(adminOtherReqs.length, 3); // scopedGwA x2 + directToken x1

  // Sessions include all visible sessions, tagged with isSelf
  const adminSessMap = new Map<string, any>(a.sessions.map((s: any) => [s.sessionId, s]));
  assert.equal(adminSessMap.get("sess-admin-a")?.isSelf, true);
  assert.equal(adminSessMap.get("sess-admin-b")?.isSelf, true);
  assert.equal(adminSessMap.get("sess-scoped-a")?.isSelf, false);
  assert.equal(adminSessMap.get("sess-direct-a")?.isSelf, false);
  assert.equal(adminSessMap.get("sess-shared-id")?.isSelf, true);
  assert.equal(adminSessMap.get("sess-shared-id")?.requests, 2);

  // Activity & cost present for grantAll: true
  assert.ok(a.activity);
  assert.equal(a.activity.range, "1h");
  assert.deepEqual(a.activity.metrics, ["cacheWrite", "input", "output"]);
  assert.ok("acct-a" in a.activity.accounts);
  assert.ok("acct-b" in a.activity.accounts);
  assert.equal("acct-ag" in a.activity.accounts, false);
  assert.ok(a.cost);
  assert.equal(typeof a.cost.total, "number");
  assert.ok(a.cost.total > 0);
  assert.equal(typeof a.cost.estimated, "number");
  assert.equal(typeof a.cost.unpriced, "number");

  // 2) grantAll: false strictly enforces isolation boundaries
  const scopedDash = await controlReq(socket, "/v1/dashboard", { token: scopedToken, body: { range: "1h" } });
  assert.equal(scopedDash.status, 200);
  const s = scopedDash.value;
  assert.equal(s.integrationId, scopedId);
  assert.equal(s.integrationName, "Scoped YA");
  assert.equal(s.grantAll, false);
  assert.equal(s.range, "1h");

  // Only granted account/pool visible in overview and live quota
  assert.deepEqual(s.overview.accounts.map((x: any) => x.id), ["acct-a"]);
  assert.deepEqual(s.overview.pools.map((p: any) => p.id), [poolA]);
  assert.deepEqual(s.live.scopes, {}, "grantAll:false must never expose traffic rates on shared accounts");
  assert.deepEqual(Object.keys(s.live.quota), ["acct-a"]);
  assert.deepEqual(Object.keys(s.live.quotaAt), ["acct-a"]);
  assert.equal(s.live.quota["acct-b"], undefined);

  // Requests strictly filtered to isSelf === true (no admin or direct-cli traffic on shared acct-a!)
  assert.equal(s.requests.length, 2);
  assert.ok(s.requests.every((r: any) => r.isSelf === true && r.bindingId === scopedBindingA));

  // Sessions strictly filtered to isSelf === true and shared-id only counts self's 1 request
  assert.deepEqual(s.sessions.map((x: any) => x.sessionId).sort(), ["sess-scoped-a", "sess-shared-id"]);
  assert.ok(s.sessions.every((x: any) => x.isSelf === true));
  assert.equal(s.sessions.find((x: any) => x.sessionId === "sess-shared-id")?.requests, 1);

  // Activity and cost must be null for grantAll: false
  assert.equal(s.activity, null);
  assert.equal(s.cost, null);
  assert.doesNotMatch(scopedDash.text, /acct-b|Pool B|sess-admin|sess-direct|synthetic-secret|"home"|"credentialStore"/);
});

test("GET /v1/dashboard/stream emits snapshot, live, filtered requests, coalesced overview, handles revocation & grantAll flip, and does not block stop", { skip }, async (t) => {
  const { store, router, socket } = await multiAccountFixture(t);

  const poolA = randomUUID();
  await ownerRequest(store, "pools/save", { id: poolA, revision: 0, name: "Pool A", provider: "claude", policy: "manual", accountIds: ["acct-a"] });

  const adminToken = ctlToken(), adminId = randomUUID();
  const scopedToken = ctlToken(), scopedId = randomUUID();
  await controlReq(socket, "/v1/pair", { body: { id: adminId, name: "Admin Stream", tokenHash: hashGatewayToken(adminToken) } });
  await controlReq(socket, "/v1/pair", { body: { id: scopedId, name: "Scoped Stream", tokenHash: hashGatewayToken(scopedToken) } });
  await ownerRequest(store, "grants/save", { id: adminId, revision: 1, grantAll: true, poolIds: [], accountIds: [] });
  await ownerRequest(store, "grants/save", { id: scopedId, revision: 1, grantAll: false, poolIds: [poolA], accountIds: [] });

  // Pre-SSE validation returns standard JSON errors before sending SSE headers
  const badAuth = await openSse({ socketPath: socket }, "/v1/dashboard/stream", { host: "localhost" });
  assert.equal(badAuth.status, 401);
  assert.match(String(badAuth.headers["content-type"]), /application\/json/);
  badAuth.close();

  const badOrigin = await openSse({ socketPath: socket }, "/v1/dashboard/stream", { host: "localhost", origin: "https://evil.example", authorization: `Bearer ${adminToken}` });
  assert.equal(badOrigin.status, 403);
  assert.match(String(badOrigin.headers["content-type"]), /application\/json/);
  badOrigin.close();

  const badHost = await openSse({ socketPath: socket }, "/v1/dashboard/stream", { host: "evil.example", authorization: `Bearer ${adminToken}` });
  assert.equal(badHost.status, 403);
  badHost.close();

  const badRange = await openSse({ socketPath: socket }, "/v1/dashboard/stream?range=nope", { host: "localhost", authorization: `Bearer ${adminToken}` });
  assert.equal(badRange.status, 400);
  assert.match(String(badRange.headers["content-type"]), /application\/json/);
  badRange.close();

  // Open SSE streams for both admin (grantAll: true) and scoped (grantAll: false)
  const adminSse = await openSse({ socketPath: socket }, "/v1/dashboard/stream?range=10m", { host: "localhost", authorization: `Bearer ${adminToken}` });
  t.after(() => adminSse.close());
  assert.equal(adminSse.status, 200);
  assert.equal(adminSse.headers["content-type"], "text/event-stream");
  assert.equal(adminSse.headers["cache-control"], "no-store");
  assert.equal(adminSse.headers["x-accel-buffering"], "no");

  const scopedSse = await openSse({ socketPath: socket }, "/v1/dashboard/stream?range=10m", { host: "localhost", authorization: `Bearer ${scopedToken}` });
  t.after(() => scopedSse.close());
  assert.equal(scopedSse.status, 200);

  // Initial snapshot arrives immediately
  const adminSnap = await adminSse.waitForEvent((e) => e.event === "snapshot");
  assert.equal(adminSnap.data.grantAll, true);
  assert.equal(adminSnap.data.range, "10m");
  const scopedSnap = await scopedSse.waitForEvent((e) => e.event === "snapshot");
  assert.equal(scopedSnap.data.grantAll, false);
  assert.deepEqual(scopedSnap.data.live.scopes, {});

  // 1-second live tick arrives with properly scoped payloads
  const adminLive = await adminSse.waitForEvent((e) => e.event === "live", 3000);
  assert.ok(adminLive.data.scopes.all);
  const scopedLive = await scopedSse.waitForEvent((e) => e.event === "live", 3000);
  assert.deepEqual(scopedLive.data.scopes, {});

  // Live request event: admin makes a request on shared acct-a
  const adminGw = generateGatewayToken(), adminBinding = randomUUID();
  assert.equal((await controlReq(socket, "/v1/pools/prepare", { token: adminToken, body: { id: adminBinding, poolId: poolA, accountId: "acct-a", provider: "claude", model: "claude-sonnet-4-5-20250929", tokenHash: hashGatewayToken(adminGw) } })).status, 200);
  assert.equal((await controlReq(socket, "/v1/bindings/commit", { token: adminToken, body: { id: adminBinding } })).status, 200);

  const reqRes = await fetch(`${router.origin}/claude/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminGw}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4-5-20250929", messages: [{ role: "user", content: "live" }] }),
  });
  assert.equal(reqRes.status, 200);
  await reqRes.text();

  const adminReqEvent = await adminSse.waitForEvent((e) => e.event === "request" && e.data.outcome === "ok");
  assert.equal(adminReqEvent.data.isSelf, true);
  assert.equal(adminReqEvent.data.bindingId, adminBinding);

  // Scoped stream must NOT receive admin's request on shared acct-a
  assert.equal(scopedSse.events.some((e) => e.event === "request" && e.data.bindingId === adminBinding), false);

  // Overview change event (e.g. account nickname changed by owner)
  await ownerRequest(store, "accounts/set-nickname", { id: "acct-a", revision: 0, nickname: "Alpha Renamed" });
  const scopedOverview = await scopedSse.waitForEvent((e) => e.event === "overview" && e.data.accounts.some((a: any) => a.displayName === "Alpha Renamed"));
  assert.equal(scopedOverview.data.accounts[0].displayName, "Alpha Renamed");

  // Flipping grantAll mid-stream immediately sends event: revoked and closes the stream
  await ownerRequest(store, "grants/save", { id: scopedId, revision: 2, grantAll: true, poolIds: [poolA], accountIds: [] });
  const grantChangedEvent = await scopedSse.waitForEvent((e) => e.event === "revoked");
  assert.deepEqual(grantChangedEvent.data, {});
  await waitFor(() => scopedSse.ended());

  // Reopen scoped stream (now grantAll: true) and verify revoking the integration immediately sends event: revoked and closes
  const scopedSse2 = await openSse({ socketPath: socket }, "/v1/dashboard/stream", { host: "localhost", authorization: `Bearer ${scopedToken}` });
  t.after(() => scopedSse2.close());
  await scopedSse2.waitForEvent((e) => e.event === "snapshot");
  await ownerRequest(store, "integrations/revoke", { id: scopedId });
  const revokedEvent = await scopedSse2.waitForEvent((e) => e.event === "revoked");
  assert.deepEqual(revokedEvent.data, {});
  await waitFor(() => scopedSse2.ended());

  // Open SSE stream MUST NOT count as busy for `stop`, and closes cleanly when the router stops
  const ownerOverview = await ownerRequest(store, "overview", {});
  const stopResult = await ownerRequest(store, "stop", { routerId: ownerOverview.routerId });
  assert.deepEqual(stopResult, { stopping: true });
  await waitFor(() => adminSse.ended());
});

test("DashboardTelemetryHub enforces per-integration and total stream caps, emits keepalives, caches scopes, and tears down cleanly", { skip }, async (t) => {
  const store = new StateStore(tempDir("adh-"));
  store.init();
  const home = join(store.profilesDir, "a1");
  mkdirSync(home);
  writeClaudeCredentials(home, "synthetic-secret", Date.now() + 3600_000);
  store.saveAccounts([{ id: "a1", provider: "claude", home, helper: { kind: "none" } }]);

  const history = new HistoryStore(join(store.dir, "history.db"));
  const metrics = new Metrics({ history });
  t.after(() => { metrics.close(); history.close(); });

  const control = await startControl(store, "http://127.0.0.1:1", new Map(), {}, undefined, metrics);
  t.after(() => control.close());

  assert.equal(control.dashboardTelemetry.idle(), true, "starts completely idle with zero timers or listeners");
  const pairIntegration = (name: string) => {
    const token = ctlToken(), id = randomUUID();
    control.registry.pair({ id, name, tokenHash: hashGatewayToken(token) });
    control.registry.grant({ id, revision: 1, grantAll: true, poolIds: [], accountIds: [] });
    return { id, token };
  };
  const integrations = Array.from({ length: 5 }, (_, idx) => pairIntegration(`Cap Test ${idx + 1}`));
  const first = integrations[0]!;
  const second = integrations[1]!;

  // Per-integration cap: 2 streams for the same integration succeed, 3rd returns 503 JSON,
  // while another integration can still connect.
  const opened: SseClient[] = [];
  t.after(() => { for (const c of opened) c.close(); });
  for (let i = 0; i < MAX_DASHBOARD_STREAMS_PER_INTEGRATION; i++) {
    const client = await openSse({ socketPath: control.socketPath }, "/v1/dashboard/stream", { host: "localhost", authorization: `Bearer ${first.token}` });
    assert.equal(client.status, 200);
    await client.waitForEvent((e) => e.event === "snapshot");
    opened.push(client);
  }
  const perIntegrationOverflow = await openSse({ socketPath: control.socketPath }, "/v1/dashboard/stream", { host: "localhost", authorization: `Bearer ${first.token}` });
  assert.equal(perIntegrationOverflow.status, 503);
  assert.match(String(perIntegrationOverflow.headers["content-type"]), /application\/json/);
  perIntegrationOverflow.close();

  // Fill remaining global slots across distinct integrations up to MAX_DASHBOARD_STREAMS (8)
  for (const integration of integrations.slice(1, 4)) {
    for (let i = 0; i < MAX_DASHBOARD_STREAMS_PER_INTEGRATION; i++) {
      const client = await openSse({ socketPath: control.socketPath }, "/v1/dashboard/stream", { host: "localhost", authorization: `Bearer ${integration.token}` });
      assert.equal(client.status, 200);
      await client.waitForEvent((e) => e.event === "snapshot");
      opened.push(client);
    }
  }
  assert.equal(opened.length, MAX_DASHBOARD_STREAMS);
  assert.equal(control.dashboardTelemetry.activeStreams(), MAX_DASHBOARD_STREAMS);
  assert.equal(control.dashboardTelemetry.idle(), false);

  // Exceeding global cap from a fresh integration returns 503 JSON before SSE headers
  const globalOverflow = await openSse({ socketPath: control.socketPath }, "/v1/dashboard/stream", { host: "localhost", authorization: `Bearer ${integrations[4]!.token}` });
  assert.equal(globalOverflow.status, 503);
  assert.match(String(globalOverflow.headers["content-type"]), /application\/json/);
  globalOverflow.close();

  // Normal control requests still work even when all 8 SSE stream slots are full
  const info = await controlReq(control.socketPath, "/v1/info");
  assert.equal(info.status, 200);

  // Close all streams -> timers and metrics subscribers are cleaned up immediately
  for (const c of opened) c.close();
  await waitFor(() => control.dashboardTelemetry.idle());
  assert.equal(control.dashboardTelemetry.activeStreams(), 0);
  assert.equal(control.dashboardTelemetry.idle(), true);

  // Direct fast-interval keepalive + scope-cache check on DashboardTelemetryHub
  let accountLoads = 0;
  const origLoadAccounts = store.loadAccounts.bind(store);
  store.loadAccounts = () => { accountLoads++; return origLoadAccounts(); };
  t.after(() => { store.loadAccounts = origLoadAccounts; });

  const fastHub = new DashboardTelemetryHub(
    { store, registry: control.registry, evidence: control.evidence, metrics, owner: { quotaChecking: () => [] } },
    { tickIntervalMs: 30, keepaliveIntervalMs: 50 },
  );
  t.after(() => fastHub.close());
  const srv = http.createServer((req, res) => fastHub.handleStream(req, res, { kind: "local" }, false));
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const port = (srv.address() as { port: number }).port;
  const fastClient = await openSse({ host: "127.0.0.1", port }, "/v1/dashboard/stream", { host: "localhost", authorization: `Bearer ${second.token}` });
  t.after(() => fastClient.close());
  await fastClient.waitForEvent((e) => e.event === "live", 2000);
  const loadsAfterFirstTick = accountLoads;

  // Subsequent ticks and live request events reuse the cached scope without disk reads
  const h = metrics.begin({ provider: "claude", route: "/v1/messages", accountId: "a1", client: "synthetic", tapped: true });
  h.end(200);
  await waitFor(() => fastClient.comments.includes("keepalive") && fastClient.events.filter((e) => e.event === "live").length >= 4, 2000);
  assert.equal(accountLoads, loadsAfterFirstTick, "steady-state ticks and requests must not re-read accounts.json");

  fastClient.close();
  await waitFor(() => fastHub.idle());
});

test("DashboardTelemetryHub close() and revokeStream() destroy stalled responses instead of hanging", { skip }, async (t) => {
  const store = new StateStore(tempDir("ads-"));
  store.init();
  const home = join(store.profilesDir, "a1");
  mkdirSync(home);
  writeClaudeCredentials(home, "synthetic-secret", Date.now() + 3600_000);
  store.saveAccounts([{ id: "a1", provider: "claude", home, helper: { kind: "none" } }]);

  const metrics = new Metrics();
  t.after(() => metrics.close());
  const control = await startControl(store, "http://127.0.0.1:1", new Map(), {}, undefined, metrics);
  t.after(() => control.close());

  class StalledResponse extends EventEmitter {
    writableEnded = false;
    writableFinished = false;
    destroyed = false;
    writableLength = 0;
    socket = { writableLength: 0 };
    readonly chunks: string[] = [];
    private readonly bufferedAfterWrite: boolean;
    constructor(bufferedAfterWrite: boolean) {
      super();
      this.bufferedAfterWrite = bufferedAfterWrite;
    }
    setTimeout() { return this; }
    writeHead() { return this; }
    write(chunk: string) {
      this.chunks.push(chunk);
      if (this.bufferedAfterWrite) this.writableLength += Buffer.byteLength(chunk);
      return !this.bufferedAfterWrite;
    }
    end() { this.writableEnded = true; return this; }
    destroy() {
      if (!this.destroyed) {
        this.destroyed = true;
        this.emit("close");
      }
      return this;
    }
  }

  const makeStalledPair = (token: string, opts: { bufferedAfterWrite?: boolean } = {}) => {
    const req = Object.assign(new EventEmitter(), {
      url: "/v1/dashboard/stream",
      headers: { host: "localhost", authorization: `Bearer ${token}` },
      socket: { setTimeout() {}, setNoDelay() {}, writableLength: 0 },
      setTimeout() {},
      resume() {},
    }) as unknown as http.IncomingMessage;
    const stalled = new StalledResponse(opts.bufferedAfterWrite === true);
    return {
      req,
      res: stalled as unknown as http.ServerResponse,
      isDestroyed: () => stalled.destroyed,
      isEnded: () => stalled.writableEnded,
      chunks: stalled.chunks,
    };
  };

  // 1) Revoking a stream with buffered data destroys immediately without waiting
  const hub1 = new DashboardTelemetryHub(
    { store, registry: control.registry, evidence: control.evidence, metrics, owner: { quotaChecking: () => [] } },
    { closeGraceMs: 50 },
  );
  t.after(() => hub1.close());
  const tok1 = ctlToken(), id1 = randomUUID();
  control.registry.pair({ id: id1, name: "Stalled Revoke Buffered", tokenHash: hashGatewayToken(tok1) });
  control.registry.grant({ id: id1, revision: 1, grantAll: true, poolIds: [], accountIds: [] });
  const stalledBuffered = makeStalledPair(tok1, { bufferedAfterWrite: true });
  hub1.handleStream(stalledBuffered.req, stalledBuffered.res, { kind: "local" }, false);
  assert.equal(hub1.activeStreams(), 1);
  control.registry.revokeById(id1);
  hub1.onRegistryChange();
  assert.equal(stalledBuffered.isDestroyed(), true, "buffered stalled response must be destroyed immediately on revoke");
  assert.equal(hub1.idle(), true);

  // 2) Revoking a stream with 0 buffered bytes that never finishes/closes destroys after closeGraceMs
  const tok2 = ctlToken(), id2 = randomUUID();
  control.registry.pair({ id: id2, name: "Stalled Revoke Grace", tokenHash: hashGatewayToken(tok2) });
  control.registry.grant({ id: id2, revision: 1, grantAll: true, poolIds: [], accountIds: [] });
  const stalledGraceRevoke = makeStalledPair(tok2, { bufferedAfterWrite: false });
  hub1.handleStream(stalledGraceRevoke.req, stalledGraceRevoke.res, { kind: "local" }, false);
  control.registry.revokeById(id2);
  hub1.onRegistryChange();
  assert.equal(stalledGraceRevoke.isEnded(), true);
  assert.ok(stalledGraceRevoke.chunks.some((c) => c.includes("event: revoked")));
  assert.equal(stalledGraceRevoke.isDestroyed(), false, "gives brief grace period before force-destroying");
  await waitFor(() => stalledGraceRevoke.isDestroyed(), 1000);

  // 3) close() destroys both buffered (immediately) and silent-stalled (after grace) responses
  const hub2 = new DashboardTelemetryHub(
    { store, registry: control.registry, evidence: control.evidence, metrics, owner: { quotaChecking: () => [] } },
    { closeGraceMs: 50 },
  );
  const tok3 = ctlToken(), id3 = randomUUID();
  control.registry.pair({ id: id3, name: "Stalled Close", tokenHash: hashGatewayToken(tok3) });
  control.registry.grant({ id: id3, revision: 1, grantAll: true, poolIds: [], accountIds: [] });
  const stalledCloseBuffered = makeStalledPair(tok3, { bufferedAfterWrite: true });
  const stalledCloseGrace = makeStalledPair(tok3, { bufferedAfterWrite: false });
  hub2.handleStream(stalledCloseBuffered.req, stalledCloseBuffered.res, { kind: "local" }, false);
  hub2.handleStream(stalledCloseGrace.req, stalledCloseGrace.res, { kind: "local" }, false);
  assert.equal(hub2.activeStreams(), 2);
  hub2.close();
  assert.equal(stalledCloseBuffered.isDestroyed(), true, "buffered stalled stream destroyed immediately on close()");
  assert.equal(stalledCloseGrace.isEnded(), true);
  await waitFor(() => stalledCloseGrace.isDestroyed(), 1000);
  assert.equal(hub2.idle(), true);
});

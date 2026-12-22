import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { ownerRequest } from "../src/owner.ts";
import { ControlRegistry, startControl } from "../src/control.ts";
import { PoolEvidence } from "../src/pools.ts";
import { authorize, generateGatewayToken, hashGatewayToken } from "../src/gateway-auth.ts";
import { buildCoordinators, startRouter } from "../src/runtime.ts";
import { StateStore, writePrivateJson } from "../src/state.ts";
import type { AccountConfig } from "../src/types.ts";
import { fakeJwt, FIXTURES, mockUpstream, tempDir, writeClaudeCredentials, writeClearedClaudeCredentials, writeCodexAuth } from "./support.ts";

const fakeClaude = { claudeCommand: process.execPath, claudeArgs: [join(FIXTURES, "fake-claude-cli.ts"), "ok"] };
const ctlToken = () => "aar_ctl_" + randomBytes(32).toString("base64url");
function request(socketPath: string, path: string, token?: string, body?: object): Promise<{ status: number; value: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: body ? "POST" : "GET", headers: { host: "localhost", ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode!, value: JSON.parse(text) }));
    });
    req.on("error", reject); req.end(body ? JSON.stringify(body) : undefined);
  });
}

// /tmp keeps Unix socket names inside Darwin's sockaddr_un bound.
function storeFixture() {
  const store = new StateStore(tempDir("ac-")); store.init();
  const home = join(store.dir, "profiles", "fixture"); mkdirSync(home);
  writeClaudeCredentials(home, "synthetic-provider-secret", Date.now() + 3600_000);
  store.saveAccounts([{ id: "fixture", provider: "claude", home }]);
  return store;
}

test("manual bindings: lost responses, isolation, persistence and terminal revocation", { skip: process.platform === "win32" }, () => {
  const store = storeFixture();
  let registry = new ControlRegistry(store);
  const token = ctlToken(), id = randomUUID(), pair = { id, name: "test", tokenHash: hashGatewayToken(token) };
  assert.deepEqual(registry.pair(pair), registry.pair(pair));
  registry.grant({ id, revision: 1, poolIds: [], accountIds: ["fixture"] });
  const integration = registry.authenticate(`Bearer ${token}`);
  const other = ctlToken(); registry.pair({ id: randomUUID(), name: "other", tokenHash: hashGatewayToken(other) });
  const gateway = generateGatewayToken();
  const allocation = { id: randomUUID(), accountId: "fixture", provider: "claude", model: "synthetic-model", tokenHash: hashGatewayToken(gateway) };
  assert.deepEqual(registry.prepare(integration, allocation), registry.prepare(integration, allocation));
  assert.equal(registry.clients().length, 0, "prepared credentials cannot infer");
  assert.throws(() => registry.prepare(integration, { ...allocation, model: "other" }), /conflicts/);
  assert.throws(() => registry.transition(registry.authenticate(`Bearer ${other}`), allocation.id, "inspect"), /not found/);
  const committed = registry.transition(integration, allocation.id, "commit");
  registry = new ControlRegistry(store);
  // A binding committed before a restart or an upgrade describes its transport on its next lookup.
  assert.deepEqual(registry.transition(registry.authenticate(`Bearer ${token}`), allocation.id, "inspect"), { ...committed, state: "committed" });
  assert.equal((committed as any).transport.basePath, "/claude");
  assert.equal(registry.clients()[0]?.tokenSha256, hashGatewayToken(gateway));
  assert.equal(registry.clients()[0]?.accounts.claude, "fixture");
  assert.throws(() => registry.authenticate(`Bearer ${gateway}`), /required/);
  const disk = readFileSync(join(store.dir, "control.json"), "utf8");
  for (const secret of [token, gateway, "synthetic-provider-secret"]) assert.equal(disk.includes(secret), false);
  const current = registry.authenticate(`Bearer ${token}`);
  registry.revoke(current);
  registry = new ControlRegistry(store);
  assert.equal(registry.clients().length, 0);
  assert.throws(() => registry.authenticate(`Bearer ${token}`), /revoked/);
  assert.throws(() => registry.pair(pair), /already used/);
});

test("private control socket routes catalogs before allocation and revokes inference", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  const upstream = await mockUpstream((_req, res, recorded) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(recorded.url === "/v1/models" ? { data: [{ id: "synthetic-model", display_name: "Synthetic" }] } : { ok: true }));
  });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const router = await startRouter(store); after(() => router.close());
  const socket = router.controlSocket!;
  const token = ctlToken();
  assert.equal((await request(socket, "/v1/accounts")).status, 401);
  const info = await request(socket, "/v1/info"); assert.equal(info.value.protocol, 1);
  assert.equal((await fetch(router.origin + "/v1/info")).status, 404);
  const pair = { id: randomUUID(), name: "YA fixture", tokenHash: hashGatewayToken(token) };
  assert.equal((await request(socket, "/v1/pair", undefined, pair)).status, 200);
  assert.equal((await request(socket, "/v1/catalog", token, { accountId: "ungranted" })).status, 403);
  await ownerRequest(store, "grants/save", { id: pair.id, revision: 1, poolIds: [], accountIds: ["fixture"] });
  const catalog = await request(socket, "/v1/catalog", token, { accountId: "fixture" });
  assert.deepEqual(catalog.value.models, [{ id: "synthetic-model", name: "Synthetic" }]);
  assert.equal(upstream.requests[0]?.headers.authorization, "Bearer synthetic-provider-secret");
  const gateway = generateGatewayToken();
  const allocation = { id: randomUUID(), accountId: "fixture", provider: "claude", model: "synthetic-model", tokenHash: hashGatewayToken(gateway) };
  assert.equal((await request(socket, "/v1/bindings/prepare", token, { ...allocation, model: "absent" })).status, 409);
  // From here the client reaches inference only through what the binding describes.
  assert.ok(info.value.capabilities.includes("binding-transport-v1"));
  assert.ok(info.value.capabilities.includes("codex-websocket-v1"));
  const prepared = await request(socket, "/v1/bindings/prepare", token, allocation);
  assert.equal(prepared.status, 200);
  const transport = prepared.value.transport;
  assert.deepEqual(transport, { kind: "http-gateway-v1", basePath: "/claude", authMethods: ["bearer", "aar-gateway-header"], modelCatalogPath: "/claude/v1/models" });
  assert.equal(JSON.stringify(prepared.value).includes(gateway), false);
  const base = info.value.inferenceOrigin + transport.basePath;
  const infer = (credential: string) => fetch(base + "/v1/messages", { method: "POST", headers: { authorization: `Bearer ${credential}` }, body: "{}" });
  assert.equal((await infer(gateway)).status, 401);
  assert.equal((await infer(token)).status, 401);
  const committed = await request(socket, "/v1/bindings/commit", token, { id: allocation.id });
  assert.equal(committed.value.state, "committed");
  // A client that lost the commit reply recovers the same description either way.
  for (const again of ["commit", "inspect"]) assert.deepEqual((await request(socket, `/v1/bindings/${again}`, token, { id: allocation.id })).value, committed.value);
  assert.deepEqual(committed.value.transport, transport);
  assert.equal((await infer(gateway)).status, 200);
  const viaHeader = await fetch(base + "/v1/messages", { method: "POST", headers: { authorization: "Bearer this-computers-own-login", "x-aar-gateway-token": gateway }, body: "{}" });
  assert.equal(viaHeader.status, 200);
  assert.equal(upstream.requests.at(-1)?.headers.authorization, "Bearer synthetic-provider-secret");
  assert.equal((await fetch(info.value.inferenceOrigin + transport.modelCatalogPath, { headers: { authorization: `Bearer ${gateway}` } })).status, 200);
  assert.equal(upstream.requests.at(-1)?.url, "/v1/models");
  const abandoned = { ...allocation, id: randomUUID(), tokenHash: hashGatewayToken(generateGatewayToken()) };
  assert.deepEqual((await request(socket, "/v1/bindings/prepare", token, abandoned)).value.transport, transport);
  for (const after of ["cancel", "inspect"]) {
    const cancelled = await request(socket, `/v1/bindings/${after}`, token, { id: abandoned.id });
    assert.deepEqual([cancelled.status, cancelled.value.state, cancelled.value.transport], [200, "cancelled", undefined]);
  }
  assert.equal((await request(socket, "/v1/disconnect", token, {})).status, 200);
  assert.equal((await infer(gateway)).status, 401);
  await router.close(); assert.equal(existsSync(socket), false);
});

test("the Codex control catalog requests models for a current client", { skip: process.platform === "win32" }, async () => {
  const store = new StateStore(tempDir("ac-")); store.init();
  const home = join(store.dir, "profiles", "fixture"); mkdirSync(home);
  writeCodexAuth(home, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "catalog"));
  store.saveAccounts([{ id: "fixture", provider: "codex", home }]);
  const upstream = await mockUpstream((_req, res, recorded) => {
    const models = recorded.url === "/backend-api/codex/models?client_version=0.177.1"
      ? [{ slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", supported_reasoning_levels: [{ effort: "medium", description: "Balanced" }, { effort: "persistent", description: "Long-running" }] }]
      : [{ slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol" }];
    res.end(JSON.stringify({ models }));
  });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstream.origin } });
  const router = await startRouter(store); after(() => router.close());
  const socket = router.controlSocket!, token = ctlToken(), id = randomUUID();
  await request(socket, "/v1/pair", undefined, { id, name: "YA fixture", tokenHash: hashGatewayToken(token) });
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [], accountIds: ["fixture"] });
  const catalog = await request(socket, "/v1/catalog", token, { accountId: "fixture" });
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.value.models, [{
    id: "gpt-6.3-astra",
    name: "GPT-6.3-Astra",
    supportsEffort: true,
    capabilitySource: "provider",
    supportedReasoningEfforts: [
      { reasoningEffort: "medium", description: "Balanced" },
      { reasoningEffort: "persistent", description: "Long-running" },
    ],
  }]);
  // Codex is told where its model catalog is, and that path serves this binding.
  const gateway = generateGatewayToken(), binding = randomUUID();
  await request(socket, "/v1/bindings/prepare", token, { id: binding, accountId: "fixture", provider: "codex", model: "gpt-6.3-astra", tokenHash: hashGatewayToken(gateway) });
  const { transport } = (await request(socket, "/v1/bindings/commit", token, { id: binding })).value;
  assert.deepEqual(transport, { kind: "http-gateway-v1", basePath: "/codex", authMethods: ["bearer"], modelCatalogPath: "/codex/models", supportsWebsockets: true });
  const listed = await fetch(router.origin + transport.modelCatalogPath + "?client_version=0.177.1", { headers: { authorization: `Bearer ${gateway}` } });
  assert.equal(listed.status, 200);
  assert.equal(upstream.requests.at(-1)?.url, "/backend-api/codex/models?client_version=0.177.1");
});

test("a lapsed login is a specific refusal naming the account and its deadline", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  const upstream = await mockUpstream((_req, res) => { res.end("{}"); });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const loginExpiresAt = Date.now() - 3_600_000;
  writeClearedClaudeCredentials(join(store.dir, "profiles", "fixture"), loginExpiresAt);
  const router = await startRouter(store); after(() => router.close());
  const socket = router.controlSocket!, token = ctlToken();
  const pair = { id: randomUUID(), name: "YA fixture", tokenHash: hashGatewayToken(token) };
  await request(socket, "/v1/pair", undefined, pair);
  await ownerRequest(store, "grants/save", { id: pair.id, revision: 1, poolIds: [], accountIds: ["fixture"] });
  const catalog = await request(socket, "/v1/catalog", token, { accountId: "fixture" });
  assert.equal(catalog.status, 409);
  assert.equal(catalog.value.code, "login_required");
  assert.equal(catalog.value.accountId, "fixture");
  assert.equal(catalog.value.loginExpiresAt, new Date(loginExpiresAt).toISOString());
  // Yep Anywhere quotes only 4xx reasons of this shape.
  assert.match(catalog.value.error, /^[A-Za-z][A-Za-z ,;:'()-]{0,159}$/);
  assert.equal(upstream.requests.length, 0);
  const accounts = await request(socket, "/v1/accounts", token);
  assert.equal(accounts.value.accounts[0].loginExpiresAt, new Date(loginExpiresAt).toISOString());
});

test("control refuses insecure directories and occupied endpoints", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  chmodSync(store.dir, 0o755);
  await assert.rejects(startControl(store, "http://127.0.0.1:1", new Map()), /private/);
  chmodSync(store.dir, 0o700);
  const first = await startControl(store, "http://127.0.0.1:1", new Map()); after(() => first.close());
  await assert.rejects(startControl(store, "http://127.0.0.1:1", new Map()), /exists/);
});

test("control credentials cannot become inference credentials even if their hash is registered", () => {
  const token = ctlToken();
  assert.equal(authorize([{id: "test", name: "test", tokenSha256: hashGatewayToken(token), accounts: {claude: "fixture"}, createdAt: new Date().toISOString()}], {authorization: `Bearer ${token}`}, "claude").ok, false);
});

test("failed launches can be cancelled after their account is disabled", {skip: process.platform === "win32"}, () => {
  const store = storeFixture(), registry = new ControlRegistry(store), token = ctlToken();
  registry.pair({id: randomUUID(), name:"YA", tokenHash:hashGatewayToken(token)});
  registry.grant({ id: registry.authenticate(`Bearer ${token}`).id, revision: 1, poolIds: [], accountIds: ["fixture"] });
  const integration = registry.authenticate(`Bearer ${token}`), id = randomUUID();
  registry.prepare(integration, {id, accountId:"fixture", provider:"claude", model:"synthetic", tokenHash:hashGatewayToken(generateGatewayToken())});
  registry.transition(integration, id, "commit");
  store.saveAccounts(store.loadAccounts().map(account => ({...account, enabled:false})));
  registry.transition(integration, id, "cancel");
  assert.equal(registry.binding(integration,id).state, "cancelled");
  assert.equal(registry.clients().length,0);
});

test("pool HTTP overview is cached metadata and applies the reported Fable quota to allocation", { skip: process.platform === "win32" }, async t => {
  const store = storeFixture();
  const upstream = await mockUpstream((_req, res, recorded) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(recorded.url === "/v1/models" ? { data: [{ id: "claude-sonnet-fixture" }, { id: "claude-fable-5-2" }] } : { ok: true }));
  });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const router = await startRouter(store, { ...fakeClaude, claudeArgs: [fakeClaude.claudeArgs[0]!, "fable"] }); t.after(() => router.close());
  const token = ctlToken(), socket = router.controlSocket!;
  const integrationId = randomUUID();
  await request(socket, "/v1/pair", undefined, { id: integrationId, name: "YA", tokenHash: hashGatewayToken(token) });
  const pool = { id: randomUUID(), name: "Personal", provider: "claude", policy: "round-robin", accountIds: ["fixture"], revision: 0 };
  for (const path of ["/v1/overview", "/v1/overview/refresh", "/v1/pools/save", "/v1/pools/remove", "/v1/pools/prepare"]) assert.equal((await request(socket, path, undefined, {})).status, 401);
  assert.equal((await request(socket, "/v1/pools/save", token, pool)).status, 403);
  await ownerRequest(store, "pools/save", pool);
  await ownerRequest(store, "grants/save", { id: integrationId, revision: 1, poolIds: [pool.id] });
  const read = (model = "claude-sonnet-fixture") => request(socket, "/v1/overview", token, { poolId: pool.id, model });
  assert.equal((await read()).value.selection.decisions[0].reason, "catalog-unknown"); assert.equal(upstream.requests.length, 0);
  await request(socket, "/v1/overview/refresh", token, { accountId: "fixture" });
  const overview = await read(); assert.equal(overview.value.selection.decisions[0].reason, "eligible");
  assert.deepEqual(overview.value.accounts[0].windows.map((w: { bucket: string; scope: string; usedPercent: number }) =>
    [w.bucket, w.scope, w.usedPercent]), [
    ["five_hour", "all", 20], ["seven_day", "all", 45], ["seven_day_fable", "fable", 100],
  ]);
  const displaySetting = "settings/show-fable-quota";
  assert.equal((await ownerRequest(store, "overview")).showFableQuota, true);
  await assert.rejects(ownerRequest(store, displaySetting, { enabled: "no" }), /true or false/);
  await ownerRequest(store, displaySetting, { enabled: false });
  assert.equal((await ownerRequest(store, "overview")).showFableQuota, false);
  assert.equal(new StateStore(store.dir).loadSettings().showFableQuota, false);
  assert.equal((await read("claude-fable-5-2")).value.selection.decisions[0].reason, "exhausted");
  assert.equal((await read()).value.selection.decisions[0].reason, "eligible");
  assert.doesNotMatch(JSON.stringify(overview.value), /synthetic-provider-secret|tokenHash|home|socketPath/);
  const reads = upstream.requests.length; await read(); assert.equal(upstream.requests.length, reads);
  const allocation = { id: randomUUID(), poolId: pool.id, provider: "claude", model: "claude-sonnet-fixture", tokenHash: hashGatewayToken(generateGatewayToken()) };
  const exhausted = await request(socket, "/v1/pools/prepare", token, { ...allocation, id: randomUUID(), model: "claude-fable-5-2" });
  assert.equal(exhausted.status, 409);
  assert.equal((await request(socket, "/v1/pools/prepare", token, allocation)).value.accountId, "fixture");
  assert.equal((await request(socket, "/v1/bindings/commit", token, { id: allocation.id })).status, 200);
  await ownerRequest(store, "pools/remove", { id: pool.id, revision: 1 });
  assert.equal((await request(socket, "/v1/bindings/inspect", token, { id: allocation.id })).status, 409);
  assert.equal((await request(socket, "/v1/bindings/cancel", token, { id: allocation.id })).status, 200);
});

test("HTTP automatic admission refreshes cold evidence once and needs no client policy list", { skip: process.platform === "win32" }, async t => {
  const store = storeFixture();
  const upstream = await mockUpstream((_req, res, recorded) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(recorded.url === "/v1/models" ? { data: [{ id: "synthetic-model" }] } : { ok: true }));
  });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const router = await startRouter(store, fakeClaude); t.after(() => router.close());
  const socket = router.controlSocket!, token = ctlToken(), id = randomUUID(), poolId = randomUUID();
  await request(socket, "/v1/pair", undefined, { id, name: "Fixture", tokenHash: hashGatewayToken(token) });
  await ownerRequest(store, "pools/save", { id: poolId, name: "Work", revision: 0, provider: "claude", policy: "most-remaining", accountIds: ["fixture"] });
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [poolId] });
  const body = { id: randomUUID(), poolId, model: "synthetic-model", provider: "claude", tokenHash: hashGatewayToken(generateGatewayToken()) };
  const overview = await request(socket, "/v1/overview", token, {});
  assert.ok(overview.value.supportedPolicies.includes("most-remaining"));
  assert.deepEqual(overview.value.policies.map((p: { label: string }) => p.label), ["Manual", "Round robin", "Most remaining", "Weekly pace", "Warm weekly pace"]);
  assert.equal(upstream.requests.length, 0, "overview is passive");
  const admitted = await request(socket, "/v1/pools/prepare", token, body);
  assert.equal(admitted.status, 200);
  assert.equal(admitted.value.selectionEvidence.headroomPercent, 55);
  assert.equal(upstream.requests.length, 1, "catalog over HTTP; usage through the official CLI");
  assert.equal((await request(socket, "/v1/bindings/commit", token, { id: body.id })).status, 200);
  const repeat = await request(socket, "/v1/pools/prepare", token, body);
  assert.equal(repeat.value.accountId, admitted.value.accountId);
  assert.equal(upstream.requests.length, 1);
});

test("session discovery reads only granted provider catalogs, coalesces and projects capabilities", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  let reads = 0;
  const upstream = await mockUpstream((_req, res) => {
    reads++;
    setTimeout(() => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "fixture", display_name: "Fixture", capabilities: { effort: { supported: true, high: { supported: true } } } }] })); }, 20);
  });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const router = await startRouter(store, fakeClaude); after(() => router.close());
  const socket = router.controlSocket!, token = ctlToken(), id = randomUUID();
  await request(socket, "/v1/pair", undefined, { id, name: "Discovery", tokenHash: hashGatewayToken(token) });
  assert.equal((await request(socket, "/v1/selection", undefined, { provider: "claude" })).status, 401);
  const empty = await request(socket, "/v1/selection", token, { provider: "claude" });
  assert.equal(empty.value.accounts.length, 0); assert.equal(reads, 0);
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [], accountIds: ["fixture"] });
  const results = await Promise.all([1, 2, 3].map(() => request(socket, "/v1/selection", token, { provider: "claude" })));
  assert.equal(reads, 1);
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.equal(result.value.accounts[0].models[0].supportedReasoningEfforts[0].reasoningEffort, "high");
    assert.deepEqual(result.value.accounts[0].cliModels.map((m: any) => [m.value, m.resolvedModel ?? null]),
      [["default", "claude-opus-fixture-2"], ["sonnet", "claude-sonnet-fixture-2"], ["haiku", "claude-haiku-fixture-1"], ["opusplan", null]]);
    assert.equal(result.value.accounts[0].quota.windows[0].remainingPercent, 80, "the CLI read is also a usage probe");
    assert.doesNotMatch(JSON.stringify(result.value), /synthetic-provider-secret|tokenHash|profiles|SECRET/);
  }
  const home = store.loadAccounts()[0]!.home;
  const cliStarts = () => readFileSync(join(home, "cli-log.jsonl"), "utf8").split("\n").filter(line => line.includes('"event":"start"')).length;
  assert.equal(cliStarts(), 1, "concurrent discovery shares one CLI read");
  await request(socket, "/v1/selection", token, { provider: "claude" });
  assert.equal(cliStarts(), 1, "CLI rows are reused within their hour");
  const catalog = await request(socket, "/v1/catalog", token, { accountId: "fixture" });
  assert.equal(catalog.value.cliModels.length, 4);
  assert.equal(catalog.value.cliModelsAt, results[0]!.value.accounts[0].cliModelsAt);
  const { capabilities } = (await request(socket, "/v1/info")).value;
  assert.ok(capabilities.includes("catalog-cli-models-v1"));
  assert.ok(capabilities.includes("gateway-token-header-v1"));
  assert.ok(capabilities.includes("weekly-pace-warm-v1"));
  assert.ok(capabilities.includes("session-size-v1"));
  await request(socket, "/v1/selection", token, { provider: "codex" });
  assert.equal(reads, 1);
  assert.equal((await request(socket, "/v1/selection", token, { provider: "unknown" })).status, 400);
  await ownerRequest(store, "grants/save", { id, revision: 2, poolIds: [], accountIds: [] });
  assert.equal((await request(socket, "/v1/selection", token, { provider: "claude" })).value.accounts.length, 0);
});

test("tier-aware pool admission preserves retries and pins and rechecks before commit", { skip: process.platform === "win32" }, async () => {
  const { PoolEvidence } = await import("../src/pools.ts");
  const store = storeFixture();
  store.saveAccounts(["standard", "fast"].map(id => ({ id, provider: "codex", home: join(store.dir, id) })));
  let registry = new ControlRegistry(store);
  const token = ctlToken(), id = randomUUID();
  registry.pair({ id, name: "Speed", tokenHash: hashGatewayToken(token) });
  const pool = registry.savePool({ id: randomUUID(), name: "Mixed", provider: "codex", policy: "round-robin", accountIds: ["standard", "fast"], revision: 0 }) as { id: string };
  registry.grant({ id, revision: 1, poolIds: [pool.id] });
  let integration = registry.authenticate(`Bearer ${token}`);
  const evidence = new PoolEvidence(async () => [], async () => { throw Error("unexpected quota read"); });
  const standard = { id: "fixture", name: "Fixture" };
  evidence.setCatalog("standard", [standard]);
  evidence.setCatalog("fast", [{ ...standard, serviceTiers: [{ id: "priority", name: "Fast", description: "" }] }]);
  for (const account of ["standard", "fast"]) evidence.observe(account, "codex", { "x-codex-primary-used-percent": "0", "x-codex-primary-window-minutes": "300" });
  const request = { id: randomUUID(), poolId: pool.id, provider: "codex", model: "fixture", tokenHash: hashGatewayToken(generateGatewayToken()), serviceTier: "priority" };
  const pin = registry.preparePool(integration, request, evidence) as { accountId: string };
  assert.equal(pin.accountId, "fast");
  assert.deepEqual(registry.preparePool(integration, request, evidence), pin);
  assert.throws(() => registry.preparePool(integration, { ...request, serviceTier: "ultrafast" }, evidence), /conflicts/);
  evidence.setCatalog("fast", [standard]);
  assert.throws(() => registry.transition(integration, request.id, "commit", evidence), /evidence changed/);
  registry.transition(integration, request.id, "cancel", evidence);
  assert.throws(() => registry.preparePool(integration, { ...request, id: randomUUID() }, evidence), /no eligible/);
  assert.throws(() => registry.preparePool(integration, { ...request, id: randomUUID(), serviceTier: [] }, evidence), /invalid service tier/);
  evidence.setCatalog("fast", [{ ...standard, serviceTiers: [{ id: "priority", name: "Fast", description: "" }] }]);
  const next = { ...request, id: randomUUID() };
  registry.preparePool(integration, next, evidence); registry.transition(integration, next.id, "commit", evidence);
  registry = new ControlRegistry(store); integration = registry.authenticate(`Bearer ${token}`);
  assert.equal((registry.preparePool(integration, next, evidence) as { accountId: string }).accountId, "fast");
  assert.equal(registry.clients().length, 1);
});

test("credit consent admits an exhausted Codex account, is part of the retry identity and is rechecked at commit", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  store.saveAccounts(["paid", "spent"].map(id => ({ id, provider: "codex" as const, home: join(store.dir, id) })));
  const registry = new ControlRegistry(store);
  const token = ctlToken(), id = randomUUID();
  registry.pair({ id, name: "Credits", tokenHash: hashGatewayToken(token) });
  const pool = registry.savePool({ id: randomUUID(), name: "Personal", provider: "codex", policy: "weekly-pace", accountIds: ["paid", "spent"], revision: 0 }) as { id: string };
  registry.grant({ id, revision: 1, poolIds: [pool.id] });
  const integration = registry.authenticate(`Bearer ${token}`);
  let credits = { hasCredits: true, unlimited: false, balance: "12.5", spendControlReached: false };
  const evidence = new PoolEvidence(async () => [{ id: "fixture", name: "Fixture" }], async accountId => {
    const at = new Date().toISOString();
    return { accountId, provider: "codex", observedAt: at, status: "ok", ordinaryUsageAllowed: false, ordinaryUsageObservedAt: at,
      windows: [{ bucket: "codex:primary", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: null }],
      ...(accountId === "paid" ? { credits } : {}) };
  });
  for (const account of ["paid", "spent"]) await evidence.refresh(account);
  const request = { id: randomUUID(), poolId: pool.id, provider: "codex", model: "fixture", tokenHash: hashGatewayToken(generateGatewayToken()) };
  assert.throws(() => registry.preparePool(integration, request, evidence), (error: any) => {
    assert.match(error.message, /no eligible pool account: credits required, exhausted/);
    assert.deepEqual(error.details, { code: "credits_required", creditAccounts: [{ accountId: "paid", creditBalance: "12.5" }] });
    return true;
  });
  assert.throws(() => registry.preparePool(integration, { ...request, id: randomUUID(), allowCredits: "yes" }, evidence), /invalid allowCredits/);
  assert.throws(() => registry.preparePool(integration, { ...request, id: randomUUID(), serviceTier: "priority" }, evidence), (error: any) => {
    assert.equal(error.details, undefined, "consent is not suggested for an account that could not serve the request");
    return true;
  });
  const consenting = { ...request, id: randomUUID(), allowCredits: true };
  const pin = registry.preparePool(integration, consenting, evidence) as { accountId: string; allowCredits?: boolean; reason: string };
  assert.equal(pin.accountId, "paid");
  assert.equal(pin.allowCredits, true);
  assert.match(pin.reason, /spends Codex credits \(balance 12\.5\)/);
  assert.throws(() => registry.preparePool(integration, { ...consenting, allowCredits: false }, evidence), /conflicts/);
  assert.deepEqual(registry.preparePool(integration, consenting, evidence), pin, "a retry with the same consent reuses the allocation");
  credits = { ...credits, spendControlReached: true };
  evidence.invalidate("paid"); await evidence.refresh("paid");
  assert.throws(() => registry.transition(integration, consenting.id, "commit", evidence), /evidence changed/);
  credits = { ...credits, spendControlReached: false };
  evidence.invalidate("paid"); await evidence.refresh("paid");
  registry.transition(integration, consenting.id, "commit", evidence);

  store.saveAccounts(store.loadAccounts().map(a => a.id === "paid" ? { ...a, blockCredits: true as const } : a));
  assert.throws(() => registry.preparePool(integration, { ...consenting, id: randomUUID() }, evidence), (error: any) => {
    assert.match(error.message, /credits blocked/);
    assert.equal(error.details, undefined, "an owner veto is not something the session can consent past");
    return true;
  });
  const listed = registry.accounts(integration).find(a => a.id === "paid")!;
  assert.equal(listed.creditUse, "blocked");
});

test("limit resets follow the owner's setting: read per quota read, hidden from the overview while off", { skip: process.platform === "win32" }, async t => {
  const store = storeFixture();
  const upstream = await mockUpstream((_req, res, recorded) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(recorded.url === "/v1/models" ? { data: [{ id: "claude-sonnet-fixture" }] } : { ok: true }));
  });
  let resetReads = 0;
  const resetServer = http.createServer((_req, res) => {
    resetReads++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ cedar_ember: { eligible: true, grants: [{ label: "Full reset", resets_total: 1, resets_left: 1, ends_at: "2026-12-10T22:00:00Z", usable_now: true }] } }));
  });
  await new Promise<void>(resolve => resetServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { resetServer.closeAllConnections(); resetServer.close(); });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const router = await startRouter(store, { ...fakeClaude, claudeOrigin: `http://127.0.0.1:${(resetServer.address() as { port: number }).port}`,
    claudeVersionCommand: process.execPath, claudeVersionArgs: [join(FIXTURES, "fake-version.ts"), "2.1.322 (Claude Code)"] });
  t.after(() => router.close());
  const resets = (overview: { accounts: { id: string; quota?: { limitResets?: { available: number | null } } }[] }) => overview.accounts.find(a => a.id === "fixture")?.quota?.limitResets;
  const off = await ownerRequest(store, "accounts/refresh", { id: "fixture" });
  assert.ok(off.accounts[0].windows.length, "quota was read");
  assert.equal(resets(off), undefined, "off by default");
  assert.equal(resetReads, 0);
  await ownerRequest(store, "settings/limit-resets", { enabled: true });
  await new Promise(resolve => setTimeout(resolve, 1100)); // A successful refresh is reused for a second.
  assert.equal(resets(await ownerRequest(store, "accounts/refresh", { id: "fixture" }))?.available, 1, "the next read includes resets");
  assert.equal(resetReads, 1);
  await ownerRequest(store, "settings/limit-resets", { enabled: false });
  assert.equal(resets(await ownerRequest(store, "overview")), undefined, "hidden at once, before the next read");
});

test("using a limit reset: owner-gated by both settings, validated, serialized per account, and the quota is reread at once", { skip: process.platform === "win32" }, async t => {
  const store = storeFixture();
  const claudeHome = join(store.dir, "profiles", "fixture");
  const organization = "0f8fad5b-d9cb-469f-a165-70867728950e";
  writePrivateJson(join(claudeHome, ".claude.json"), { oauthAccount: { organizationUuid: organization } });
  const codexHome = join(store.dir, "profiles", "cx"); mkdirSync(codexHome);
  writeCodexAuth(codexHome, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "fresh"));
  store.saveAccounts([...store.loadAccounts(),
    { id: "cx", provider: "codex", home: codexHome },
    { id: "old", provider: "codex", home: join(store.dir, "old"), enabled: false, retired: true }]);
  const upstream = await mockUpstream((_req, res, recorded) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(recorded.url === "/v1/models" ? { data: [{ id: "claude-sonnet-fixture" }] } : { ok: true }));
  });
  // Claude's grant list and claim endpoint, on loopback: a claim spends the grant.
  let claimed = false;
  const claims: { url: string | undefined; body: string; agent: string | undefined }[] = [];
  const claude = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") { claims.push({ url: req.url, body, agent: req.headers["user-agent"] }); claimed = true; res.end(JSON.stringify({ ok: true })); return; }
      res.end(JSON.stringify({ cedar_ember: { eligible: true, grants: [{ id: "grant-1", label: "Full reset", resets_total: 1, resets_left: claimed ? 0 : 1, usable_now: true }] } }));
    });
  });
  await new Promise<void>(resolve => claude.listen(0, "127.0.0.1", resolve));
  t.after(() => { claude.closeAllConnections(); claude.close(); });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  const router = await startRouter(store, { ...fakeClaude, codexCommand: process.execPath, codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "resets"],
    claudeOrigin: `http://127.0.0.1:${(claude.address() as { port: number }).port}`,
    claudeVersionCommand: process.execPath, claudeVersionArgs: [join(FIXTURES, "fake-version.ts"), "2.1.353 (Claude Code)"] });
  t.after(() => router.close());
  const use = (body: object) => ownerRequest(store, "accounts/use-limit-reset", body);
  const refused = (body: object, status: number, message: RegExp) => assert.rejects(use(body), (error: { status?: number; message: string }) => {
    assert.equal(error.status, status, JSON.stringify(body));
    assert.match(error.message, message);
    return true;
  });
  const key = () => randomUUID();
  const consumes = () => { try { return readFileSync(join(codexHome, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(m => m.method === "account/rateLimitResetCredit/consume"); } catch { return []; } };

  const settings = await ownerRequest(store, "overview");
  assert.equal(settings.limitResetsEnabled, false);
  assert.equal(settings.claudeLimitResetRedeem, false);
  await refused({ id: "cx", idempotencyKey: key() }, 403, /Enable Show limit resets in Settings first/);
  for (const [body, message] of [
    [{ idempotencyKey: key() }, /id must name an account/],
    [{ id: "cx" }, /idempotencyKey/], [{ id: "cx", idempotencyKey: "short" }, /idempotencyKey/],
    [{ id: "cx", idempotencyKey: "has spaces in it" }, /idempotencyKey/], [{ id: "cx", idempotencyKey: "k".repeat(129) }, /idempotencyKey/],
    [{ id: "cx", idempotencyKey: key(), resetId: "../../etc/passwd" }, /resetId/], [{ id: "cx", idempotencyKey: key(), resetId: 7 }, /resetId/],
    [{ id: "cx", idempotencyKey: key(), resetId: "a\u0000b" }, /resetId/],
    [{ id: "cx", idempotencyKey: key(), resetId: null }, /resetId/],
    [{ id: "fixture", idempotencyKey: key() }, /Claude limit reset requires a grant id; refresh usage first/],
  ] as const) await refused(body, 400, message);

  // An integration cannot use a reset, through the owner path or its own.
  const socket = router.controlSocket!, integrationToken = ctlToken(), integrationId = randomUUID();
  assert.equal((await request(socket, "/v1/pair", undefined, { id: integrationId, name: "fixture", tokenHash: hashGatewayToken(integrationToken) })).status, 200);
  await ownerRequest(store, "grants/save", { id: integrationId, revision: 1, poolIds: [], accountIds: ["cx"] });
  assert.equal((await request(socket, "/v1/owner/accounts/use-limit-reset", integrationToken, { id: "cx", idempotencyKey: key() })).status, 401);
  assert.equal((await request(socket, "/v1/accounts/use-limit-reset", integrationToken, { id: "cx", idempotencyKey: key() })).status, 404);
  await refused({ id: "nobody", idempotencyKey: key() }, 404, /account not found/);
  assert.equal(consumes().length, 0, "nothing reaches the provider while refused");

  await ownerRequest(store, "settings/limit-resets", { enabled: true });
  assert.equal((await ownerRequest(store, "overview")).limitResetsEnabled, true);
  await refused({ id: "old", idempotencyKey: key() }, 409, /retired/);
  await refused({ id: "fixture", idempotencyKey: key(), resetId: "grant-1" }, 403, /Enable Claude limit-reset redemption in Settings first/);
  assert.equal(claims.length, 0);

  const before = await ownerRequest(store, "accounts/refresh", { id: "cx" });
  const cx = (overview: any) => overview.accounts.find((a: { id: string }) => a.id === "cx");
  assert.deepEqual(cx(before).quota.limitResets.resets.map((r: { id: string; available: number }) => [r.id, r.available]), [["credit-1", 2]]);
  assert.equal(cx(before).quota.windows.find((w: { bucket: string }) => w.bucket === "codex:primary").usedPercent, 25);

  const idempotencyKey = key();
  const result = await use({ id: "cx", idempotencyKey, resetId: "credit-1" });
  assert.deepEqual(result, { accountId: "cx", provider: "codex", outcome: "reset", message: "Codex reset the account's usage limits", quotaRefreshed: true });
  assert.deepEqual(consumes().map(m => m.params), [{ idempotencyKey, creditId: "credit-1" }]);
  const after = cx(await ownerRequest(store, "overview"));
  assert.equal(after.quota.windows.find((w: { bucket: string }) => w.bucket === "codex:primary").usedPercent, 0, "pools and the overview see the reset at once");
  assert.deepEqual(after.quota.limitResets.resets.map((r: { id: string; available: number }) => [r.id, r.available]), [["credit-2", 1]]);

  // One use at a time per account; another account is not held up.
  const racing = await Promise.allSettled([use({ id: "cx", idempotencyKey: key() }), use({ id: "cx", idempotencyKey: key() })]);
  const rejected = racing.filter(r => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(rejected.length, 1, "the second concurrent use is refused");
  assert.equal(rejected[0]!.reason.status, 409);
  assert.match(rejected[0]!.reason.message, /already being used/);
  assert.equal(consumes().length, 2);

  // Claude needs its own opt-in, stored only while on.
  await assert.rejects(ownerRequest(store, "settings/claude-limit-reset-redeem", { enabled: "yes" }), /true or false/);
  assert.deepEqual(await ownerRequest(store, "settings/claude-limit-reset-redeem"), { enabled: false });
  assert.deepEqual(await ownerRequest(store, "settings/claude-limit-reset-redeem", { enabled: true }), { enabled: true });
  assert.equal(JSON.parse(readFileSync(store.settingsPath, "utf8")).claudeLimitResetRedeem, true);
  assert.equal((await ownerRequest(store, "overview")).claudeLimitResetRedeem, true);
  const claudeKey = key();
  const used = await use({ id: "fixture", idempotencyKey: claudeKey, resetId: "grant-1" });
  assert.deepEqual(used, { accountId: "fixture", provider: "claude", outcome: "reset", message: "Claude reset the account's usage limits", quotaRefreshed: true });
  assert.deepEqual(claims, [{ url: `/api/organizations/${organization}/reset_rate_limits`, body: JSON.stringify({ grant_id: "grant-1", request_id: claudeKey }), agent: "claude-cli/2.1.353 (external, cli)" }]);
  const fixture = (await ownerRequest(store, "overview")).accounts.find((a: { id: string }) => a.id === "fixture");
  assert.equal(fixture.quota.limitResets.available, 0, "the reread quota shows the spent grant");

  await ownerRequest(store, "settings/claude-limit-reset-redeem", { enabled: false });
  assert.equal("claudeLimitResetRedeem" in JSON.parse(readFileSync(store.settingsPath, "utf8")), false);
  await refused({ id: "fixture", idempotencyKey: key(), resetId: "grant-1" }, 403, /Claude limit-reset redemption/);
  await ownerRequest(store, "settings/limit-resets", { enabled: false });
  await refused({ id: "cx", idempotencyKey: key() }, 403, /Show limit resets/);
  assert.equal(claims.length, 1);
  assert.equal(consumes().length, 2);
});

test("a proxied response's quota windows keep the last read's limit resets", async () => {
  const limitResets = { observedAt: new Date().toISOString(), available: 1, resets: [] };
  const evidence = new PoolEvidence(async () => [], async () => ({ accountId: "a", provider: "claude", observedAt: new Date().toISOString(), status: "ok",
    windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 10, remainingPercent: 90, resetsAt: null }], limitResets }));
  await evidence.refresh("a");
  evidence.observe("a", "claude", { "anthropic-ratelimit-unified-5h-utilization": "0.4" });
  assert.equal(evidence.get("a").quota?.windows[0]?.usedPercent, 40);
  assert.deepEqual(evidence.get("a").quota?.limitResets, limitResets);
});

test("grantAll gives ongoing access to current and future pools and accounts, respects experimental providers, and revokes cleanly", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  store.saveAccounts([
    { id: "a1", provider: "claude", home: join(store.dir, "a1") },
    { id: "old", provider: "claude", home: join(store.dir, "old"), enabled: false, retired: true },
    { id: "agy1", provider: "antigravity", home: join(store.dir, "agy1") },
  ]);
  let registry = new ControlRegistry(store);
  const token = ctlToken(), id = randomUUID();
  registry.pair({ id, name: "Trusted YA", tokenHash: hashGatewayToken(token) });
  let integration = registry.authenticate(`Bearer ${token}`);
  assert.equal(registry.accounts(integration, true).length, 0);
  assert.equal(registry.pools(integration).length, 0);
  assert.equal(registry.ownerIntegrations()[0]!.grantAll, false);

  assert.throws(() => registry.grant({ id, revision: 1, grantAll: "yes" }), /invalid grantAll/);
  // Enabling grantAll without repeating poolIds/accountIds succeeds and survives restart.
  registry.grant({ id, revision: 1, grantAll: true });
  registry = new ControlRegistry(store);
  integration = registry.authenticate(`Bearer ${token}`);
  assert.equal(registry.ownerIntegrations()[0]!.grantAll, true);

  // Retired accounts stay excluded; disabled experimental providers stay hidden until enabled.
  assert.deepEqual(registry.accounts(integration, true).map(a => [a.id, a.directAccountAccess]), [["a1", true]]);
  assert.throws(() => registry.account(integration, "agy1"), /Antigravity/);

  // Adding a new account and pool later makes them available automatically without editing grants.
  store.saveAccounts([...store.loadAccounts(), { id: "a2", provider: "claude", home: join(store.dir, "a2") }]);
  const pool = registry.savePool({ id: randomUUID(), name: "All Claude", provider: "claude", policy: "manual", accountIds: ["a1", "a2"], revision: 0 }) as { id: string };
  assert.deepEqual(registry.pools(integration).map(p => p.id), [pool.id]);
  assert.deepEqual(registry.accounts(integration, true).map(a => [a.id, a.directAccountAccess]), [["a1", true], ["a2", true]]);

  // Both direct and pool bindings on the newly added resources prepare, commit and authorize inference.
  const evidence = new PoolEvidence(async () => [], async () => { throw Error("unexpected"); });
  evidence.setCatalog("a2", [{ id: "m1", name: "M1" }]);
  const directId = randomUUID(), poolBindId = randomUUID();
  registry.prepare(integration, { id: directId, accountId: "a2", provider: "claude", model: "m1", tokenHash: hashGatewayToken(generateGatewayToken()) });
  registry.transition(integration, directId, "commit", evidence);
  registry.preparePool(integration, { id: poolBindId, poolId: pool.id, accountId: "a2", provider: "claude", model: "m1", tokenHash: hashGatewayToken(generateGatewayToken()) }, evidence);
  registry.transition(integration, poolBindId, "commit", evidence);
  assert.equal(registry.clients().length, 2);

  // Enabling the experimental provider exposes its accounts and pools automatically too.
  const agyPool = registry.savePool({ id: randomUUID(), name: "Agy", provider: "antigravity", policy: "manual", accountIds: ["agy1"], revision: 0 }) as { id: string };
  assert.deepEqual(registry.pools(integration).map(p => p.id), [pool.id], "experimental pool stays hidden while provider is off");
  store.saveSettings({ ...store.loadSettings(), experimentalProviders: { antigravity: true } });
  assert.deepEqual(registry.pools(integration).map(p => p.id), [pool.id, agyPool.id]);
  assert.deepEqual(registry.accounts(integration, true).map(a => a.id), ["a1", "agy1", "a2"]);

  // Turning grantAll off immediately blocks uncovered bindings while preserving explicitly granted ones.
  registry.grant({ id, revision: 2, grantAll: false, poolIds: [pool.id], accountIds: [] });
  assert.equal(registry.ownerIntegrations()[0]!.grantAll, false);
  assert.deepEqual(registry.clients().map(c => c.id), [poolBindId], "direct binding dropped; explicitly granted pool binding kept");
  assert.throws(() => registry.transition(integration, directId, "inspect"), /pinned account or pool grant removed/);
  assert.equal((registry.transition(integration, poolBindId, "inspect") as { state: string }).state, "committed");
  assert.throws(() => registry.prepare(integration, { id: randomUUID(), accountId: "a2", provider: "claude", model: "m1", tokenHash: hashGatewayToken(generateGatewayToken()) }), /direct account access not granted/);
});

test("pool admission self-recovers when an unexpired Codex token is rejected with 401 on catalog and quota probes", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  const home = join(store.dir, "profiles", "work-codex");
  mkdirSync(home, { recursive: true });
  const staleToken = fakeJwt(Math.floor(Date.now() / 1000) + 3600, "stale");
  writeCodexAuth(home, staleToken);
  store.saveAccounts([{
    id: "work-codex-acct",
    provider: "codex",
    home,
    helper: { kind: "codex-app-server", command: process.execPath, args: [join(FIXTURES, "fake-codex-app-server.ts"), "renew"] },
  }]);
  const upstream = await mockUpstream((req, res) => {
    if (req.headers.authorization === `Bearer ${staleToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"detail":"Your authentication token has expired"}');
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol" }] }));
  });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstream.origin } });
  const router = await startRouter(store, {
    codexCommand: process.execPath,
    codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "auth-file"],
  });
  after(() => router.close());
  const socket = router.controlSocket!, token = ctlToken(), id = randomUUID();
  await request(socket, "/v1/pair", undefined, { id, name: "Recovery", tokenHash: hashGatewayToken(token) });
  const pool = await ownerRequest(store, "pools/save", { id: randomUUID(), name: "work-codex", provider: "codex", policy: "weekly-pace", accountIds: ["work-codex-acct"], revision: 0 }) as { id: string };
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [pool.id], accountIds: [] });

  const prepared = await request(socket, "/v1/pools/prepare", token, {
    id: randomUUID(), poolId: pool.id, provider: "codex", model: "gpt-6.2-sol", tokenHash: hashGatewayToken(generateGatewayToken()),
  });
  assert.equal(prepared.status, 200, "admission recovers without manual renew");
  assert.equal(prepared.value.accountId, "work-codex-acct");
  assert.equal(router.coordinators.get("work-codex-acct")!.status().helperRuns, 1, "concurrent catalog and quota probes share one renewal");
  assert.equal(upstream.requests.length, 2, "initial 401 catalog read retried once with renewed token");
  assert.equal(upstream.requests[0]!.headers.authorization, `Bearer ${staleToken}`);
  assert.notEqual(upstream.requests[1]!.headers.authorization, `Bearer ${staleToken}`);
  const overview = await ownerRequest(store, "overview") as { accounts: Array<{ id: string; error: string | null; quota?: { planType?: string } }> };
  const acct = overview.accounts.find((a) => a.id === "work-codex-acct");
  assert.equal(acct?.error, null);
  assert.equal(acct?.quota?.planType, "pro");
});

test("catalog 401 distinguishes persistent rejection (login_required) from transient helper failure", { skip: process.platform === "win32" }, async () => {
  for (const scenario of ["persistent-401", "transient-helper"] as const) {
    const store = storeFixture();
    const home = join(store.dir, "profiles", "acct");
    mkdirSync(home, { recursive: true });
    writeCodexAuth(home, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "stale"));
    store.saveAccounts([{
      id: "acct",
      provider: "codex",
      home,
      helper: { kind: "codex-app-server", command: process.execPath, args: [join(FIXTURES, "fake-codex-app-server.ts"), scenario === "persistent-401" ? "renew" : "refresh-failed"] },
    }]);
    const upstream = await mockUpstream((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"detail":"invalid"}');
    });
    writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstream.origin } });
    const router = await startRouter(store, { codexCommand: process.execPath, codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "ok"] });
    after(() => router.close());
    const overview = await ownerRequest(store, "accounts/refresh", { id: "acct" }) as { accounts: Array<{ id: string; error: string | null }> };
    const acct = overview.accounts.find((a) => a.id === "acct");
    const status = router.coordinators.get("acct")!.status();
    assert.equal(status.helperRuns, 1, scenario);
    if (scenario === "persistent-401") {
      assert.equal(upstream.requests.length, 2, "retried once with renewed token before giving up");
      assert.equal(status.state, "login_required");
      assert.match(acct?.error ?? "", /Login expired or was cleared/);
    } else {
      assert.equal(upstream.requests.length, 1, "no retry when helper failed transiently");
      assert.equal(status.state, "unavailable", "transient helper failure does not falsely mark login_required");
      assert.equal(acct?.error, "Account catalog unavailable");
    }
  }
});

test("persistent Codex quota 401 blocks cold Manual admission and disabled accounts skip catalog recovery", { skip: process.platform === "win32" }, async () => {
  const store = storeFixture();
  const home = join(store.dir, "profiles", "manual-codex");
  mkdirSync(home, { recursive: true });
  writeCodexAuth(home, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "stale"));
  store.saveAccounts([{
    id: "manual-codex",
    provider: "codex",
    home,
    helper: { kind: "codex-app-server", command: process.execPath, args: [join(FIXTURES, "fake-codex-app-server.ts"), "renew"] },
  }]);
  const upstream = await mockUpstream((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol" }] }));
  });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { codex: upstream.origin } });
  const router = await startRouter(store, {
    codexCommand: process.execPath,
    codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "always-401"],
  });
  after(() => router.close());
  const socket = router.controlSocket!, token = ctlToken(), id = randomUUID();
  await request(socket, "/v1/pair", undefined, { id, name: "Manual", tokenHash: hashGatewayToken(token) });
  const pool = await ownerRequest(store, "pools/save", { id: randomUUID(), name: "work-codex", provider: "codex", policy: "manual", accountIds: ["manual-codex"], revision: 0 }) as { id: string };
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [pool.id], accountIds: [] });

  const prepared = await request(socket, "/v1/pools/prepare", token, {
    id: randomUUID(), poolId: pool.id, policy: "manual", accountId: "manual-codex", provider: "codex", model: "gpt-6.2-sol", tokenHash: hashGatewayToken(generateGatewayToken()),
  });
  assert.equal(prepared.status, 409, "cold Manual pool refuses admission after retried quota probe marked login_required");
  assert.equal(router.coordinators.get("manual-codex")!.status().state, "login_required");
  assert.equal(router.coordinators.get("manual-codex")!.status().helperRuns, 1);

  // Disabling the account prevents further recovery attempts.
  router.coordinators.get("manual-codex")!.account.enabled = false;
  const cred = await router.coordinators.get("manual-codex")!.credential();
  assert.equal(await router.coordinators.get("manual-codex")!.recoverFromUnauthorized(cred), undefined);
  assert.equal(router.coordinators.get("manual-codex")!.status().helperRuns, 1);
});

/** A paired client with a one-account pool, a movable clock and direct access to the pool evidence. */
async function catalogEvidenceFixture(t: TestContext, helper?: AccountConfig["helper"]) {
  const store = storeFixture();
  if (helper) store.saveAccounts(store.loadAccounts().map(a => ({ ...a, helper })));
  // What the provider answers next, and the gate each answer waits for.
  const reply = { models: [{ id: "synthetic-model" }], status: 200, gate: undefined as Promise<void> | undefined };
  const upstream = await mockUpstream(async (_req, res) => { const { models, status } = reply; await reply.gate; res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ data: models })); });
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } });
  // The quota reader stamps with `new Date()`, so the whole Date clock is moved.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const advance = (ms: number) => t.mock.timers.setTime(Date.now() + ms);
  const control = await startControl(store, "http://127.0.0.1:1", buildCoordinators(store.loadAccounts(), store.workDir, undefined), fakeClaude); t.after(() => control.close());
  const socket = control.socketPath, token = ctlToken(), id = randomUUID(), poolId = randomUUID();
  await request(socket, "/v1/pair", undefined, { id, name: "Fixture", tokenHash: hashGatewayToken(token) });
  await ownerRequest(store, "pools/save", { id: poolId, name: "Work", revision: 0, provider: "claude", policy: "most-remaining", accountIds: ["fixture"] });
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [poolId], accountIds: ["fixture"] });
  const prepare = async () => {
    const body = { id: randomUUID(), poolId, model: "synthetic-model", provider: "claude", tokenHash: hashGatewayToken(generateGatewayToken()) };
    const reply = await request(socket, "/v1/pools/prepare", token, body);
    assert.equal(reply.status, 200, JSON.stringify(reply.value));
    return body.id;
  };
  const commit = (id: string) => request(socket, "/v1/bindings/commit", token, { id });
  const readCatalog = () => request(socket, "/v1/catalog", token, { accountId: "fixture" });
  const refused = async (id: string) => { const reply = await commit(id); assert.equal(reply.status, 409); assert.match(reply.value.error, /pool evidence changed/); };
  return { store, reply, upstream, advance, control, socket, token, poolId, prepare, commit, readCatalog, refused, home: store.loadAccounts()[0]!.home };
}

test("a client catalog read renews pool evidence, so prepare, catalog and commit cross its 60 seconds", { skip: process.platform === "win32" }, async t => {
  const { reply, upstream, advance, control, socket, token, poolId, prepare, commit, readCatalog, refused } = await catalogEvidenceFixture(t);
  const catalogAt = () => Date.parse(control.evidence.get("fixture").catalogAt!);
  const catalog = async () => { const reply = await readCatalog(); assert.equal(reply.status, 200); return reply.value.models.map((m: { id: string }) => m.id); };

  await prepare();
  assert.equal(upstream.requests.length, 1);
  // The reported incident: prepare 300 ms before the old cutoff, overview and catalog, then commit 2 s later.
  advance(59_700);
  const incident = await prepare();
  assert.equal(upstream.requests.length, 2, "an expiring catalog is read again before prepare admits on it");
  advance(1_000); await request(socket, "/v1/overview", token, { poolId, model: "synthetic-model" }); await catalog(); advance(1_000);
  assert.equal((await commit(incident)).status, 200);

  // A cached catalog leaves the evidence time alone; one read from the provider moves it to that read.
  const read = catalogAt();
  advance(40_000);
  const spanning = await prepare();
  assert.deepEqual(await catalog(), ["synthetic-model"]);
  assert.equal(upstream.requests.length, 2); assert.equal(catalogAt(), read, "a cached answer does not extend the evidence");
  advance(21_000);
  await catalog();
  assert.equal(upstream.requests.length, 3); assert.equal(catalogAt(), Date.now());
  advance(19_000);
  assert.equal((await commit(spanning)).status, 200, "80 seconds after the read prepare used, on the client's newer one");

  // Changes still refuse, including one that only the client's catalog read saw.
  advance(60_000);
  const cooled = await prepare();
  control.evidence.reject("fixture", 429, "60");
  await refused(cooled);
  advance(61_000);
  const exhausted = await prepare();
  control.evidence.observe("fixture", "claude", { "anthropic-ratelimit-unified-5h-utilization": "1", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600) });
  await refused(exhausted);
  control.evidence.invalidate("fixture");
  const removed = await prepare();
  reply.models = [{ id: "another-model" }];
  advance(61_000);
  assert.deepEqual(await catalog(), ["another-model"]);
  await refused(removed);
});

test("a catalog over 1 MiB is read, and one past the limit is refused by name", { skip: process.platform === "win32" }, async t => {
  const f = await catalogEvidenceFixture(t);
  const padded = (bytes: number) => [{ id: "synthetic-model", base_instructions: "x".repeat(bytes) }];
  f.reply.models = padded(2 * 1024 * 1024);
  assert.equal((await f.commit(await f.prepare())).status, 200);
  f.reply.models = padded(8 * 1024 * 1024);
  f.advance(61_000);
  const refused = await f.readCatalog();
  assert.equal(refused.status, 502); assert.match(refused.value.error, /catalog too large/);
});

test("a client catalog read that finds the login ended refuses commit within the grace", { skip: process.platform === "win32" }, async t => {
  const f = await catalogEvidenceFixture(t), evidence = () => f.control.evidence.get("fixture");
  const id = await f.prepare();
  f.advance(61_000);
  writeClearedClaudeCredentials(f.home, Date.now() - 1000);
  const catalog = await f.readCatalog();
  assert.deepEqual([catalog.status, catalog.value.code], [409, "login_required"]);
  assert.equal(evidence().catalogAt, null); assert.match(evidence().error!, /Login expired/);
  await f.refused(id);
  writeClaudeCredentials(f.home, "synthetic-provider-secret", Date.now() + 3600_000);
  assert.equal((await f.readCatalog()).status, 200);
  assert.deepEqual([evidence().catalogAt, evidence().error], [new Date(Date.now()).toISOString(), null], "a working login clears it");
  assert.equal((await f.commit(id)).status, 200);
});

test("a client catalog read overtaken by an account change records nothing, whatever it finds", { skip: process.platform === "win32" }, async t => {
  for (const status of [200, 401]) await t.test(status === 200 ? "models" : "login refusal", async t => {
    const f = await catalogEvidenceFixture(t, { kind: "none" });
    let release!: () => void;
    f.reply.status = status;
    if (status === 401) {
      // Unhindered, this answer is a login refusal, so only the account change can keep it out.
      assert.equal((await f.readCatalog()).value.code, "login_required");
      writeClaudeCredentials(f.home, "synthetic-second-secret", Date.now() + 3600_000);
    }
    const before = f.upstream.requests.length;
    f.reply.gate = new Promise(resolve => { release = resolve; });
    const pending = f.readCatalog();
    for (let i = 0; f.upstream.requests.length === before; i++) { assert.ok(i < 200, "waiting for the held read"); await new Promise(r => setTimeout(r, 10)); }
    // Disabled and enabled again: the account is usable, but the read belongs to its earlier state.
    for (const enabled of [false, true]) await ownerRequest(f.store, "accounts/set-enabled", { id: "fixture", revision: enabled ? 1 : 0, enabled });
    release();
    const reply = await pending;
    assert.equal(reply.status, 409); assert.match(reply.value.error, /account changed during catalog read/);
    const { catalogAt, models, error } = f.control.evidence.get("fixture");
    assert.deepEqual([catalogAt, models, error], [null, [], null]);
  });
});

import "./offline.mjs";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ownerRequest } from "../../src/owner.ts";
import { StateStore, writePrivateJson } from "../../src/state.ts";
import { DEFAULT_LIMITS } from "../../src/types.ts";

const checkout = resolve(import.meta.dirname, "../../artifacts/yepanywhere");
const pin = JSON.parse(
  readFileSync(new URL("./pin.json", import.meta.url), "utf8"),
);
assert.equal(
  execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim(),
  pin.revision,
  "Run integration:prepare for the pinned YA revision",
);
assert.equal(
  execFileSync("git", ["status", "--porcelain"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim(),
  "",
  "YA fixture sources must be unmodified",
);
const requireYA = createRequire(join(checkout, "package.json"));
const tsx = pathToFileURL(requireYA.resolve("tsx")).href;
const cli = join(import.meta.dirname, "fake-cli.mjs");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const rows = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse)
    : [];
const hash = (value) => createHash("sha256").update(value).digest("hex");
/**
 * YA keeps session metadata in its discovery database, keyed by YA session
 * id: queried fields in columns and the rest as JSON in `extra`.
 */
function sessionMetadata(data) {
  const path = join(data, "discovery.sqlite");
  if (!existsSync(path)) return { sessions: {} };
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return { sessions: Object.fromEntries(database.prepare("SELECT * FROM session_metadata").all()
      .map(({ session_id, extra, ...columns }) => [session_id, { ...columns, ...JSON.parse(extra) }])) };
  } finally {
    database.close();
  }
}
async function eventually(predicate, message, milliseconds = 20_000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${message}`);
}

async function fixture(t, provider, {
  directGrants = true,
  enrollSecondLive = false,
  codexWebSocket = false,
} = {}) {
  const root = mkdtempSync("/tmp/aar-ya-");
  const home = join(root, "ya");
  const data = join(home, "data");
  const project = join(home, "project");
  for (const path of [
    home,
    data,
    project,
    join(home, "claude/projects"),
    join(home, "codex/sessions"),
    join(home, "tmp"),
  ])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const actors = [];
  const output = [];
  const apiBodies = [];
  const upstreamRequests = [];
  const credentials = [];
  const relayed = [];
  let abandoned = 0;
  let quotaUsed = 25;
  const accountQuota = new Map();
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    upstreamRequests.push({
      url: request.url,
      authorization: request.headers.authorization,
      account: request.headers["chatgpt-account-id"],
      body,
    });
    if (request.url === "/api/oauth/usage") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ five_hour: { utilization: accountQuota.get(request.headers.authorization) ?? quotaUsed, resets_at: new Date(Date.now() + 3600000).toISOString() }, seven_day: { utilization: 40, resets_at: new Date(Date.now() + 86400000).toISOString() } }));
      return;
    }
    if (request.url.startsWith("/v1internal:")) {
      const streamed = request.url.startsWith("/v1internal:streamGenerateContent");
      response.statusCode = streamed ? 200 : 404;
      response.setHeader("content-type", streamed ? "text/event-stream" : "application/json");
      response.end(streamed ? `data: ${JSON.stringify({ text: `ROUTER:${JSON.parse(body).input}` })}\n\n` : "{}");
      return;
    }
    if (request.url.includes("models")) {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          data: [{ id: "synthetic-model", display_name: "Synthetic", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }], default_reasoning_level: "low", capabilities: { effort: { supported: true, low: { supported: true }, high: { supported: true }, max: { supported: true } }, thinking: { types: { adaptive: { supported: true } } } } }],
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ text: "ROUTER:" })}\n\n`);
    if (JSON.parse(body).input === "hold") {
      response.once("close", () => {
        if (!response.writableFinished) abandoned++;
      });
      return;
    }
    response.end(
      `data: ${JSON.stringify({ text: JSON.parse(body).input })}\n\n`,
    );
  });
  const upstreamWebSockets = [];
  let webSocketServer;
  if (codexWebSocket) {
    const { WebSocketServer } = createRequire(join(checkout, "packages/server/package.json"))("ws");
    webSocketServer = new WebSocketServer({ server: upstream });
    webSocketServer.on("headers", (headers) => {
      headers.push(`x-codex-websocket-max-message-bytes: ${2 * DEFAULT_LIMITS.maxBodyBytes}`);
    });
    webSocketServer.on("connection", (peer, request) => {
      const connection = { peer, request, messages: [] };
      upstreamWebSockets.push(connection);
      peer.on("message", (data) => connection.messages.push(JSON.parse(data.toString())));
      peer.addEventListener("close", ({ code, wasClean }) => {
        connection.close = { code, wasClean };
      });
    });
  }
  t.after(async () => {
    try {
      const stopped = await Promise.allSettled(
        actors.map((child) => child.stop()),
      );
      if (webSocketServer) {
        for (const peer of webSocketServer.clients) peer.terminate();
        await new Promise((resolve) => webSocketServer.close(resolve));
      }
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
      if (t.passed === false)
        t.diagnostic(
          (
            output.join("\n") +
            "\n" +
            JSON.stringify(rows(join(home, "native.jsonl"))) +
            "\n" +
            apiBodies.at(-1)
          ).replace(/aar_(?:ctl_)?[A-Za-z0-9_-]{43}/g, "[redacted]"),
        );
      for (const result of stopped)
        if (result.status === "rejected") throw result.reason;
      for (const credential of credentials)
        assert.equal(
          readFileSync(credential.path, "utf8"),
          credential.content,
          "Official credential fixtures must remain unchanged",
        );
      const privatePath = join(data, "agent-auth-router/private.json");
      const privateData = existsSync(privatePath) ? json(privatePath) : {};
      const secrets = [
        privateData.connection?.token,
        ...Object.values(privateData.allocations ?? {}).map((a) => a.token),
        ...credentials.map((c) => c.secret),
        "synthetic-refresh",
      ].filter(Boolean);
      const publicFiles = [
        join(root, "aar/control.json"),
        ...[home, join(root, "aar")].flatMap((directory) =>
          readdirSync(directory, { recursive: true })
            .filter((name) => name.endsWith(".jsonl"))
            .map((name) => join(directory, name)),
        ),
      ];
      const surfaces = [
        ...output,
        ...apiBodies,
        ...relayed,
        JSON.stringify(sessionMetadata(data)),
        ...publicFiles
          .filter(existsSync)
          .map((path) => readFileSync(path, "utf8")),
      ];
      for (const secret of secrets)
        assert.ok(
          surfaces.every((text) => !text.includes(secret)),
          "Logs, transcripts, public responses and metadata exclude credentials",
        );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const store = new StateStore(join(root, "aar"));
  store.init();
  const accounts = ["selected", "other"].map((id) => {
    const accountHome = join(store.profilesDir, id);
    mkdirSync(accountHome, { mode: 0o700 });
    const secret = `synthetic-${provider}-${id}-access`;
    const path = join(
      accountHome,
      { claude: ".credentials.json", codex: "auth.json", antigravity: ".gemini/antigravity-cli/antigravity-oauth-token" }[provider],
    );
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writePrivateJson(
      path,
      provider === "antigravity"
        ? { auth_method: "consumer", token: { access_token: secret, refresh_token: "synthetic-refresh", expiry: new Date(Date.now() + 86_400_000).toISOString() } }
        : provider === "claude"
        ? {
            claudeAiOauth: {
              accessToken: secret,
              refreshToken: "synthetic-refresh",
              expiresAt: Date.now() + 86_400_000,
            },
          }
        : {
            tokens: {
              access_token: secret,
              refresh_token: "synthetic-refresh",
              account_id: `synthetic-${id}`,
            },
          },
    );
    credentials.push({ path, content: readFileSync(path, "utf8"), secret });
    return { id, provider, home: accountHome };
  });
  store.saveAccounts(enrollSecondLive ? accounts.slice(0, 1) : accounts);
  const config = {
    listen: { host: "127.0.0.1", port: 0 },
    upstreams: { claude: upstreamOrigin, codex: upstreamOrigin, antigravity: upstreamOrigin },
  };
  writePrivateJson(store.configPath, config);
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: join(home, "tmp"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "share"),
    XDG_CACHE_HOME: join(home, "cache"),
    LANG: "en_US.UTF-8",
    NODE_ENV: "test",
    LOG_LEVEL: "error",
    LOG_TO_FILE: "false",
    AAR_YA_CHECKOUT: checkout,
    AAR_STATE_DIR: store.dir,
    AAR_TEST_PROVIDER: provider,
    ...(codexWebSocket ? { AAR_TEST_CODEX_WEBSOCKET: "1" } : {}),
    AAR_FAKE_CLI: cli,
    CLAUDE_CODE_EXECUTABLE: cli,
    ANTIGRAVITY_ACP_PATH: join(import.meta.dirname, "fake-agy.mjs"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CLAUDE_SESSIONS_DIR: join(home, "claude/projects"),
    CODEX_HOME: join(home, "codex"),
    CODEX_SESSIONS_DIR: join(home, "codex/sessions"),
    YEP_DATA_DIR: data,
    YEP_PROVIDER_HOST_ENABLED: "false",
    VOICE_INPUT: "false",
    ENABLED_PROVIDERS: provider,
    // Poison ambient direct auth. Native routed adapters must override/remove it.
    ANTHROPIC_API_KEY: "synthetic-wrong-direct-key",
    CLAUDE_CODE_OAUTH_TOKEN: "synthetic-wrong-direct-token",
    OPENAI_API_KEY: "synthetic-wrong-direct-key",
    CODEX_ACCESS_TOKEN: "synthetic-wrong-direct-token",
  };
  async function actor(file, loader = false) {
    const child = spawn(
      process.execPath,
      [
        ...(loader ? ["--import", tsx, "--conditions", "source"] : []),
        join(import.meta.dirname, file),
      ],
      {
        env,
        cwd: project,
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    let log = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        log = (log + chunk).slice(-262_144);
      });
    const exited = once(child, "exit");
    child.on("message", (message) => {
      if (message.event === "stop-router-for-failed-launch") {
        void router.stop().then(() => child.send({ event: "router-stopped" }));
      }
    });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await Promise.race([exited, delay(5000, undefined, { ref: false })]);
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await exited;
      output.push(log);
    };
    actors.push({ stop });
    const ready = await Promise.race([
      once(child, "message").then(([message]) => message),
      exited.then(([code]) => {
        throw new Error(`${file} exited ${code}: ${log}`);
      }),
      delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error(`${file} startup timeout: ${log}`);
      }),
    ]);
    return { ...ready, exited, stop, logs: () => log };
  }
  let router, ya;
  async function restartRouter() {
    await router?.stop();
    router = await actor("router-server.mjs");
    config.listen.port = Number(new URL(router.origin).port);
    writePrivateJson(store.configPath, config);
  }
  async function restartYA() {
    await ya?.stop();
    ya = await actor("ya-server.mjs", true);
  }
  /**
   * Stands between YA and the real router's control socket, for conditions
   * the router cannot be asked to produce: a lost reply, a reply describing
   * something this YA cannot use, and the replies of a router from before
   * `binding-transport-v1`. `fault.apply` rewrites the next successful reply
   * on `fault.path`; returning nothing loses that reply after the router has
   * acted on the request.
   *
   * With `route` set, binding replies describe `/<provider><route>` and the
   * inference origin becomes a forwarder that serves only those paths. A
   * client that assembles the router's usual paths gets 404 there.
   */
  async function controlRelay() {
    const directory = join(root, "relay");
    mkdirSync(directory, { mode: 0o700 });
    const relay = {
      socket: join(directory, "control.sock"),
      legacy: false,
      route: undefined,
      fault: undefined,
      requests: [],
      replies: [],
      forwarded: [],
    };
    const routed = (path) => path.replace(`/${provider}`, `/${provider}${relay.route}`);
    const forwarder = http.createServer((request, response) => {
      const prefix = `/${provider}${relay.route}`;
      if (!relay.route || !`${request.url}/`.startsWith(`${prefix}/`)) {
        response.writeHead(404).end();
        return;
      }
      const target = new URL(`/${provider}${request.url.slice(prefix.length)}`, router.origin);
      relay.forwarded.push(`${request.method} ${target.pathname}`);
      const forwarded = http.request(target, { method: request.method, headers: { ...request.headers, host: target.host } }, (reply) => {
        response.writeHead(reply.statusCode, reply.headers);
        reply.on("error", () => response.destroy());
        reply.pipe(response);
      });
      forwarded.on("error", () => response.destroy());
      response.on("close", () => forwarded.destroy());
      request.pipe(forwarded);
    });
    await new Promise((resolve) => forwarder.listen(0, "127.0.0.1", resolve));
    relay.origin = `http://127.0.0.1:${forwarder.address().port}`;
    async function exchange(request, response) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const sent = Buffer.concat(chunks);
      relay.requests.push({ path: request.url, id: sent.length ? JSON.parse(sent.toString()).id : undefined });
      const reply = await new Promise((resolve, reject) => {
        const forwarded = http.request(
          {
            socketPath: router.socket,
            path: request.url,
            method: request.method,
            headers: request.headers,
          },
          resolve,
        );
        forwarded.on("error", reject);
        forwarded.end(sent);
      });
      const parts = [];
      for await (const part of reply) parts.push(part);
      let body = Buffer.concat(parts);
      relayed.push(body.toString());
      if (reply.statusCode === 200) {
        let value = JSON.parse(body.toString());
        if (relay.legacy) {
          if (request.url === "/v1/info")
            value.capabilities = value.capabilities.filter(
              (capability) => capability !== "binding-transport-v1",
            );
          delete value.transport;
        } else if (relay.route) {
          if (request.url === "/v1/info") value.inferenceOrigin = relay.origin;
          if (value.transport)
            value.transport = {
              ...value.transport,
              basePath: routed(value.transport.basePath),
              ...(value.transport.modelCatalogPath ? { modelCatalogPath: routed(value.transport.modelCatalogPath) } : {}),
            };
        }
        if (relay.fault?.path === request.url) {
          const { apply } = relay.fault;
          relay.fault = undefined;
          value = apply(value);
        }
        if (value === undefined) return request.socket.destroy();
        relay.replies.push({ path: request.url, value });
        body = Buffer.from(JSON.stringify(value));
      }
      response.writeHead(reply.statusCode, {
        "content-type": "application/json",
      });
      response.end(body);
    }
    // Either side may go away mid-exchange, as when the fixture stops.
    const server = http.createServer((request, response) => {
      exchange(request, response).catch(() => request.socket.destroy());
    });
    await new Promise((resolve) => server.listen(relay.socket, resolve));
    chmodSync(relay.socket, 0o600);
    actors.push({
      stop: async () => {
        for (const listener of [server, forwarder]) {
          listener.closeAllConnections();
          await new Promise((resolve) => listener.close(resolve));
        }
      },
    });
    return relay;
  }
  async function api(path, body, allowedStatus = 200) {
    const response = await fetch(`${ya.origin}/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-yep-anywhere": "true" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const value = await response.json();
    apiBodies.push(JSON.stringify(value));
    if (allowedStatus !== null)
      assert.equal(
        response.status,
        allowedStatus,
        `${path}: ${JSON.stringify(value)}`,
      );
    return { status: response.status, value };
  }
  const privateState = () => json(join(data, "agent-auth-router/private.json"));
  /**
   * YA admits a new session durably (202), then launches it. Resolves with the
   * running process once the creation binds, or with the creation that did
   * not, so callers can assert that nothing started.
   */
  async function start(body) {
    const requestId = `aar-${randomUUID()}`;
    const projectId = Buffer.from(project).toString("base64url");
    const accepted = await api(`/projects/${projectId}/session-creations`, { sandboxLevel: "none", ...body, requestId }, null);
    if (accepted.status !== 202) return { started: false, status: accepted.status, value: accepted.value };
    const settled = await eventually(async () => {
      const receipt = (await api(`/session-creations/${requestId}`)).value;
      return ["bound", "failed", "uncertain", "deleted"].includes(receipt.creation.state) && receipt;
    }, "session creation settles");
    if (settled.creation.state !== "bound") return { started: false, status: accepted.status, value: settled };
    const process = await eventually(async () =>
      (await api("/processes")).value.processes.find((p) => p.sessionId === settled.sessionId), "created session has a process");
    return { started: true, status: accepted.status, value: { ...settled, processId: process.id } };
  }
  const controlState = () => json(join(store.dir, "control.json"));
  await restartRouter();
  await restartYA();
  return {
    root,
    home,
    data,
    project,
    store,
    accounts,
    credentials,
    setAccountQuota: (id, used) => {
      const account = accounts.find(a => a.id === id);
      writeFileSync(join(account.home, "quota-used.json"), JSON.stringify(used));
      accountQuota.set(`Bearer synthetic-${provider}-${id}-access`, used);
    },
    setQuota: (used) => {
      accountQuota.clear();
      for (const account of accounts) { writeFileSync(join(account.home, "quota-used.json"), JSON.stringify(used)); }
      // Claude responses use the fixture's shared value; both accounts are changed.
      quotaUsed = used;
    },
    output,
    apiBodies,
    upstreamRequests,
    upstreamWebSockets,
    abandoned: () => abandoned,
    restartRouter,
    restartYA,
    controlRelay,
    api,
    start,
    sessionMetadata: () => sessionMetadata(data),
    owner: (operation, body) => ownerRequest(store, operation, body),
    connect: async (...args) => {
      const response = await api("/agent-auth-router/connect", ...args);
      if (response.status === 200 && directGrants) {
        const overview = await ownerRequest(store, "overview");
        const integration = overview.integrations.findLast(i => !i.revoked);
        await ownerRequest(store, "grants/save", { id: integration.id, revision: integration.revision, poolIds: integration.poolIds, accountIds: accounts.map(a => a.id) });
      }
      return response;
    },
    privateState,
    controlState,
    router: () => router,
    ya: () => ya,
    launches: () => rows(join(home, "launches.jsonl")),
    native: () => rows(join(home, "native.jsonl")),
  };
}

test("codex: YA negotiates WebSockets and AAR gracefully closes the idle connection", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, "codex", { codexWebSocket: true });
  const relay = await f.controlRelay();
  await f.connect({ socketPath: relay.socket });
  const message = "over-websocket";
  const created = await f.start({
    provider: "codex",
    model: "synthetic-model",
    routerAccountId: "selected",
    message,
  });
  assert.ok(created.started, JSON.stringify(created.value));
  const info = relay.replies.find(({ path }) => path === "/v1/info").value;
  assert.ok(info.capabilities.includes("codex-websocket-v1"));
  assert.ok(info.capabilities.includes("binding-transport-v1"));
  const commit = relay.replies.find(({ path }) => path === "/v1/bindings/commit").value;
  assert.equal(commit.state, "committed");
  assert.deepEqual(commit.transport, {
    kind: "http-gateway-v1",
    basePath: "/codex",
    authMethods: ["bearer"],
    modelCatalogPath: "/codex/models",
    supportsWebsockets: true,
  });

  const spawn = await eventually(() => f.native().find((row) => row.event === "spawn"),
    "YA launches the native Codex peer");
  assert.equal(spawn.supportsWebsockets, true, "YA passed -c model_providers.aar.supports_websockets=true");
  assert.equal(spawn.baseUrl, `${f.router().origin}/codex`);
  const allocation = f.privateState().allocations[commit.id];
  assert.equal(spawn.tokenHash, hash(allocation.token));

  const upstream = await eventually(() => {
    const [connection] = f.upstreamWebSockets;
    return connection?.messages.length && connection;
  }, "mock upstream receives a Codex WebSocket turn");
  assert.equal(f.upstreamWebSockets.length, 1);
  assert.equal(upstream.request.url, "/backend-api/codex/responses");
  assert.equal(upstream.request.headers.authorization, "Bearer synthetic-codex-selected-access");
  assert.equal(upstream.request.headers["chatgpt-account-id"], "synthetic-selected");
  assert.deepEqual(upstream.messages, [{ type: "response.create", model: "synthetic-model", input: message }]);
  const upgrade = f.native().find((row) => row.event === "ws-upgrade");
  assert.deepEqual(upgrade, {
    provider: "codex",
    event: "ws-upgrade",
    path: "/codex/responses",
    status: 101,
    maxMessageBytes: String(DEFAULT_LIMITS.maxBodyBytes),
  });
  assert.equal((await f.owner("overview")).activeRequests, 1, "the running WS turn holds one active slot");

  const responseText = `ROUTER:${message}`;
  upstream.peer.send(JSON.stringify({ type: "response.output_text.delta", delta: responseText }));
  upstream.peer.send(JSON.stringify({ type: "response.completed", response: { id: "resp_fixture" } }));
  const { processId, sessionId } = created.value;
  await eventually(async () =>
    (await f.api("/processes")).value.processes.some((p) => p.id === processId && p.state === "idle"),
  "YA finishes the WebSocket turn");
  const detail = await f.api(`/projects/${Buffer.from(f.project).toString("base64url")}/sessions/${sessionId}`);
  assert.ok(JSON.stringify(detail.value).includes(responseText), "YA reads the routed WS response");
  assert.equal(f.sessionMetadata().sessions[sessionId].routerBinding.id, commit.id);
  assert.equal(upstream.peer.readyState, upstream.peer.OPEN);
  assert.equal(f.native().some((row) => row.event === "ws-close"), false);
  assert.equal(f.native().some((row) => row.event === "inference"), false, "the CLI used its WS transport");
  assert.equal((await f.owner("overview")).activeRequests, 0, "the open, idle WS holds no active slot");

  // The router fixture handles SIGTERM with close(false). Check the exit status
  // so the actor's forced cleanup fallback cannot make a hung drain pass.
  await f.router().stop();
  assert.deepEqual(await f.router().exited, [0, null], "graceful router shutdown completes");
  const closed = await eventually(() => f.native().find((row) => row.event === "ws-close"),
    "the still-running CLI sees the router's close");
  assert.deepEqual([closed.code, closed.wasClean], [1001, true]);
  assert.deepEqual(await eventually(() => upstream.close, "the upstream sees the router's close"),
    { code: 1001, wasClean: true });
});

for (const provider of ["codex", "claude"]) {
  test(`${provider}: real YA and AAR preserve the manual route lifecycle`, {
    timeout: 180_000,
  }, async (t) => {
    const f = await fixture(t, provider);
    const projectId = Buffer.from(f.project).toString("base64url");
    const launch = (message, extra = {}) =>
      f.start({
        provider,
        model: "synthetic-model",
        routerAccountId: "selected",
        message,
        ...extra,
      });
    await f.connect({
      socketPath: f.router().socket,
    });
    const healthy = (await f.api("/agent-auth-router/recovery")).value;
    assert.equal(healthy.state, "connected");
    assert.equal(healthy.reachable, true);
    assert.equal(healthy.pendingCancellations, 0);
    assert.equal(healthy.accounts.length, 2);
    assert.deepEqual(
      (await f.api("/agent-auth-router/accounts")).value.accounts.map(
        (a) => a.id,
      ),
      ["selected", "other"],
    );
    assert.equal(
      (await f.api("/agent-auth-router/accounts/selected/catalog")).value
        .models[0].id,
      "synthetic-model",
    );
    const first = await launch("first", { thinking: "on:high" });
    assert.ok(first.started, JSON.stringify(first.value));
    const created = first.value;
    t.diagnostic(`created ${provider}`);
    const idle = async () =>
      eventually(async () => {
        const { processes } = (await f.api("/processes")).value;
        return processes.find(
          (p) => p.id === created.processId && p.state === "idle",
        );
      }, `${provider} first turn completes`);
    const processInfo = await idle();
    assert.equal(f.launches()[0].effort, "high");
    assert.equal(f.native().find(row => row.event === (provider === "claude" ? "spawn" : "turn/start"))?.effort, "high", "explicit effort reaches native CLI");
    const sessionId = processInfo.sessionId;
    assert.equal(sessionId, created.sessionId);
    assert.equal(
      f.launches()[0].metadataId,
      sessionId,
      "The routed session keeps YA's minted id",
    );
    const allocation = Object.values(f.privateState().allocations)[0];
    assert.equal(f.controlState().bindings[0].id, allocation.id);
    assert.equal(
      f.controlState().bindings[0].tokenHash,
      hash(allocation.token),
    );
    assert.equal(f.controlState().bindings[0].state, "committed");
    assert.equal(f.controlState().bindings[0].accountId, "selected");
    await f.api(`/sessions/${sessionId}/messages`, { message: "second" });
    await eventually(
      () =>
        f.upstreamRequests.filter((r) => r.body.includes('"input"')).length ===
        2,
      "continuation reaches AAR",
    );
    await idle();
    t.diagnostic(`continued ${provider}`);
    const detailPath = `/projects/${projectId}/sessions/${sessionId}`;
    assert.ok(
      JSON.stringify((await f.api(detailPath)).value).includes("ROUTER:second"),
      "YA reads the routed assistant response",
    );
    const metadata = f.sessionMetadata();
    assert.equal(metadata.sessions[sessionId].routerBinding.id, allocation.id);
    await f.api(`/processes/${created.processId}/abort`, {});
    await f.router().stop();
    await f.restartYA();
    const offline = (await f.api("/agent-auth-router/recovery")).value;
    assert.equal(
      offline.state,
      "connected",
      "An outage does not erase the pairing",
    );
    assert.equal(offline.reachable, false);
    assert.equal(offline.issue.code, "unavailable");
    const beforeOutage = {
      launches: f.launches().length,
      requests: f.upstreamRequests.length,
    };
    assert.ok(
      (
        await f.api(
          `${detailPath}/resume`,
          { message: "offline", provider },
          null,
        )
      ).status >= 400,
    );
    assert.equal(
      f.launches().length,
      beforeOutage.launches,
      "Unavailable AAR must not fall back to direct auth",
    );
    assert.equal(f.upstreamRequests.length, beforeOutage.requests);
    await f.restartRouter();
    f.store.saveAccounts(
      f.accounts.map((a) => ({ ...a, enabled: a.id !== "selected" })),
    );
    assert.equal(
      (await f.api("/agent-auth-router/recovery")).value.accounts.find(
        (a) => a.id === "selected",
      ).enabled,
      false,
    );
    assert.ok(
      (
        await f.api(
          `${detailPath}/resume`,
          { message: "disabled", provider },
          null,
        )
      ).status >= 400,
    );
    assert.equal(
      f.launches().length,
      beforeOutage.launches,
      "Disabled pin must not select another account",
    );
    assert.equal(f.upstreamRequests.length, beforeOutage.requests);
    f.store.saveAccounts(f.accounts);
    const resumed = (
      await f.api(`${detailPath}/resume`, { message: "third", provider })
    ).value;
    await eventually(
      () =>
        f.upstreamRequests.filter((r) => r.body.includes('"input"')).length ===
        3,
      "resume reaches AAR",
    );
    assert.equal(f.launches().at(-1).effort, "high", "resume retains selected effort");
    assert.equal(f.native().filter(row => row.event === (provider === "claude" ? "spawn" : "turn/start")).at(-1)?.effort, "high");
    const idleProcess = (id) =>
      eventually(
        async () =>
          (await f.api("/processes")).value.processes.find(
            (p) => p.id === id && p.state === "idle",
          ),
        "resumed turn completes",
      );
    await idleProcess(resumed.processId);
    assert.equal(
      f.controlState().bindings.length,
      1,
      "Restart/resume cannot allocate a new pin",
    );
    assert.equal(f.controlState().bindings[0].id, allocation.id);
    // YA's session id is canonical; resume passes the provider's native id,
    // which only Claude shares with it.
    const nativeId = f.native().find((r) => r.event === "inference").sessionId;
    if (provider === "claude") assert.equal(nativeId, sessionId);
    assert.equal(f.launches().at(-1).resume, nativeId);
    assert.ok(
      f
        .native()
        .filter((r) => r.event === "spawn")
        .every((r) => r.tokenHash === hash(allocation.token)),
      "Native restart retains the inference credential",
    );
    assert.ok(
      JSON.stringify((await f.api(detailPath)).value).includes("ROUTER:third"),
    );
    t.diagnostic(`restarted and resumed ${provider}`);

    // An unfinished upstream response must stream before completion and close
    // when YA interrupts the turn. The committed account pin remains usable.
    const deltas = f.native().filter((r) => r.event === "delta").length;
    await f.api(`/sessions/${sessionId}/messages`, { message: "hold" });
    await eventually(
      () => f.native().filter((r) => r.event === "delta").length > deltas,
      "partial response reaches native adapter before upstream finishes",
    );
    await f.api(`/processes/${resumed.processId}/interrupt`, {});
    await eventually(
      () => f.abandoned() === 1,
      "cancelled stream closes upstream",
    );
    await idleProcess(resumed.processId);
    assert.equal(f.controlState().bindings[0].state, "committed");
    await f.api(`/sessions/${sessionId}/messages`, { message: "after-cancel" });
    await eventually(
      () => f.upstreamRequests.some((r) => r.body.includes('"after-cancel"')),
      "next turn reuses the pin",
    );
    await idleProcess(resumed.processId);

    // A launch failure after allocation must durably revoke its separate token.
    writeFileSync(join(f.home, "fail-next-launch"), "synthetic");
    const failed = await launch("fail");
    assert.equal(failed.started, false, "Injected native failure is reported");
    const cancelled = f
      .controlState()
      .bindings.find((b) => b.id !== allocation.id);
    assert.equal(cancelled.state, "cancelled");
    const privateCancelled = f.privateState().allocations[cancelled.id];
    assert.equal(privateCancelled.cancelled, true);
    assert.equal(privateCancelled.cancellationAcknowledged, true);
    const infer = (token) =>
      fetch(
        `${f.router().origin}/${provider}${provider === "claude" ? "/v1/messages" : "/responses"}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: "{}",
        },
      );
    assert.equal((await infer(privateCancelled.token)).status, 401);

    const count = f.upstreamRequests.length;
    await f.api("/agent-auth-router/disconnect", {});
    assert.equal((await infer(allocation.token)).status, 401);
    await f.api(`/sessions/${sessionId}/messages`, {
      message: "revoked-worker",
    });
    await eventually(
      () => f.native().some((r) => r.event === "inference" && r.status === 401),
      "already-running native worker loses inference access",
    );
    await idleProcess(resumed.processId);
    assert.equal(
      f.upstreamRequests.length,
      count,
      "Revocation never reaches an upstream account",
    );
    await f.api(`/processes/${resumed.processId}/abort`, {});
    await f.restartRouter();
    await f.restartYA();
    assert.equal(
      (await infer(allocation.token)).status,
      401,
      "Revocation survives restart",
    );
    const launches = f.launches().length;
    const refused = await f.api(
      `${detailPath}/resume`,
      { message: "no-fallback", provider },
      null,
    );
    assert.ok(refused.status >= 400);
    assert.equal(
      f.launches().length,
      launches,
      "Revoked session cannot start a direct provider",
    );
    assert.equal(f.upstreamRequests.length, count);
    for (const request of f.upstreamRequests) {
      assert.equal(
        request.authorization,
        `Bearer ${f.credentials[0].secret}`,
        "Only the pinned provider credential reaches upstream",
      );
      if (provider === "codex")
        assert.equal(request.account, "synthetic-selected");
    }
    assert.equal(
      statSync(join(f.data, "agent-auth-router/private.json")).mode & 0o777,
      0o600,
    );
    assert.equal(
      statSync(join(f.data, "agent-auth-router")).mode & 0o777,
      0o700,
    );
    assert.equal(existsSync(join(f.home, "codex/auth.json")), false);
    assert.equal(existsSync(join(f.home, "claude/.credentials.json")), false);
  });

  test(`${provider}: pending disconnect survives YA restart and revokes the old pin`, {
    timeout: 90_000,
  }, async (t) => {
    const f = await fixture(t, provider);
    const projectId = Buffer.from(f.project).toString("base64url");
    await f.connect({
      socketPath: f.router().socket,
    });
    const created = (
      await f.start({
        provider,
        model: "synthetic-model",
        routerAccountId: "selected",
        message: "before-outage",
      })
    ).value;
    const info = await eventually(
      async () =>
        (await f.api("/processes")).value.processes.find(
          (p) => p.id === created.processId && p.state === "idle",
        ),
      "first turn completes",
    );
    const allocation = Object.values(f.privateState().allocations)[0];
    await f.api(`/processes/${created.processId}/abort`, {});
    await f.router().stop();
    assert.equal(
      (await f.api("/agent-auth-router/disconnect", {}, null)).status,
      409,
    );
    assert.equal(f.privateState().connection.state, "revocation-pending");
    await f.restartYA();
    assert.equal(
      (await f.api("/agent-auth-router")).value.state,
      "revocation-pending",
    );
    await f.restartRouter();
    const pending = (await f.api("/agent-auth-router/recovery")).value;
    assert.equal(pending.state, "revocation-pending");
    assert.equal(
      pending.reachable,
      true,
      "Reachability alone never claims revocation acknowledgement",
    );
    const launches = f.launches().length,
      requests = f.upstreamRequests.length;
    assert.equal(
      (
        await f.connect({ socketPath: f.router().socket },
          null,
        )
      ).status,
      409,
      "Pending revocation cannot be replaced by a new pairing",
    );
    assert.ok(
      (
        await f.api(
          `/projects/${projectId}/sessions/${info.sessionId}/resume`,
          { provider, message: "no-fallback" },
          null,
        )
      ).status >= 400,
    );
    assert.equal(f.launches().length, launches);
    assert.equal(f.upstreamRequests.length, requests);
    await f.api("/agent-auth-router/disconnect", {});
    assert.equal(f.privateState().connection.state, "disconnected");
    const response = await fetch(
      `${f.router().origin}/${provider}${provider === "claude" ? "/v1/messages" : "/responses"}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${allocation.token}` },
        body: "{}",
      },
    );
    assert.equal(response.status, 401);
    await response.body.cancel();
    assert.equal(f.upstreamRequests.length, requests);
    await f.connect({
      socketPath: f.router().socket,
    });
    assert.ok(
      (
        await f.api(
          `/projects/${projectId}/sessions/${info.sessionId}/resume`,
          { provider, message: "different-pairing" },
          null,
        )
      ).status >= 400,
    );
    assert.equal(
      f.launches().length,
      launches,
      "A new pairing cannot adopt an old session's account pin",
    );
  });

  test(`${provider}: failed-launch cancellation retries durably after control recovers`, {
    timeout: 90_000,
  }, async (t) => {
    const f = await fixture(t, provider);
    const body = {
      provider,
      model: "synthetic-model",
      routerAccountId: "selected",
      message: "fixture",
    };
    await f.connect({
      socketPath: f.router().socket,
    });
    writeFileSync(join(f.home, "fail-next-launch"), "offline");
    assert.equal((await f.start(body)).started, false);
    const allocation = Object.values(f.privateState().allocations)[0];
    assert.equal(allocation.cancelled, true);
    assert.notEqual(allocation.cancellationAcknowledged, true);
    assert.equal(
      f.controlState().bindings[0].state,
      "committed",
      "No claim of revocation while AAR is unreachable",
    );
    assert.equal(
      f.native().length,
      0,
      "Injected launch failure precedes native startup",
    );
    await f.restartRouter();
    await f.restartYA();
    // Cancellation must remain possible even if the account has since been disabled.
    f.store.saveAccounts(
      f.accounts.map((a) => ({ ...a, enabled: a.id !== "selected" })),
    );
    const beforeRetry = (await f.api("/agent-auth-router/recovery")).value;
    assert.equal(beforeRetry.pendingCancellations, 1);
    assert.equal(
      f.controlState().bindings[0].state,
      "committed",
      "Reading status cannot retry cleanup",
    );
    await f.api("/agent-auth-router/retry-cancellations", {});
    assert.equal(
      (await f.api("/agent-auth-router/recovery")).value.pendingCancellations,
      0,
    );
    assert.equal(
      f.privateState().allocations[allocation.id].cancellationAcknowledged,
      true,
    );
    assert.equal(
      f.controlState().bindings.find((b) => b.id === allocation.id).state,
      "cancelled",
    );
    assert.equal(f.native().length, 0);
    assert.equal(
      f.launches().length,
      1,
      "Explicit cleanup starts no provider",
    );
    assert.equal(
      Object.keys(f.privateState().allocations).length,
      1,
      "Explicit cleanup allocates no new session",
    );
    const response = await fetch(
      `${f.router().origin}/${provider}${provider === "claude" ? "/v1/messages" : "/responses"}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${allocation.token}` },
        body: "{}",
      },
    );
    assert.equal(response.status, 401);
    await response.body.cancel();
    f.store.saveAccounts(f.accounts);
    const created = (await f.start(body)).value;
    await eventually(
      async () =>
        (await f.api("/processes")).value.processes.find(
          (p) => p.id === created.processId && p.state === "idle",
        ),
      "new launch succeeds after reconciliation",
    );
    assert.equal(
      f.controlState().bindings.filter((b) => b.state === "committed").length,
      1,
    );
    assert.equal(
      f.upstreamRequests.filter((r) => r.body.includes('"input"')).length,
      1,
      "Only the recovered new launch reaches inference",
    );
  });
}


for (const provider of ["codex", "claude"]) {
  test(`${provider}: pools expose quotas, rotate fresh starts and preserve resumed pins`, { timeout: 180_000 }, async t => {
    const f = await fixture(t, provider, { directGrants: false, enrollSecondLive: true });
    await f.connect({ socketPath: f.router().socket });
    assert.deepEqual((await f.api("/agent-auth-router/accounts")).value.accounts, []);
    const pool = { id: randomUUID(), name: "Personal", provider, policy: "round-robin", accountIds: ["selected", "other"], revision: 0 };
    await f.api("/agent-auth-router/pools/save", pool, 409); // YA normalizes router operation failures to 409.
    await f.owner("pools/save", { ...pool, accountIds: ["selected"] });
    const integration = (await f.owner("overview")).integrations.find(i => !i.revoked);
    await f.owner("grants/save", { id: integration.id, revision: integration.revision, poolIds: [pool.id] });
    await f.owner("accounts/add", { id: "other", provider, helper: "none" });
    assert.deepEqual((await f.api("/agent-auth-router/accounts")).value.accounts.map(a => a.id), ["selected"], "live enrollment alone does not widen grants");
    await f.owner("pools/save", { ...pool, revision: 1 });
    assert.deepEqual((await f.api("/agent-auth-router/accounts")).value.accounts.map(a => a.id), ["selected", "other"], "existing pool grant follows membership without restart or re-pair");
    const overview = () => f.api("/agent-auth-router/overview", { poolId: pool.id, model: "synthetic-model" });
    const before = f.upstreamRequests.length;
    assert.equal((await overview()).value.selection.decisions[0].reason, "catalog-unknown");
    assert.equal(f.upstreamRequests.length, before, "Reading the overview is passive");
    for (const accountId of pool.accountIds) await f.api("/agent-auth-router/overview/refresh", { accountId });
    assert.deepEqual((await overview()).value.selection.decisions.map(d => d.reason), ["eligible", "eligible"]);
    assert.equal((await overview()).value.accounts[0].windows[0].remainingPercent, 75);
    const launch = message => f.start({ message, provider, model: "synthetic-model", routerPoolId: pool.id, routerPolicy: "round-robin", mode: "bypassPermissions" });
    const starts = await Promise.all([launch("pool-one"), launch("pool-two")]);
    const sessions = [];
    for (const start of starts) {
      const idle = await eventually(async () => (await f.api("/processes")).value.processes.find(p => p.id === start.value.processId && p.state === "idle"), "pooled native turn finishes");
      sessions.push(idle.sessionId);
    }
    const pins = Object.values(f.privateState().allocations);
    assert.deepEqual(new Set(pins.map(p => p.accountId)), new Set(["selected", "other"]));
    assert.ok(pins.every(p => p.poolId === pool.id));
    const originalPins = pins.map(p => ({ id: p.id, accountId: p.accountId, token: p.token }));
    for (const start of starts) await f.api(`/processes/${start.value.processId}/abort`, {});
    await f.restartYA(); await f.restartRouter();
    await f.owner("pools/save", { ...pool, revision: 2, policy: "manual" });
    await f.api(`/projects/${Buffer.from(f.project).toString("base64url")}/sessions/${sessions[0]}/resume`, { message: "pool-resume", provider, model: "synthetic-model" });
    await eventually(() => f.upstreamRequests.some(r => r.body.includes("pool-resume")), "resume preserves the original pool pin without fresh quota or re-selection");
    assert.deepEqual(Object.values(f.privateState().allocations).map(p => ({ id: p.id, accountId: p.accountId, token: p.token })), originalPins);
    f.setQuota(100);
    for (const accountId of pool.accountIds) await f.api("/agent-auth-router/overview/refresh", { accountId });
    assert.ok((await overview()).value.selection.decisions.every(d => d.reason === "exhausted"));
    const launches = f.launches().length;
    assert.equal((await f.start({ message: "must-not-start", provider, model: "synthetic-model", routerPoolId: pool.id, routerPolicy: "round-robin" })).started, false);
    assert.equal(f.launches().length, launches);
    await f.owner("pools/remove", { id: pool.id, revision: 3 });
    const response = await fetch(`${f.router().origin}/${provider}${provider === "claude" ? "/v1/messages" : "/responses"}`, { method: "POST", headers: { authorization: `Bearer ${pins[0].token}` }, body: "{}" });
    assert.equal(response.status, 401, "Pool deletion revokes every derived pin");
  });
}


for (const provider of ["claude", "codex"]) {
  test(`${provider}: Most remaining discovers accounts, admits and retains its pin after restart`, { timeout: 180_000 }, async t => {
    const f = await fixture(t, provider);
    await f.connect({ socketPath: f.router().socket });
    f.setAccountQuota("selected", 90);
    f.setAccountQuota("other", 30);
    const pool = { id: randomUUID(), name: "Headroom", provider, policy: "most-remaining", accountIds: ["selected", "other"], revision: 0 };
    await f.owner("pools/save", pool);
    const integration = (await f.owner("overview")).integrations.find(i => !i.revoked);
    await f.owner("grants/save", { id: integration.id, revision: integration.revision, poolIds: [pool.id] });
    const overview = await f.api("/agent-auth-router/overview", { poolId: pool.id, model: "synthetic-model" });
    assert.ok(overview.value.supportedPolicies.includes("most-remaining"));
    assert.equal(overview.value.selection.decisions[0].reason, "catalog-unknown");
    assert.ok(overview.value.accounts.every(a => a.quota === null), "the initial overview is passive");
    const discovered = await f.api("/agent-auth-router/selection", { provider });
    assert.equal(discovered.status, 200);
    assert.equal(discovered.value.pools[0].id, pool.id);
    assert.ok(discovered.value.accounts.every(a => a.models[0].supportedReasoningEfforts.some(e => e.reasoningEffort === (provider === "codex" ? "ultra" : "max"))));
    if (provider === "claude") {
      assert.deepEqual(discovered.value.accounts.map(a => a.quota.windows[0].remainingPercent), [10, 70], "Claude CLI discovery records its usage probe's quota");
      assert.ok(discovered.value.accounts.every(a => Array.isArray(a.cliModels) && a.cliModelsAt), "Claude discovery records CLI model rows and their timestamp");
    } else {
      assert.ok(discovered.value.accounts.every(a => a.quota === null), "Codex catalog discovery does not read quotas");
    }
    const start = await f.start({ message: "most-remaining", provider, model: "synthetic-model", routerPoolId: pool.id, thinking: "on:max", mode: "bypassPermissions" });
    const idle = await eventually(async () => (await f.api("/processes")).value.processes.find(p => p.id === start.value.processId && p.state === "idle"), "Most remaining native turn finishes");
    const allocation = Object.values(f.privateState().allocations)[0];
    assert.equal(allocation.thinking, "on:max");
    assert.equal(f.native().find(row => row.event === (provider === "claude" ? "spawn" : "turn/start"))?.effort, provider === "codex" ? "ultra" : "max", "pool thinking uses the selected account catalog");
    assert.equal(allocation.accountId, "other");
    const registry = JSON.parse(readFileSync(join(f.store.dir, "control.json"), "utf8"));
    const binding = registry.bindings.find(b => b.id === allocation.id);
    assert.equal(binding.policy, "most-remaining");
    assert.equal(binding.selectionEvidence.headroomPercent, 60);
    assert.match(binding.reason, /60%/);
    await f.api(`/processes/${start.value.processId}/abort`, {});
    await f.restartYA(); await f.restartRouter();
    f.setAccountQuota("other", 99);
    f.setAccountQuota("selected", 0);
    await f.api(`/projects/${Buffer.from(f.project).toString("base64url")}/sessions/${idle.sessionId}/resume`, { message: "headroom-resume", provider, model: "synthetic-model" });
    await eventually(() => f.upstreamRequests.some(r => r.body.includes("headroom-resume")), "resume keeps its original account");
    assert.equal(Object.values(f.privateState().allocations)[0].accountId, "other");
    assert.equal(Object.values(f.privateState().allocations)[0].token, allocation.token);
  });
}

// Binding transport: docs/control.md. The relay supplies the router conditions
// current sources cannot: an older router's replies, a route other than the
// usual one, unusable descriptions and a lost reply.
for (const provider of ["codex", "claude"]) {
  test(`${provider}: YA launches from the transport the router describes, and refuses one it cannot use`, { timeout: 120_000 }, async (t) => {
    const f = await fixture(t, provider);
    const relay = await f.controlRelay();
    const launch = (message) => f.start({ provider, model: "synthetic-model", routerAccountId: "selected", message });
    const spawns = () => f.native().filter((row) => row.event === "spawn");
    const inferences = () => f.upstreamRequests.filter((r) => r.body.includes('"input"')).length;
    const binding = (id) => f.controlState().bindings.find((b) => b.id === id);
    const reply = (path) => relay.replies.findLast((r) => r.path === path)?.value;
    const infer = async (token) => {
      const response = await fetch(`${f.router().origin}/${provider}${provider === "claude" ? "/v1/messages" : "/responses"}`,
        { method: "POST", headers: { authorization: `Bearer ${token}`, connection: "close" }, body: JSON.stringify({ input: "probe" }) });
      await response.text(); // A stream left open would hold the router's shutdown.
      return response.status;
    };
    let sessionId;
    const detail = () => `/projects/${Buffer.from(f.project).toString("base64url")}/sessions/${sessionId}`;
    const turnEnds = async (message) => {
      await eventually(() => f.upstreamRequests.some((r) => r.body.includes(message)), `${message} reaches upstream`);
      const idle = await eventually(async () =>
        (await f.api("/processes")).value.processes.find((p) => p.sessionId === sessionId && p.state === "idle"), `${message} completes`);
      await f.api(`/processes/${idle.id}/abort`, {});
    };

    // The replies of a router from before the capability: YA assembles the usual route itself.
    relay.legacy = true;
    await f.connect({ socketPath: relay.socket });
    const first = await launch("before-description");
    assert.ok(first.started, JSON.stringify(first.value));
    sessionId = first.value.sessionId;
    await turnEnds("before-description");
    const allocation = Object.values(f.privateState().allocations)[0];
    assert.ok(!reply("/v1/info").capabilities.includes("binding-transport-v1") && !("transport" in reply("/v1/bindings/commit")));
    assert.deepEqual(
      [spawns()[0].baseUrl, spawns()[0].modelCatalogUrl],
      [`${f.router().origin}/${provider}`, provider === "codex" ? `${f.router().origin}/codex/models` : undefined],
    );

    // The router now describes the transport, on a route YA could not have
    // assembled. The session resumes on its pin and its turn completes there.
    relay.legacy = false;
    relay.route = "/described";
    await f.api(`${detail()}/resume`, { provider, message: "after-description" });
    await turnEnds("after-description");
    assert.ok(reply("/v1/info").capabilities.includes("binding-transport-v1"));
    assert.deepEqual(reply("/v1/bindings/commit").transport, provider === "claude"
      ? { kind: "http-gateway-v1", basePath: "/claude/described", authMethods: ["bearer", "aar-gateway-header"], modelCatalogPath: "/claude/described/v1/models" }
      : { kind: "http-gateway-v1", basePath: "/codex/described", authMethods: ["bearer"], modelCatalogPath: "/codex/described/models", supportsWebsockets: true },
      "The router's own description, moved onto the relay's route");
    assert.deepEqual(
      [spawns()[1].baseUrl, spawns()[1].modelCatalogUrl, spawns()[1].tokenHash],
      // Codex is told where to discover models; YA gives Claude no catalog URL.
      [`${relay.origin}/${provider}/described`, provider === "codex" ? `${relay.origin}/codex/described/models` : undefined, hash(allocation.token)],
    );

    // Unusable descriptions end a new session before any provider starts.
    const refused = async (message, fault, expected) => {
      const before = { launches: f.launches().length, inferences: inferences(), ids: Object.keys(f.privateState().allocations) };
      relay.requests.length = relay.replies.length = 0;
      relay.fault = fault;
      const { started, value } = await launch(message);
      assert.equal(started, false);
      assert.deepEqual([value.creation.state, value.creation.delivery, value.creation.failure], ["failed", "not-admitted", "router-refused"]);
      assert.match(value.creation.failureDetail, expected);
      assert.deepEqual([f.launches().length, inferences()], [before.launches, before.inferences], "Nothing starts or is sent");
      const fresh = Object.values(f.privateState().allocations).filter((a) => !before.ids.includes(a.id));
      assert.equal(fresh.length, 1);
      assert.equal(binding(fresh[0].id).state, "cancelled", "The router holds no usable reservation for the refused session");
      return fresh[0];
    };
    const newer = await refused("newer-router", { path: "/v1/bindings/prepare", apply: (v) => ({ ...v, transport: { ...v.transport, kind: "local-http-v1" } }) },
      /cannot use\. Update Yep Anywhere, then retry\.$/);
    assert.deepEqual(relay.requests.filter((r) => r.id === newer.id).map((r) => r.path), ["/v1/bindings/prepare", "/v1/bindings/cancel"],
      "A transport YA predates is refused without a commit");
    // Only the provider segment is wrong: the catalog still lies below the base.
    const misrouted = await refused("misrouted", { path: "/v1/bindings/commit", apply: (v) => ({ ...v, transport: {
      ...v.transport, basePath: "/dashboard", modelCatalogPath: "/dashboard/models" } }) },
      /^The router returned an invalid binding or inference transport/);
    assert.equal(await infer(misrouted.token), 401, "The token committed before the refusal cannot infer");
    assert.equal(await infer(allocation.token), 200, "A committed token can");

    // The router applies a commit to this already committed pin and its reply
    // never arrives. Nothing starts, and the retry runs on the same pin.
    relay.fault = { path: "/v1/bindings/commit", apply: () => undefined };
    const lost = await f.api(`${detail()}/resume`, { provider, message: "lost-reply" }, null);
    assert.equal(lost.status, 409);
    assert.match(lost.value.error, /^Router unavailable\. .* This session will keep its pinned account\.$/);
    assert.equal(relay.fault, undefined, "The commit reached the router");
    assert.equal(spawns().length, 2, "A launch without its commit reply starts no provider");
    assert.equal(f.privateState().allocations[allocation.id].cancelled, undefined);
    await f.api(`${detail()}/resume`, { provider, message: "after-lost-reply" });
    await turnEnds("after-lost-reply");
    assert.equal(spawns()[2].tokenHash, hash(allocation.token));
    assert.deepEqual([binding(allocation.id).state, binding(allocation.id).tokenHash], ["committed", hash(allocation.token)]);
    assert.equal(f.sessionMetadata().sessions[sessionId].routerBinding.id, allocation.id);
    assert.equal((await f.api("/agent-auth-router/recovery")).value.pendingCancellations, 0);
  });
}

// `agy` must not hold the binding token, so YA starts it against a loopback
// proxy that does. The proxy has no list of Cloud Code calls: it forwards
// below the route the router describes, and the router refuses the rest.
test("antigravity: off until the owner opts in, then YA's loopback proxy carries agy through the described route until disconnect", { timeout: 120_000 }, async (t) => {
  const f = await fixture(t, "antigravity");
  const relay = await f.controlRelay();
  // Served by a forwarder that answers 404 anywhere else, the usual /antigravity included.
  relay.route = "/described";
  await f.connect({ socketPath: relay.socket });
  const routing = (enabled) => f.owner("settings/experimental-providers", { provider: "antigravity", enabled });
  const turnedOff = "Antigravity routing is turned off in AAR. The router owner can turn it on in AAR Settings; then retry. Routed sessions keep their pins.";
  const early = await f.start({ provider: "antigravity", model: "synthetic-model", routerAccountId: "selected", message: "before-opt-in" });
  const refusedStart = (start) => [start.started, start.value.creation?.delivery, start.value.creation?.failure, start.value.creation?.failureDetail];
  assert.deepEqual(refusedStart(early), [false, "not-admitted", "router-refused", turnedOff], "The experimental provider is off until the router owner turns it on, and YA says so");
  assert.equal(f.native().length, 0, "A refused launch starts no agy");
  await routing(true);
  const created = await f.start({ provider: "antigravity", model: "synthetic-model", routerAccountId: "selected", message: "through-the-bridge" });
  assert.ok(created.started, JSON.stringify(created.value));
  const turns = () => f.native().filter((row) => row.event === "turn");
  await eventually(() => turns().length === 1, "agy's first turn ends");
  assert.deepEqual([turns()[0].status, turns()[0].text], [200, "ROUTER:through-the-bridge"], "The reply comes back through the proxy and the described route");
  const sent = f.upstreamRequests.filter((r) => r.body.includes("through-the-bridge"));
  assert.deepEqual(sent.map((r) => [r.url, r.authorization]), [["/v1internal:streamGenerateContent?alt=sse", "Bearer synthetic-antigravity-selected-access"]],
    "Only AAR substitutes the enrolled login");
  const committed = relay.replies.findLast((r) => r.path === "/v1/bindings/commit").value;
  assert.deepEqual([committed.provider, committed.state, committed.transport],
    ["antigravity", "committed", { kind: "http-gateway-v1", basePath: "/antigravity/described", authMethods: ["bearer"] }]);
  // The refused launch before it left a cancelled allocation behind.
  const allocation = Object.values(f.privateState().allocations).find((a) => !a.cancelled);
  assert.match(allocation.token, /^aar_[A-Za-z0-9_-]{43}$/);
  assert.equal(f.controlState().bindings.find((b) => b.id === allocation.id).tokenHash, hash(allocation.token));
  const spawn = f.native().find((row) => row.event === "spawn");
  const bridge = new URL(spawn.endpoint);
  assert.ok(bridge.hostname === "127.0.0.1" && ![f.router().origin, relay.origin].includes(bridge.origin), "agy is pointed at YA's proxy, not the router");
  assert.ok(spawn.heldTokenHashes.length > 0 && !spawn.heldTokenHashes.includes(hash(allocation.token)),
    "agy's arguments, environment and profile hold the proxy's stand-in, never the binding token");
  const sentUpstream = f.upstreamRequests.length;
  await f.api(`/sessions/${created.value.sessionId}/messages`, { message: "rpc /v1internal:notRegistered" });
  await eventually(() => turns().length === 2, "agy's call outside the registered routes returns");
  assert.equal(relay.forwarded.at(-1), "POST /antigravity/v1internal:notRegistered", "YA's proxy passes a call it has no list for, on the binding's route");
  assert.deepEqual([turns()[1].status, JSON.parse(turns()[1].refusal).error.message], [404, "unknown route"], "The router's route table refuses it");
  assert.equal(f.upstreamRequests.length, sentUpstream, "A refused call sends nothing upstream");
  const direct = async () => {
    const response = await fetch(`${f.router().origin}/antigravity/v1internal:streamGenerateContent?alt=sse`,
      { method: "POST", headers: { authorization: `Bearer ${allocation.token}`, "content-type": "application/json", connection: "close" }, body: JSON.stringify({ input: "direct" }) });
    await response.text();
    return response.status;
  };
  assert.equal(await direct(), 200, "The binding token is what the router accepts");

  const say = async (message, count, reason) => {
    await f.api(`/sessions/${created.value.sessionId}/messages`, { message });
    await eventually(() => turns().length === count, reason);
    assert.equal(turns()[count - 1].pid, spawn.pid, "The same agy answers");
    return turns()[count - 1];
  };
  const spawns = () => f.native().filter((row) => row.event === "spawn").length;

  await routing(false);
  const [launched, sentWhileOn] = [spawns(), f.upstreamRequests.length];
  assert.equal(await direct(), 403, "Turning the provider off refuses the binding token at the router");
  const refusedTurn = await say("while-turned-off", 3, "the live agy answers while the provider is off");
  assert.deepEqual([refusedTurn.status, JSON.parse(refusedTurn.refusal).error.message], [403, "Antigravity routing is turned off; the router owner can turn it on in AAR Settings"],
    "The live session is told why through the proxy");
  const late = await f.start({ provider: "antigravity", model: "synthetic-model", routerAccountId: "selected", message: "after-opt-out" });
  assert.deepEqual(refusedStart(late), [false, "not-admitted", "router-refused", turnedOff], "A new session is refused the same way");
  assert.deepEqual([spawns(), f.upstreamRequests.length], [launched, sentWhileOn], "While it is off nothing starts and nothing goes upstream");
  assert.deepEqual([f.privateState().allocations[allocation.id].cancelled, f.controlState().bindings.find((b) => b.id === allocation.id).state], [undefined, "committed"], "The pin is kept");

  await routing(true);
  assert.equal((await say("turned-back-on", 4, "the live agy answers once the provider is back on")).status, 200, "Turning it back on uses the existing pin");

  await f.api("/agent-auth-router/disconnect", {});
  assert.equal(await direct(), 401, "Disconnect revokes the binding token at the router");
  const revokedTurn = await say("after-disconnect", 5, "the same agy answers after disconnect");
  assert.equal(revokedTurn.status, 401, "The live session is refused through the proxy");
  assert.ok(!f.upstreamRequests.some((r) => r.body.includes("after-disconnect")), "A revoked binding sends nothing upstream");
});

test("claude: a lapsed AAR login is a named refusal that keeps the pin until sign-in", { timeout: 120_000 }, async (t) => {
  const f = await fixture(t, "claude");
  await f.connect({ socketPath: f.router().socket });
  const created = await f.start({ provider: "claude", model: "synthetic-model", routerAccountId: "selected", message: "before-lapse" });
  assert.ok(created.started, JSON.stringify(created.value));
  const info = await eventually(async () => (await f.api("/processes")).value.processes.find((p) => p.id === created.value.processId && p.state === "idle"), "first turn completes");
  await f.api(`/processes/${created.value.processId}/abort`, {});
  const allocation = Object.values(f.privateState().allocations)[0];
  const signedIn = f.credentials[0];
  // What the Claude CLI leaves after a refresh past the login's lifetime.
  writePrivateJson(signedIn.path, { claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0, refreshTokenExpiresAt: Date.now() - 3_600_000 } });
  await f.restartRouter(); // AAR caches account catalogs for a minute.
  const inference = await fetch(`${f.router().origin}/claude/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${allocation.token}` }, body: "{}" });
  assert.equal(inference.status, 503);
  assert.match((await inference.json()).error.message, /login expired .* UTC; sign in again$/, "a live session learns why and when");
  const launches = f.launches().length, requests = f.upstreamRequests.length;
  const detailPath = `/projects/${Buffer.from(f.project).toString("base64url")}/sessions/${info.sessionId}`;
  const refused = await f.api(`${detailPath}/resume`, { provider: "claude", message: "after-lapse" }, 409);
  assert.match(refused.value.error, /^The pinned router account .*needs to sign in again: its login in AAR expired or was cleared\./);
  assert.equal(f.launches().length, launches, "A lapsed login starts no provider");
  assert.equal(f.upstreamRequests.length, requests);
  const fresh = await f.start({ provider: "claude", model: "synthetic-model", routerAccountId: "selected", message: "new-while-lapsed" });
  assert.equal(fresh.started, false);
  assert.deepEqual([fresh.value.creation.state, fresh.value.creation.delivery, fresh.value.creation.failure], ["failed", "not-admitted", "router-login-required"],
    "A new session refused by the router is a known, retryable failure, not uncertain delivery");
  assert.equal(f.upstreamRequests.length, requests, "Nothing was sent for the refused new session");
  writeFileSync(signedIn.path, signedIn.content);
  await f.api(`${detailPath}/resume`, { provider: "claude", message: "after-sign-in" });
  await eventually(() => f.upstreamRequests.some((r) => r.body.includes("after-sign-in")), "signing in again resumes the same pin");
  assert.equal(f.sessionMetadata().sessions[info.sessionId].routerBinding.id, allocation.id);
  const others = Object.values(f.privateState().allocations).filter((a) => a.id !== allocation.id);
  assert.ok(others.length === 1 && others[0].cancelled, "the refused new session's allocation is cancelled");
});

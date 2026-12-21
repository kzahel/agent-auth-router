import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { generateGatewayToken, hashGatewayToken } from "../src/gateway-auth.ts";
import { ownerRequest, ownerToken } from "../src/owner.ts";
import { startRouter } from "../src/runtime.ts";
import { StateStore } from "../src/state.ts";
import { fakeJwt, FIXTURES, mockUpstream, tempDir, waitFor, writeClaudeCredentials, writeCodexAuth } from "./support.ts";

test("printed login commands preserve literal profile paths and Claude clears auth/storage overrides", { skip: process.platform === "win32" }, () => {
  const state = tempDir();
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  const bin = join(state, "bin"); mkdirSync(bin);
  const script = '#!/usr/bin/env node\nconsole.log(JSON.stringify({argv:process.argv.slice(2),home:process.argv[1].endsWith("/claude")?process.env.CLAUDE_CONFIG_DIR:process.env.CODEX_HOME,base:process.env.ANTHROPIC_BASE_URL,token:process.env.CLAUDE_CODE_OAUTH_TOKEN,storage:process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,cloud:process.env.CLAUDE_CODE_USE_BEDROCK}));\n';
  for (const provider of ["claude", "codex"] as const) {
    writeFileSync(join(bin, provider), script, { mode: 0o700 });
    const home = join(state, `${provider}-'$(touch injection-marker)`);
    execFileSync(process.execPath, ["src/cli.ts", "--state", state, "account", "add", provider, "--provider", provider, "--home", home, "--helper", "none"], { cwd: process.cwd(), stdio: "pipe" });
    const printed = execFileSync(process.execPath, ["src/cli.ts", "--state", state, "account", "login-command", provider], { cwd: process.cwd(), encoding: "utf8" });
    const observed = JSON.parse(execFileSync("/bin/sh", ["-c", printed], {
      cwd: state,
      env: { ...process.env, CODEX_HOME: "synthetic-other", CLAUDE_CONFIG_DIR: "synthetic-other", PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_BASE_URL: "http://synthetic.invalid", CLAUDE_CODE_OAUTH_TOKEN: "SECRET-SYNTHETIC", CLAUDE_SECURESTORAGE_CONFIG_DIR: "synthetic-other", CLAUDE_CODE_USE_BEDROCK: "1" },
      encoding: "utf8",
    }));
    assert.equal(observed.home, home);
    assert.equal(existsSync(join(state, "injection-marker")), false);
    if (provider === "claude") {
      assert.deepEqual(observed.argv, ["auth", "login", "--claudeai"]);
      for (const key of ["base", "token", "storage", "cloud"]) assert.equal(observed[key], undefined);
    }
  }
});

test("quota CLI selects an enrolled account, reports unavailable metadata and exits nonzero", () => {
  const state = tempDir();
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  for (const id of ["one", "two"]) {
    execFileSync(process.execPath, ["src/cli.ts", "--state", state, "account", "add", id, "--provider", "claude", "--helper", "none"], { stdio: "pipe" });
  }
  const run = (args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "--state", state, "account", "quotas", ...args], { encoding: "utf8" });
  const single = run(["one"]);
  assert.equal(single.status, 2);
  const snapshot = JSON.parse(single.stdout);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].accountId, "one");
  assert.equal(snapshot[0].status, "unavailable");
  assert.deepEqual(snapshot[0].windows, []);
  const all = run([]);
  assert.equal(all.status, 2);
  assert.deepEqual(JSON.parse(all.stdout).map((item: { accountId: string }) => item.accountId), ["one", "two"]);
  const unknown = run(["unknown"]);
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /unknown account/);
});

test("serve exposes public viewing only with --dashboard-public-readonly", { skip: process.platform === "win32" }, async t => {
  for (const publicReadonly of [false, true]) {
    const state = tempDir("aview-");
    writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
    const child = spawn(process.execPath, ["src/cli.ts", "--state", state, "serve", ...(publicReadonly ? ["--dashboard-public-readonly"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise(resolve => child.once("exit", resolve));
    t.after(() => { child.kill("SIGTERM"); return exited; });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; }); child.stderr.resume();
    await waitFor(() => output.includes("Web dashboard:"), 10_000);
    const origin = output.match(/Web dashboard: (http:\/\/127\.0\.0\.1:\d+)/)![1]!;
    const status = await fetch(`${origin}/auth/status`).then(r => r.json()) as { publicReadonly: boolean; authenticated: boolean; loginCommand: string };
    assert.equal(status.publicReadonly, publicReadonly);
    assert.equal(status.authenticated, false);
    assert.match(status.loginCommand, /dashboard url$/);
    const read = await fetch(`${origin}/v1/app/overview`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
    assert.equal(read.status, publicReadonly ? 200 : 401);
    child.kill("SIGTERM");
    await exited;
  }
});

test("repeated Ctrl-C finishes cleanup, and serve sets aside a stale socket", { skip: process.platform === "win32" }, async () => {
  const state = tempDir("acli-");
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  const serve = () => {
    const child = spawn(process.execPath, ["src/cli.ts", "--state", state, "serve"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    return { child, ready: () => out.includes("Web dashboard:") };
  };
  const first = serve();
  await waitFor(first.ready, 10_000);
  // npm delivers Ctrl-C twice: once from the terminal, once forwarded.
  first.child.kill("SIGINT");
  first.child.kill("SIGINT");
  const code = await new Promise((resolve) => first.child.on("exit", resolve));
  assert.equal(code, 0);
  assert.equal(existsSync(join(state, "control.sock")), false);
  assert.equal(existsSync(join(state, "app.sock")), false);

  // A crash leaves a socket nothing answers; serve recovers instead of refusing.
  const crashed = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(join(state, "control.sock"))}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => crashed.stdout.once("data", resolve));
  crashed.kill("SIGKILL");
  await new Promise((resolve) => crashed.on("exit", resolve));
  chmodSync(join(state, "control.sock"), 0o600);
  const second = serve();
  await waitFor(second.ready, 10_000);
  assert.equal(readdirSync(state).filter((n) => n.startsWith("control.sock.stale-")).length, 1);
  second.child.kill("SIGTERM");
  await new Promise((resolve) => second.child.on("exit", resolve));
});

function serving(state: string, command = "serve") {
  const child = spawn(process.execPath, ["src/cli.ts", "--state", state, command], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { out += c; });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  return { child, out: () => out, exited };
}
const restartCli = (state: string, ...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "--state", state, "restart", ...args], { encoding: "utf8" });
const count = (text: string, part: string) => text.split(part).length - 1;

test("aar restart waits for an idle period, then serve starts the current code again in place", { skip: process.platform === "win32" }, async (t) => {
  const state = tempDir("arst-"), store = new StateStore(state);
  const upstream = http.createServer((_q, r) => { r.writeHead(200, { "content-type": "text/event-stream" }); r.write("data: synthetic\n\n"); });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` } }), { mode: 0o600 });
  const home = join(state, "profiles", "synthetic"); mkdirSync(home, { recursive: true }); writeClaudeCredentials(home, "synthetic", Date.now() + 3600_000);
  store.saveAccounts([{ id: "a", provider: "claude", home }]);
  const token = generateGatewayToken();
  store.saveClients([{ id: "c", name: "Synthetic", tokenSha256: hashGatewayToken(token), accounts: { claude: "a" }, createdAt: new Date().toISOString() }]);

  const serve = serving(state);
  t.after(() => { serve.child.kill("SIGKILL"); });
  await waitFor(() => serve.out().includes("Web dashboard:"), 10_000);
  const before = await ownerRequest(store, "overview");

  // An open stream holds the restart; the stream is never cut off.
  const response = await fetch(before.origin + "/claude/v1/messages", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
  const reader = response.body!.getReader(); await reader.read();
  const pending = restartCli(state, "--quiet-seconds", "1");
  assert.equal(pending.status, 0, pending.stderr);
  assert.match(pending.stdout, /restart pending: .* after 1 seconds/);
  await delay(2000);
  assert.equal(count(serve.out(), "Web dashboard:"), 1, "busy router does not restart");
  assert.doesNotMatch(serve.out(), /idle; restarting/);
  await reader.cancel();

  await waitFor(() => count(serve.out(), "Web dashboard:") === 2, 15_000);
  assert.match(serve.out(), /restart requested; waiting for 1 idle seconds[\s\S]*idle; restarting[\s\S]*starting the router again/);
  const after = await ownerRequest(store, "overview");
  assert.equal(after.routerId, before.routerId, "state and identity carry over");
  assert.equal(serve.child.exitCode, null, "the serve parent stays in place");

  // Cancel withdraws a pending request; nothing is pending afterwards.
  assert.match(restartCli(state, "--quiet-seconds", "600").stdout, /pending/);
  assert.equal(restartCli(state, "--cancel").stdout, "restart cancelled\n");
  assert.equal(restartCli(state, "--cancel").stdout, "no restart was pending\n");
  assert.match(restartCli(state, "--quiet-seconds", "0").stderr, /whole number/);
  await assert.rejects(ownerRequest(store, "restart", { routerId: after.routerId, quietSeconds: 601 }), /whole number/);
  await assert.rejects(ownerRequest(store, "restart", { routerId: "other" }), /identity/);

  serve.child.kill("SIGINT"); serve.child.kill("SIGINT");
  assert.equal(await serve.exited, 0, serve.out());
  assert.equal(existsSync(join(state, "control.sock")), false);
  assert.match(restartCli(state).stderr, /not running/);
});

const restartNow = (state: string) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
  const child = spawn(process.execPath, ["src/cli.ts", "--state", state, "restart", "--now"], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (c) => { stdout += c; }); child.stderr.on("data", (c) => { stderr += c; });
  child.on("exit", (status) => resolve({ status, stdout, stderr }));
});

test("aar restart --now cuts open streams and starts the current code in place", { skip: process.platform === "win32" }, async (t) => {
  const state = tempDir("arsn-"), store = new StateStore(state);
  const upstream = http.createServer((_q, r) => { r.writeHead(200, { "content-type": "text/event-stream" }); r.write("data: synthetic\n\n"); });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` } }), { mode: 0o600 });
  const home = join(state, "profiles", "synthetic"); mkdirSync(home, { recursive: true }); writeClaudeCredentials(home, "synthetic", Date.now() + 3600_000);
  store.saveAccounts([{ id: "a", provider: "claude", home }]);
  const token = generateGatewayToken();
  store.saveClients([{ id: "c", name: "Synthetic", tokenSha256: hashGatewayToken(token), accounts: { claude: "a" }, createdAt: new Date().toISOString() }]);

  const serve = serving(state);
  t.after(() => { serve.child.kill("SIGKILL"); });
  await waitFor(() => serve.out().includes("Web dashboard:"), 10_000);
  const before = await ownerRequest(store, "overview");
  assert.equal(typeof before.pid, "number");

  // An open stream does not hold an immediate restart; it is cut off.
  const response = await fetch(before.origin + "/claude/v1/messages", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
  const reader = response.body!.getReader(); await reader.read();
  const result = await restartNow(state);
  assert.equal(result.status, 0, result.stderr);
  const [, oldPid, newPid] = result.stdout.match(/^restarted: router process (\d+) replaced by (\d+)\n$/) ?? [];
  assert.equal(Number(oldPid), before.pid);
  assert.notEqual(newPid, oldPid);
  await assert.rejects(reader.read(), "the open stream was cut off");
  assert.match(serve.out(), /restarting now; open requests are cut off[\s\S]*starting the router again/);
  const after = await ownerRequest(store, "overview");
  assert.equal(after.routerId, before.routerId, "state and identity carry over");
  assert.equal(after.pid, Number(newPid));
  assert.equal(serve.child.exitCode, null, "the serve parent stays in place");
  assert.deepEqual(after.crashes, [], "a requested restart is not a crash");

  assert.match(spawnSync(process.execPath, ["src/cli.ts", "--state", state, "restart", "--now", "--cancel"], { encoding: "utf8" }).stderr, /cannot be combined/);
  await assert.rejects(ownerRequest(store, "restart", { routerId: after.routerId, now: true, quietSeconds: 5 }), /cannot be combined/);
  await assert.rejects(ownerRequest(store, "restart", { routerId: after.routerId, now: "yes" }), /must be a boolean/);

  serve.child.kill("SIGINT"); serve.child.kill("SIGINT");
  assert.equal(await serve.exited, 0, serve.out());
});

test("a restart is refused while the current code fails to load, and the router keeps serving", { skip: process.platform === "win32" }, async (t) => {
  // A copy of the code, so breaking it does not touch the checkout.
  const code = tempDir("arsk-code-"), state = tempDir("arsk-"), store = new StateStore(state);
  cpSync("src", join(code, "src"), { recursive: true }); cpSync("package.json", join(code, "package.json"));
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  const child = spawn(process.execPath, [join(code, "src", "cli.ts"), "--state", state, "serve", "--no-dashboard"], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => { out += c; }); child.stderr.on("data", (c) => { out += c; });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  t.after(() => { child.kill("SIGKILL"); });
  await waitFor(() => out.includes("router.listening"), 10_000);
  const before = await ownerRequest(store, "overview");

  writeFileSync(join(code, "src", "pools.ts"), readFileSync(join(code, "src", "pools.ts"), "utf8") + "\nexport const broken = ;\n");
  const refused = await restartNow(state);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /restart refused; the current code does not load: .*SyntaxError/);

  // The idle path checks too, and gives up instead of restarting into broken code.
  assert.equal(spawnSync(process.execPath, ["src/cli.ts", "--state", state, "restart", "--quiet-seconds", "1"], { encoding: "utf8" }).status, 0);
  await waitFor(() => out.includes("restart abandoned: restart refused; the current code does not load"), 15_000);
  const after = await ownerRequest(store, "overview");
  assert.equal(after.pid, before.pid, "the old router keeps serving");
  assert.doesNotMatch(out, /starting the router again/);

  child.kill("SIGINT");
  assert.equal(await exited, 0, out);
});

test("serve starts a killed router again, records the crash until it is acknowledged, and keeps a log file", { skip: process.platform === "win32" }, async (t) => {
  const state = tempDir("arsc-"), store = new StateStore(state);
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  const serve = serving(state);
  t.after(() => { serve.child.kill("SIGKILL"); });
  await waitFor(() => serve.out().includes("Web dashboard:"), 10_000);
  const before = await ownerRequest(store, "overview");
  assert.deepEqual(before.crashes, []);

  const router = Number(execFileSync("pgrep", ["-P", String(serve.child.pid)], { encoding: "utf8" }).trim());
  process.kill(router, "SIGKILL");
  await waitFor(() => count(serve.out(), "Web dashboard:") === 2, 15_000);
  assert.match(serve.out(), /the router crashed; starting it again in 1s/);
  assert.equal(serve.child.exitCode, null);

  const after = await ownerRequest(store, "overview");
  assert.equal(after.routerId, before.routerId);
  assert.equal(after.crashes.length, 1);
  assert.equal(after.crashes[0].kind, "exit");
  assert.equal(after.crashes[0].message, "router stopped by SIGKILL");
  const crashes = spawnSync(process.execPath, ["src/cli.ts", "--state", state, "logs", "--crashes"], { encoding: "utf8" });
  assert.match(crashes.stdout, /router stopped by SIGKILL/);
  await ownerRequest(store, "crashes/acknowledge", { id: after.crashes[0].id });
  assert.deepEqual((await ownerRequest(store, "overview")).crashes, []);
  await assert.rejects(ownerRequest(store, "crashes/acknowledge", { id: "unknown" }), /crash not found/);

  const logs = spawnSync(process.execPath, ["src/cli.ts", "--state", state, "logs", "--lines", "50"], { encoding: "utf8" });
  assert.equal(count(logs.stdout, '"event":"router.listening"'), 2, logs.stdout);
  assert.match(spawnSync(process.execPath, ["src/cli.ts", "--state", state, "logs", "--lines", "0"], { encoding: "utf8" }).stderr, /at least 1/);

  serve.child.kill("SIGINT");
  assert.equal(await serve.exited, 0, serve.out());
});

test("the desktop router refuses restart, and a killed serve parent takes its router down", { skip: process.platform === "win32" }, async (t) => {
  const state = tempDir("arsd-"), store = new StateStore(state);
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  const desktop = serving(state, "desktop-serve");
  t.after(() => { desktop.child.kill("SIGKILL"); });
  let overview: { routerId: string } | undefined;
  for (let i = 0; i < 200 && !overview; i++) {
    overview = await Promise.resolve().then(() => ownerRequest(store, "overview")).catch(() => undefined);
    if (!overview) await delay(50);
  }
  await assert.rejects(ownerRequest(store, "restart", { routerId: overview!.routerId }), /only under aar serve/);
  desktop.child.stdin.end(); assert.equal(await desktop.exited, 0);

  const serve = serving(state);
  await waitFor(() => serve.out().includes("Web dashboard:"), 10_000);
  serve.child.kill("SIGKILL"); await serve.exited;
  await waitFor(() => !existsSync(join(state, "control.sock")), 10_000);
});

test("cli manages connections and ongoing grant-all access via pairing approve and connection commands", { skip: process.platform === "win32" }, async (t) => {
  const { randomBytes, randomUUID } = await import("node:crypto");
  const { execFile } = await import("node:child_process");
  const { startRouter } = await import("../src/runtime.ts");
  const state = tempDir("arcon-"), store = new StateStore(state);
  store.init();
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  store.saveAccounts([{ id: "work", provider: "claude", home: join(state, "work") }]);
  const runCli = (...args: string[]) => new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ["src/cli.ts", "--state", state, ...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      resolve({ status: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stdout, stderr });
    });
  });

  const router = await startRouter(store, {}, { public: { origin: "https://aar.example.com", port: 0 } });
  t.after(() => router.close(true));
  const poolId = randomUUID();
  await ownerRequest(store, "pools/save", { id: poolId, revision: 0, name: "Work", provider: "claude", policy: "manual", accountIds: ["work"] });

  assert.equal((await runCli("connection", "list")).stdout, "no connections\n");

  // Approve a remote pairing with --all.
  const token = `aar_ctl_${randomBytes(32).toString("base64url")}`;
  const id = randomUUID();
  const pending = await new Promise<{ userCode: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: router.public!.port, path: "/control/v1/pair", method: "POST", headers: { host: "aar.example.com", "content-type": "application/json" } }, (res) => {
      let body = ""; res.on("data", c => { body += c; }); res.on("end", () => resolve(JSON.parse(body)));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ id, name: "Remote YA", tokenHash: hashGatewayToken(token) }));
  });
  assert.match((await runCli("pairing", "approve", pending.userCode, "--all", "--pool", "Work")).stderr, /cannot be combined/);
  const approved = await runCli("pairing", "approve", pending.userCode, "--all");
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stdout, /paired Remote YA with ongoing access to all pools and accounts/);

  // Inspect via connection list (text and JSON).
  const listed = await runCli("connection", "list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, `${id}\tRemote YA\tactive\tall\n`);
  const jsonList = JSON.parse((await runCli("connection", "list", "--json")).stdout) as { id: string; grantAll: boolean }[];
  assert.equal(jsonList[0]!.grantAll, true);

  // Switch from --all to explicit pool + direct account, then --none, then back to --all.
  assert.match((await runCli("connection", "grant", "Remote YA", "--all", "--pool", "Work")).stderr, /cannot be combined/);
  assert.match((await runCli("connection", "grant", "Remote YA")).stderr, /requires --all, --none, --pool or --account/);
  const explicit = await runCli("connection", "grant", "Remote YA", "--pool", "Work", "--account", "work");
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal((await runCli("connection", "list")).stdout, `${id}\tRemote YA\tactive\tpool:${poolId},account:work\n`);

  const cleared = await runCli("connection", "grant", id, "--none");
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal((await runCli("connection", "list")).stdout, `${id}\tRemote YA\tactive\tnone\n`);

  const regranted = await runCli("connection", "grant", "Remote YA", "--all");
  assert.equal(regranted.status, 0, regranted.stderr);
  assert.equal((await runCli("connection", "list")).stdout, `${id}\tRemote YA\tactive\tall\n`);

  // Revoke via CLI.
  const revoked = await runCli("connection", "revoke", "Remote YA");
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal((await runCli("connection", "list")).stdout, `${id}\tRemote YA\trevoked\tall\n`);
  assert.match((await runCli("connection", "grant", "Remote YA", "--all")).stderr, /no active connection/);
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type CliResult = { status: number; stdout: string; stderr: string };
/** Runs the CLI without blocking this process, so an in-process router can answer it. */
const CLI_TIMEOUT_MS = 30_000;
const execAsync = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) => new Promise<CliResult>((resolve) => {
  execFile(file, args, { encoding: "utf8", timeout: CLI_TIMEOUT_MS, ...options }, (error, stdout, stderr) => {
    resolve({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
  });
});
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const cliAsync = (state: string, args: string[], env: NodeJS.ProcessEnv = process.env) => execAsync(process.execPath, [CLI, "--state", state, ...args], { env });
const codexConsumes = (home: string) => {
  try {
    return readFileSync(join(home, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(m => m.method === "account/rateLimitResetCredit/consume").map(m => m.params);
  } catch { return []; }
};

test("account use-reset uses a synthetic Codex reset without a running router, exits by outcome and validates arguments", { skip: process.platform === "win32" }, () => {
  const state = tempDir("aur-"), store = new StateStore(state);
  store.init();
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  const home = join(state, "profiles", "cx"); mkdirSync(home, { recursive: true });
  writeCodexAuth(home, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "fresh"));
  store.saveAccounts([{ id: "cx", provider: "codex", home }]);
  // The offline core runs `codex app-server` from PATH: a shim for the synthetic app-server, its mode read per run.
  const bin = join(state, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(FIXTURES, "fake-codex-quotas.ts"))} "$(cat "$CODEX_HOME/mode")"\n`, { mode: 0o700 });
  const mode = (value: string) => writeFileSync(join(home, "mode"), value);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const run = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "--state", state, "account", "use-reset", ...args], { encoding: "utf8", env, timeout: CLI_TIMEOUT_MS });
  mode("resets");

  // Arguments: checked by the CLI, or passed through unchanged for the owner API to refuse.
  for (const [args, message] of [
    [[], /account use-reset requires an account id/],
    [["cx", "credit-1"], /takes one account id; name a reset with --reset-id/],
    [["cx", "--idempotency-key", ""], /idempotencyKey must be 8 to 128 printable characters/],
    [["cx", "--idempotency-key", "short"], /idempotencyKey must be 8 to 128 printable characters/],
    [["cx", "--reset-id", ""], /resetId must be a reset id the overview reported/],
    [["cx", "--reset-id", "../x"], /resetId must be a reset id the overview reported/],
    [["nobody"], /account not found/],
    [["cx"], /Enable Show limit resets in Settings first/],
    [["cx", "--json"], /Enable Show limit resets in Settings first/],
  ] as const) {
    const refused = run(...args);
    assert.equal(refused.status, 1, `${args.join(" ")}: ${refused.stderr}`);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, message);
    assert.doesNotMatch(refused.stderr, /retry|may have been used/i, "a refusal is definite");
  }
  assert.match(spawnSync(process.execPath, ["src/cli.ts", "--state", state, "account", "nope"], { encoding: "utf8" }).stderr, /quotas, login-command or use-reset/);
  assert.deepEqual(codexConsumes(home), [], "nothing reaches the provider while refused");

  store.saveSettings({ ...store.loadSettings(), limitResets: true });
  const key = "synthetic-key-0001";
  const used = run("cx", "--reset-id", "credit-1", "--idempotency-key", key);
  assert.equal(used.status, 0, used.stderr);
  assert.equal(used.stdout, "reset: Codex reset the account's usage limits\n");
  assert.deepEqual(codexConsumes(home), [{ idempotencyKey: key, creditId: "credit-1" }]);

  const json = run("cx", "--json");
  assert.equal(json.status, 0, json.stderr);
  const answer = JSON.parse(json.stdout);
  assert.match(answer.idempotencyKey, UUID, "a key is generated when none is given");
  assert.deepEqual(answer, { accountId: "cx", provider: "codex", outcome: "reset", message: "Codex reset the account's usage limits", quotaRefreshed: true, idempotencyKey: answer.idempotencyKey });
  assert.deepEqual(codexConsumes(home).at(-1), { idempotencyKey: answer.idempotencyKey }, "without --reset-id Codex picks the credit");

  mode("consume-nothingToReset");
  const nothing = run("cx");
  assert.equal(nothing.status, 2, nothing.stderr);
  assert.match(nothing.stdout, /^nothing_to_reset: /);
  assert.doesNotMatch(nothing.stdout, /idempotency key/);

  // Codex's own upstream call failed: the credit may be spent, so the key to retry with is printed.
  mode("consume-internal");
  const unconfirmed = run("cx", "--reset-id", "credit-2");
  assert.equal(unconfirmed.status, 2, unconfirmed.stderr);
  const sent = codexConsumes(home).at(-1);
  assert.equal(sent.creditId, "credit-2");
  assert.match(sent.idempotencyKey, UUID);
  assert.match(unconfirmed.stdout, /^unconfirmed: Codex did not confirm the reset/);
  assert.ok(unconfirmed.stdout.includes(`idempotency key: ${sent.idempotencyKey}\n`), unconfirmed.stdout);
  const quoted = `--state='${state}'`;
  assert.ok(unconfirmed.stdout.includes(`to retry, check the account's quota first (aar ${quoted} account quotas -- 'cx'); if it was not reset, retry with the same key: aar ${quoted} account use-reset --reset-id='credit-2' --idempotency-key='${sent.idempotencyKey}' -- 'cx'\n`), unconfirmed.stdout);
  const unconfirmedJson = run("cx", "--idempotency-key", sent.idempotencyKey, "--json");
  assert.equal(unconfirmedJson.status, 2);
  assert.equal(JSON.parse(unconfirmedJson.stdout).outcome, "unconfirmed");
  assert.equal(JSON.parse(unconfirmedJson.stdout).idempotencyKey, sent.idempotencyKey, "a given key is reused, not replaced");
});

test("account use-reset goes through a running router: Claude needs --reset-id and its own opt-in", { skip: process.platform === "win32" }, async (t) => {
  const state = tempDir("aurl-"), store = new StateStore(state);
  store.init();
  const claudeHome = join(state, "profiles", "work"); mkdirSync(claudeHome, { recursive: true });
  writeClaudeCredentials(claudeHome, "synthetic-provider-secret", Date.now() + 3600_000);
  const organization = "0f8fad5b-d9cb-469f-a165-70867728950e";
  writeFileSync(join(claudeHome, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }), { mode: 0o600 });
  const codexHome = join(state, "profiles", "cx"); mkdirSync(codexHome);
  writeCodexAuth(codexHome, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "fresh"));
  store.saveAccounts([{ id: "work", provider: "claude", home: claudeHome }, { id: "cx", provider: "codex", home: codexHome }]);
  const upstream = await mockUpstream((_req, res, recorded) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(recorded.url === "/v1/models" ? { data: [{ id: "claude-sonnet-fixture" }] } : { ok: true }));
  });
  // Claude's synthetic grant list and claim endpoint on loopback: a claim spends the grant.
  let claimed = false;
  const claims: { url: string | undefined; body: string }[] = [];
  const claude = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") { claims.push({ url: req.url, body }); claimed = true; res.end(JSON.stringify({ ok: true })); return; }
      res.end(JSON.stringify({ cedar_ember: { eligible: true, grants: [{ id: "grant-1", label: "Full reset", resets_total: 1, resets_left: claimed ? 0 : 1, usable_now: true }] } }));
    });
  });
  await new Promise<void>(resolve => claude.listen(0, "127.0.0.1", resolve));
  t.after(() => { claude.closeAllConnections(); claude.close(); });
  writeFileSync(join(state, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 }, upstreams: { claude: upstream.origin } }), { mode: 0o600 });
  const router = await startRouter(store, {
    claudeCommand: process.execPath, claudeArgs: [join(FIXTURES, "fake-claude-cli.ts"), "ok"],
    codexCommand: process.execPath, codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), "resets"],
    claudeOrigin: `http://127.0.0.1:${(claude.address() as { port: number }).port}`,
    claudeVersionCommand: process.execPath, claudeVersionArgs: [join(FIXTURES, "fake-version.ts"), "2.1.353 (Claude Code)"],
  });
  t.after(() => router.close());
  const run = (...args: string[]) => cliAsync(state, ["account", "use-reset", ...args]);
  await ownerRequest(store, "settings/limit-resets", { enabled: true });

  const noGrant = await run("work");
  assert.equal(noGrant.status, 1);
  assert.match(noGrant.stderr, /Claude limit reset requires a grant id; refresh usage first/);
  const notOptedIn = await run("work", "--reset-id", "grant-1");
  assert.equal(notOptedIn.status, 1);
  assert.match(notOptedIn.stderr, /Enable Claude limit-reset redemption in Settings first/);
  assert.equal(claims.length, 0);

  await ownerRequest(store, "settings/claude-limit-reset-redeem", { enabled: true });
  const used = await run("work", "--reset-id", "grant-1", "--json");
  assert.equal(used.status, 0, used.stderr);
  const answer = JSON.parse(used.stdout);
  assert.match(answer.idempotencyKey, UUID);
  assert.deepEqual(answer, { accountId: "work", provider: "claude", outcome: "reset", message: "Claude reset the account's usage limits", quotaRefreshed: true, idempotencyKey: answer.idempotencyKey });
  assert.deepEqual(claims, [{ url: `/api/organizations/${organization}/reset_rate_limits`, body: JSON.stringify({ grant_id: "grant-1", request_id: answer.idempotencyKey }) }]);

  const codex = await run("cx", "--reset-id", "credit-1");
  assert.equal(codex.status, 0, codex.stderr);
  assert.equal(codex.stdout, "reset: Codex reset the account's usage limits\n");
  assert.deepEqual(codexConsumes(codexHome).map(p => p.creditId), ["credit-1"]);
});

test("account use-reset keeps the state and quotes every value in the retry command, which /bin/sh hands back unchanged", { skip: process.platform === "win32" }, async (t) => {
  const base = tempDir("aurq-");
  // The state directory, account id, reset id and key all carry shell syntax; none may run.
  const state = join(base, "s t;$(touch m)'q`touch m`"), store = new StateStore(state);
  store.init();
  ownerToken(store, true);
  const id = "-a'b $(touch m)", resetId = "-r;$(touch m)\"", key = "-k'$(touch m)\"x`touch m`";
  // A synthetic control socket: records each request, then answers as `reply` says.
  const bodies: unknown[] = [];
  let reply: "drop" | "unexpected" | "busy" | "garbage" | "refuse" = "drop";
  const control = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      bodies.push(JSON.parse(body));
      if (reply === "drop") { req.socket.destroy(); return; }
      if (reply === "garbage") { res.end("SECRET-not-json {"); return; }
      const [status, error] = reply === "unexpected" ? [503, "control operation unavailable"] : reply === "busy" ? [503, "control busy"] : [403, "Enable Show limit resets in Settings first"];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error }));
    });
  });
  await new Promise<void>(resolve => control.listen(join(state, "control.sock"), resolve));
  t.after(() => { control.closeAllConnections(); return new Promise<void>(resolve => control.close(() => resolve())); });
  const args = ["account", "use-reset", `--reset-id=${resetId}`, `--idempotency-key=${key}`, "--", id];
  const run = (...extra: string[]) => execAsync(process.execPath, [CLI, `--state=${state}`, ...extra, ...args]);
  const unknown = /; the reset may have been used\. To retry, check the account's quota first \((aar .* account quotas -- .*)\); if it was not reset, retry with the same key: (aar .*)\n$/;

  const dropped = await run();
  assert.equal(dropped.status, 1);
  assert.equal(dropped.stdout, "");
  const [, quotas, retry] = dropped.stderr.match(unknown) ?? assert.fail(dropped.stderr);
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  assert.equal(retry, `aar --state=${quoted(state)} account use-reset --reset-id=${quoted(resetId)} --idempotency-key=${quoted(key)} -- ${quoted(id)}`);
  assert.deepEqual(bodies, [{ id, resetId, idempotencyKey: key }]);

  // Through the shell, the printed commands parse to the same arguments: the same request, the same state.
  const bin = join(base, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "aar"), `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(CLI)} "$@"\n`, { mode: 0o700 });
  const shell = (command: string) => execAsync("/bin/sh", ["-c", command], { cwd: base, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const again = await shell(retry!);
  assert.equal(again.status, 1);
  assert.equal(again.stderr, dropped.stderr, "the retry prints the same retry");
  assert.deepEqual(bodies[1], bodies[0], "the retry sends the same id, reset id and key");
  const quota = await shell(quotas!);
  assert.equal(quota.stderr, `aar: unknown account ${id}\n`, "the quota command names the same account in the same state");
  assert.equal(existsSync(join(base, "m")) || existsSync(join(state, "m")), false, "no shell syntax ran");

  // The same state given by AAR_STATE_DIR is kept too.
  const fromEnv = await execAsync(process.execPath, [CLI, ...args], { env: { ...process.env, AAR_STATE_DIR: state } });
  assert.equal(fromEnv.stderr, dropped.stderr);

  // --json: the answer never arrived, so stdout stays empty and stderr carries the retry.
  const json = await run("--json");
  assert.equal(json.status, 1);
  assert.equal(json.stdout, "");
  assert.match(json.stderr, unknown);

  // An unexpected router error or an unreadable reply leaves the outcome unknown; the reply is never quoted.
  reply = "unexpected";
  assert.match((await run()).stderr, /^aar: control operation unavailable; the reset may have been used/);
  reply = "garbage";
  const garbage = await run("--json");
  assert.equal(garbage.stdout, "");
  assert.match(garbage.stderr, /^aar: owner reply was not valid JSON \(HTTP 200\); the reset may have been used/);
  assert.doesNotMatch(garbage.stderr, /SECRET/);

  // A refusal, or a busy router, used nothing.
  for (const definite of ["refuse", "busy"] as const) {
    reply = definite;
    const refused = await run("--json");
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, definite === "busy" ? /^aar: control busy\n$/ : /^aar: Enable Show limit resets in Settings first\n$/);
  }
});

test("account use-reset prints no retry when it fails before reaching a router", { skip: process.platform === "win32" }, async (t) => {
  const quiet = (result: CliResult, message: RegExp) => {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /retry|may have been used/i);
  };
  const use = (state: string) => cliAsync(state, ["account", "use-reset", "cx", "--json"]);

  // No router runs and the briefly started core cannot take its configured port.
  const occupied = http.createServer();
  await new Promise<void>(resolve => occupied.listen(0, "127.0.0.1", resolve));
  t.after(() => { occupied.close(); });
  const offline = tempDir("aurp-");
  writeFileSync(join(offline, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: (occupied.address() as { port: number }).port } }), { mode: 0o600 });
  quiet(await use(offline), /EADDRINUSE/);

  // A control socket path nothing answers, and a missing owner credential: nothing connects.
  const stale = tempDir("aurs-"), stateStore = new StateStore(stale);
  stateStore.init();
  writeFileSync(join(stale, "control.sock"), "", { mode: 0o600 });
  quiet(await use(stale), /owner\.key/);
  ownerToken(stateStore, true);
  quiet(await use(stale), /ECONNREFUSED|ENOTSOCK|ENOENT/);
});

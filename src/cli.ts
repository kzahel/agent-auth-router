#!/usr/bin/env node
// Local administration shares the running owner service over private IPC.

import { desktopStartupError } from "./desktop-lifecycle.ts";
import { stopManagedProcesses } from "./process.ts";
import { terminalLogin } from "./terminal-login.ts";
import { diagnose, diagnosticOptions, type DiagnosticReport } from "./diagnostics.ts";
import { assertPrivatePath, ControlError } from "./control.ts";
import { loginCommand, ownerOutcomeUnknown, ownerRequest, OwnerRequestNotSent, shellQuote } from "./owner.ts";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { formatCrash, installCrashHandler, readCrashes } from "./crash.ts";
import { installLogFile, logFiles, logsDir } from "./log-file.ts";
import { READY_MESSAGE, RESTART_EXIT_CODE, Supervisor } from "./supervisor.ts";
import { credentialReaderFor } from "./credentials.ts";
import { generateGatewayToken, hashGatewayToken } from "./gateway-auth.ts";
import { DEFAULT_DASHBOARD_PORT } from "./dashboard.ts";
import { parsePublicOrigin } from "./public.ts";

const DEFAULT_PUBLIC_PORT = 8420;
import { fetchAccountQuotas } from "./quotas.ts";
import { startRouter } from "./runtime.ts";
import { defaultStateDir, StateStore } from "./state.ts";
import { isProvider, providerDisabledMessage, PROVIDERS, type AccountConfig, type GatewayClientRecord, type Provider } from "./types.ts";

const USAGE = `usage: aar [--state DIR] <command>

  init                                   create the private state directory
  account add <id> --provider P [--home DIR] [--helper codex-app-server|claude-cli|none]
                  [--credential-store file|claude-keychain]
  account list                           show enrollment and expiry metadata
  owner <operation>                      administer via the router; JSON on stdin
  account quotas [id]                    fetch quota percentages and reset times (JSON)
  account login-command <id>             print the official CLI login command
  account use-reset <id> [--reset-id ID] [--idempotency-key KEY] [--json]
                                         use one granted limit reset (Show limit resets must be
                                         on; Claude also needs its own setting and --reset-id);
                                         exits 0 on reset, 2 on other outcomes, 1 on refusal or error
  renew <id>                             run the renewal helper once and verify
  doctor [--account ID] [--check-login] [--refresh-usage] [--json]
                                         diagnose without changing state; explicit checks
                                         require an account; no inference is requested
  terminal-login <id> [--browser link|open]
                                         interactive login; asks before opening a browser
  client add <name> [--claude ACCT|--claude-pool POOL] [--codex ACCT|--codex-pool POOL]
                   [--antigravity ACCT]
                                         POOL is a pool id or name: each client session
                                         is pinned to the member the pool's policy picks
  client list
  client revoke <id-or-name>
  antigravity bridge --gateway ORIGIN --home DIR --token-file FILE [--port N]
                                         run a loopback bridge for a dedicated agy profile
  serve [--dashboard-port N] [--no-dashboard] [--dashboard-public-readonly]
        [--dev] [--no-event-log] [--public-origin URL [--public-port N]]
                                         run the router on the configured loopback port,
                                         with the web dashboard on 127.0.0.1:${DEFAULT_DASHBOARD_PORT};
                                         --dev reloads browsers when UI files change;
                                         --no-event-log skips the analysis log in events/
                                         --dashboard-public-readonly allows viewing without sign-in;
                                         management still requires a sign-in link;
                                         --public-origin https://HOST opens a loopback port
                                         (default ${DEFAULT_PUBLIC_PORT}) for a TLS reverse proxy serving
                                         inference, /control/ and the dashboard at HOST
  restart [--quiet-seconds N] [--cancel] restart aar serve with the current code once nothing
                                         has been in flight for N seconds (default 5)
  restart --now                          restart at once, cutting off open requests (clients
                                         retry); refused while a renewal or sign-in runs or
                                         if the current code fails to load; waits until
                                         the new router answers
  logs [--lines N] [--follow] [--crashes]
                                         print the router log kept in logs/ (default 100 lines);
                                         --crashes prints recorded crashes with stack frames
  dashboard url                          print a new single-use dashboard access link
  dashboard sessions                     list signed-in dashboard browsers
  dashboard revoke <session-id>|--all    sign out dashboard browsers
  pairing list                           list devices waiting to pair over the public origin
  pairing approve <code> [--pool POOL]... [--all]
                                         approve the device showing <code>, granting each
                                         POOL (id or name) or --all for ongoing access to
                                         every current and future pool and account
  pairing deny <request-id>              refuse a waiting device
  connection list [--json]               list paired connections and their grants
  connection grant <id-or-name> (--all | --none | [--pool POOL]... [--account ACCT]...)
                                         replace a connection's grants (--all grants ongoing
                                         access to every current and future pool and account)
  connection revoke <id-or-name>         revoke a paired connection and its session pins

State defaults to $AAR_STATE_DIR or ~/.agent-auth-router. The dashboard port can
also be set with $AAR_DASHBOARD_PORT, the public origin and port with
$AAR_PUBLIC_ORIGIN and $AAR_PUBLIC_PORT. AAR_EVENT_LOG=0 disables the event log;
AAR_LOG_FILE=0 disables the log file.`;

function fail(message: string): never {
  process.stderr.write(`aar: ${message}\n`);
  process.exit(1);
}

async function supervise(stateDir: string): Promise<void> {
  const supervisor = new Supervisor({ stateDir,
    spawn: () => spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: ["inherit", "inherit", "inherit", "ipc"], env: { ...process.env, AAR_SERVE_CHILD: "1" } }) });
  process.on("SIGINT", () => supervisor.stop("SIGINT"));
  process.on("SIGTERM", () => supervisor.stop("SIGTERM"));
  process.exitCode = await supervisor.run();
}

const LOG_POLL_MS = 500;

/** Loads the current code's whole static import graph in a fresh process, as a restarted router would. */
function checkCodeLoads(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...process.execArgv, process.argv[1]!, "--help"], { timeout: 30_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve();
      // Node prints the failing location, the source line, a caret, then the error.
      const lines = stderr.split("\n").map(line => line.trim());
      const message = lines.find(line => /^[A-Za-z]*Error\b/.test(line));
      const where = lines.find(line => /^file:\/\/.*:\d+$/.test(line));
      reject(new Error(message ? `${message}${where ? ` at ${where}` : ""}` : error.message));
    });
  });
}

/** Prints the last lines across the newest log files, then optionally follows the current one. */
async function showLogs(stateDir: string, lines: number, follow: boolean): Promise<void> {
  const dir = logsDir(stateDir);
  const tail: string[] = [];
  for (const name of logFiles(dir).reverse()) {
    const content = readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
    tail.unshift(...content.slice(-(lines - tail.length)));
    if (tail.length >= lines) break;
  }
  if (tail.length) process.stdout.write(tail.join("\n") + "\n");
  if (!follow) return;
  let path = logFiles(dir).at(-1), offset = path ? statSync(join(dir, path)).size : 0;
  for (;;) {
    await delay(LOG_POLL_MS);
    const newest = logFiles(dir).at(-1);
    if (newest !== path) { path = newest; offset = 0; }
    if (!path) continue;
    const size = statSync(join(dir, path)).size;
    if (size <= offset) continue;
    const fd = openSync(join(dir, path), "r");
    try {
      const chunk = Buffer.alloc(size - offset);
      readSync(fd, chunk, 0, chunk.length, offset);
      process.stdout.write(chunk);
    } finally { closeSync(fd); }
    offset = size;
  }
}

function clientSnippets(origin: string, token: string, accounts: Partial<Record<Provider, string>>): string {
  const lines: string[] = [];
  if (accounts.claude) {
    lines.push(
      "Claude Code:",
      `  ANTHROPIC_BASE_URL=${origin}/claude ANTHROPIC_AUTH_TOKEN=${token} claude`,
    );
  }
  if (accounts.codex) {
    lines.push(
      "Codex (~/.codex/config.toml or a dedicated client CODEX_HOME):",
      "  model_provider = \"aar\"",
      "  [model_providers.aar]",
      "  name = \"agent-auth-router\"",
      `  base_url = "${origin}/codex"`,
      "  wire_api = \"responses\"",
      "  env_key = \"AAR_TOKEN\"",
      `  # then run with AAR_TOKEN=${token}`,
    );
  }
  if (accounts.antigravity) lines.push("Antigravity:", `  Gateway origin: ${origin}`, "  See docs/antigravity.md for client setup.");
  return lines.join("\n");
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      state: { type: "string" },
      provider: { type: "string" },
      home: { type: "string" },
      helper: { type: "string" },
      "credential-store": { type: "string" },
      claude: { type: "string" },
      codex: { type: "string" },
      antigravity: { type: "string" },
      gateway: { type: "string" },
      "token-file": { type: "string" },
      port: { type: "string" },
      "claude-pool": { type: "string" },
      "codex-pool": { type: "string" },
      "dashboard-port": { type: "string" },
      "no-dashboard": { type: "boolean" },
      "dashboard-public-readonly": { type: "boolean" },
      "no-event-log": { type: "boolean" },
      "public-origin": { type: "string" },
      "public-port": { type: "string" },
      pool: { type: "string", multiple: true },
      dev: { type: "boolean" },
      all: { type: "boolean" },
      none: { type: "boolean" },
      cancel: { type: "boolean" },
      now: { type: "boolean" },
      "quiet-seconds": { type: "string" },
      help: { type: "boolean", short: "h" },
      account: { type: "string", multiple: true },
      "check-login": { type: "boolean" },
      "refresh-usage": { type: "boolean" },
      json: { type: "boolean" },
      browser: { type: "string" },
      lines: { type: "string" },
      follow: { type: "boolean", short: "f" },
      crashes: { type: "boolean" },
      "reset-id": { type: "string" },
      "idempotency-key": { type: "string" },
    },
  });
  const [command, sub, arg] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE + "\n");
    return;
  }
  const store = new StateStore(values.state ? resolve(values.state) : defaultStateDir());

  // Live and offline writes use the same socket owner. Offline administration
  // briefly starts the core; socket ownership prevents a competing writer.
  const administer = async (operation: string, body: object) => {
    if (existsSync(join(store.dir, "control.sock"))) return ownerRequest(store, operation, body);
    if (operation === "accounts/login") throw new Error("Start aar serve or the desktop app before starting an interactive login");
    // A core that does not start was asked nothing.
    const router = await startRouter(store).catch((error: unknown) => {
      throw new OwnerRequestNotSent(error instanceof Error ? error.message : String(error), { cause: error });
    });
    try { return await ownerRequest(store, operation, body); } finally { await router.close(); }
  };

  switch (command) {
    case "antigravity": {
      if (sub !== "bridge" || !values.gateway || !values.home || !values["token-file"]) fail("antigravity bridge requires --gateway, --home and --token-file");
      const { startAntigravityBridge } = await import("./antigravity-client.ts");
      const home = resolve(values.home);
      const bridge = await startAntigravityBridge({ gateway: values.gateway, home, tokenFile: resolve(values["token-file"]), port: values.port === undefined ? 0 : Number(values.port) });
      // The last two make agy read the bridge's marker from the profile's file.
      process.stdout.write(`CLOUD_CODE_URL=${bridge.endpoint}\nGEMINI_HOME=${home}\nAGY_CLI_FORCE_FILE_TOKEN_STORAGE=1\nSSH_CONNECTION='127.0.0.1 0 127.0.0.1 0'\n`);
      const close = () => { void bridge.close().catch(() => { process.exitCode = 1; }); };
      process.once("SIGINT", close);
      process.once("SIGTERM", close);
      return;
    }
    case "doctor": {
      try {
        if (sub !== undefined || (values.account?.length ?? 0) > 1) throw new Error();
        const options = diagnosticOptions({ ...(values.account?.[0] ? { accountId: values.account[0] } : {}),
          ...(values["check-login"] ? { checkLogin: true } : {}), ...(values["refresh-usage"] ? { refreshUsage: true } : {}) });
        let report: DiagnosticReport;
        let reachable = false;
        try { assertPrivatePath(store.dir); assertPrivatePath(join(store.dir, "control.sock"), true); reachable = true; } catch {}
        if (reachable) {
          try { report = await ownerRequest(store, "diagnostics", options); }
          catch { report = await diagnose(store, options); }
        } else report = await diagnose(store, options);
        process.stdout.write(values.json ? JSON.stringify(report, null, 2) + "\n" : report.findings.map(f => `${f.status.toUpperCase()}\t${f.subject}\t${f.code}\t${f.message}`).join("\n") + "\n");
        process.exitCode = report.exitCode;
      } catch {
        process.stderr.write("aar: diagnostics unavailable or invalid arguments; explicit checks require --account ID\n");
        process.exitCode = 2;
      }
      return;
    }
    case "init": {
      store.init();
      process.stdout.write(`state directory: ${store.dir}\n`);
      return;
    }
    case "account": {
      const accounts = store.loadAccounts();
      if (sub === "add") {
        if (!arg) fail("account add requires an id");
        if (!isProvider(values.provider)) fail(`--provider must be one of ${PROVIDERS.join(", ")}`);
        const credentialStore = values["credential-store"];
        if (credentialStore !== undefined && credentialStore !== "file" && credentialStore !== "claude-keychain") {
          fail("--credential-store must be file or claude-keychain");
        }
        if (credentialStore === "claude-keychain" && (values.provider !== "claude" || process.platform !== "darwin")) {
          fail("claude-keychain requires a Claude account on macOS");
        }
        const home = resolve(values.home ?? join(store.profilesDir, arg));
        await administer("accounts/add", { id: arg, provider: values.provider, home, ...(credentialStore ? { credentialStore } : {}), ...(values.helper ? { helper: values.helper } : {}) });
        const account = store.loadAccounts().find(a => a.id === arg)!;
        process.stdout.write(`added ${account.provider} account ${account.id}\nprofile home: ${home}\n\nSign in with the official CLI:\n  ${loginCommand(account)}\n`);
        if (!store.providerEnabled(account.provider)) process.stdout.write(`\n${providerDisabledMessage(account.provider)}.\n`);
        return;
      }
      if (sub === "list") {
        for (const account of accounts) {
          const result = await credentialReaderFor(account.provider, account.home, account.credentialStore)();
          const detail =
            result.status === "ok"
              ? `expires ${result.credential.expiresAt ? new Date(result.credential.expiresAt).toISOString() : "unknown"}`
                + (result.credential.loginExpiresAt ? `; login expires ${new Date(result.credential.loginExpiresAt).toISOString()}` : "")
              : result.reason;
          const helper = account.helper?.kind ?? (account.provider === "claude" ? "claude-cli" : account.provider === "antigravity" ? "agy models" : "none");
          process.stdout.write(`${account.id}\t${account.provider}\t${result.status}\t${detail}\thelper=${helper}\n`);
        }
        return;
      }
      if (sub === "login-command") {
        const account = accounts.find((candidate) => candidate.id === arg) ?? fail(`unknown account ${arg}`);
        process.stdout.write(loginCommand(account) + "\n");
        return;
      }
      if (sub === "quotas") {
        const selected = arg ? [accounts.find((account) => account.id === arg) ?? fail(`unknown account ${arg}`)] : accounts;
        store.init();
        const snapshots = [];
        const readLocal = (account: AccountConfig) => fetchAccountQuotas(account, store.workDir, {
          limitResets: store.loadSettings().limitResets === true,
          providerDisabled: () => store.providerEnabled(account.provider, true) ? undefined : providerDisabledMessage(account.provider),
        });
        let routerReachable = existsSync(join(store.dir, "control.sock"));
        for (const account of selected) {
          if (routerReachable) {
            try {
              snapshots.push(await ownerRequest(store, "accounts/quotas", { id: account.id }));
              continue;
            } catch (error) {
              if (error instanceof ControlError) throw error;
              routerReachable = false;
            }
          }
          snapshots.push(await readLocal(account));
        }
        process.stdout.write(JSON.stringify(snapshots, null, 2) + "\n");
        if (snapshots.some((snapshot) => snapshot.status !== "ok")) process.exitCode = 2;
        return;
      }
      if (sub === "use-reset") {
        if (!arg) fail("account use-reset requires an account id");
        if (positionals.length > 3) fail("account use-reset takes one account id; name a reset with --reset-id");
        const resetId = values["reset-id"];
        // An explicit key, even an empty one, goes to the owner API to be validated, never replaced.
        const idempotencyKey = values["idempotency-key"] ?? randomUUID();
        // Retry and quota commands for the shell: the same state, every value one quoted word, the id after --.
        const state = values.state !== undefined || process.env.AAR_STATE_DIR ? ` --state=${shellQuote(resolve(store.dir))}` : "";
        const retry = `aar${state} account use-reset${resetId !== undefined ? ` --reset-id=${shellQuote(resetId)}` : ""} --idempotency-key=${shellQuote(idempotencyKey)} -- ${shellQuote(arg)}`;
        const checkFirst = `check the account's quota first (aar${state} account quotas -- ${shellQuote(arg)}); if it was not reset, retry with the same key: ${retry}`;
        let result: { outcome: string; message: string; quotaRefreshed: boolean };
        try {
          result = await administer("accounts/use-limit-reset", { id: arg, ...(resetId !== undefined ? { resetId } : {}), idempotencyKey });
        } catch (error) {
          // Refusals and failures before the router was reached are definite: nothing was used.
          if (!ownerOutcomeUnknown(error)) throw error;
          fail(`${error instanceof Error ? error.message : String(error)}; the reset may have been used. To retry, ${checkFirst}`);
        }
        if (values.json) process.stdout.write(JSON.stringify({ ...result, idempotencyKey }, null, 2) + "\n");
        else {
          const lines = [`${result.outcome}: ${result.message}`];
          if (!result.quotaRefreshed) lines.push("quota not reread yet; refresh usage to see the change");
          if (result.outcome === "unconfirmed") lines.push(`idempotency key: ${idempotencyKey}`, `to retry, ${checkFirst}`);
          process.stdout.write(lines.join("\n") + "\n");
        }
        if (result.outcome !== "reset") process.exitCode = 2;
        return;
      }
      fail("account requires add, list, quotas, login-command or use-reset");
    }
    case "terminal-login":
      if (!sub) fail("terminal-login requires an account id");
      await terminalLogin(store, sub, values.browser);
      return;
    case "owner-request":
    case "owner": {
      if (!sub) fail("owner requires an operation (for example overview or pools/save); JSON body on stdin");
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of process.stdin) { size += chunk.length; if (size > 16_384) fail("owner request too large"); chunks.push(Buffer.from(chunk)); }
      const input = Buffer.concat(chunks).toString();
      const result = await (command === "owner-request" ? ownerRequest(store, sub, input.trim() ? JSON.parse(input) : {}) : administer(sub, input.trim() ? JSON.parse(input) : {}));
      process.stdout.write(JSON.stringify(result) + "\n"); return;
    }
    case "renew": {
      const id = sub ?? fail("renew requires an account id");
      const result = await administer("accounts/renew", { id });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n"); if (!result.replaced) process.exitCode = 2; return;
    }
    case "client": {
      const clients = store.loadClients();
      if (sub === "add") {
        if (!arg) fail("client add requires a name");
        if (clients.some((client) => client.name === arg && !client.revokedAt)) fail(`client ${arg} already exists`);
        const accountIds = new Set(store.loadAccounts().map((account) => `${account.provider}:${account.id}`));
        const accounts: Partial<Record<Provider, string>> = {};
        for (const provider of PROVIDERS) {
          const id = values[provider];
          if (id === undefined) continue;
          if (!accountIds.has(`${provider}:${id}`)) fail(`no ${provider} account ${id}`);
          accounts[provider] = id;
        }
        const pools: Partial<Record<Provider, string>> = {};
        const poolNames = (["claude", "codex"] as const).filter((provider) => values[`${provider}-pool`] !== undefined);
        const known = poolNames.length ? ((await administer("overview", {})) as { pools: { id: string; name: string; provider: Provider }[] }).pools : [];
        for (const provider of poolNames) {
          const wanted = values[`${provider}-pool`]!;
          if (accounts[provider]) fail(`choose either --${provider} or --${provider}-pool`);
          const matches = known.filter((pool) => pool.provider === provider && (pool.id === wanted || pool.name === wanted));
          if (matches.length !== 1) fail(matches.length ? `ambiguous ${provider} pool ${wanted}` : `no ${provider} pool ${wanted}`);
          pools[provider] = matches[0]!.id;
        }
        if (!Object.keys({ ...accounts, ...pools }).length) fail("grant at least one account or pool");
        const token = generateGatewayToken();
        const record: GatewayClientRecord = {
          id: randomUUID(),
          name: arg,
          tokenSha256: hashGatewayToken(token),
          createdAt: new Date().toISOString(),
          accounts,
          ...(Object.keys(pools).length ? { pools } : {}),
        };
        store.init();
        await administer("clients/add", { record });
        const config = store.loadConfig();
        const origin = `http://${config.listen.host}:${config.listen.port}`;
        process.stdout.write(
          `client ${record.name} (${record.id})\n\nGateway token (shown once, store it securely):\n  ${token}\n\n${clientSnippets(origin, token, { ...accounts, ...pools })}\n`,
        );
        return;
      }
      if (sub === "list") {
        for (const client of clients) {
          const grants = [
            ...Object.entries(client.accounts).map(([provider, id]) => `${provider}=${id}`),
            ...Object.entries(client.pools ?? {}).map(([provider, id]) => `${provider}=pool:${id}`),
          ].join(",");
          process.stdout.write(`${client.id}\t${client.name}\t${client.revokedAt ? "revoked" : "active"}\t${grants}\n`);
        }
        return;
      }
      if (sub === "revoke") {
        const matches = clients.filter((client) => !client.revokedAt && (client.id === arg || client.name === arg));
        if (matches.length !== 1) fail(matches.length ? "ambiguous client" : `no active client ${arg}`);
        matches[0]!.revokedAt = new Date().toISOString();
        await administer("clients/revoke", { id: matches[0]!.id });
        process.stdout.write(`revoked ${matches[0]!.name}\n`);
        return;
      }
      fail("client requires add, list or revoke");
    }
    case "dashboard": {
      if (!existsSync(join(store.dir, "control.sock"))) fail("the router is not running; start it with aar serve");
      if (sub === "url") {
        const { url, publicUrl, expiresAt } = await ownerRequest(store, "dashboard/code", {});
        process.stdout.write(publicUrl ? `${publicUrl}\n  or on this host: ${url}\n(single use, either address; expires ${expiresAt})\n` : `${url}\n(single use; expires ${expiresAt})\n`);
        return;
      }
      if (sub === "sessions") {
        const { sessions } = await ownerRequest(store, "dashboard/sessions", {});
        for (const s of sessions) process.stdout.write(`${s.id}\tcreated ${s.createdAt}\tlast used ${s.lastUsedAt}\t${s.userAgent ?? ""}\n`);
        if (!sessions.length) process.stdout.write("no dashboard sessions\n");
        return;
      }
      if (sub === "revoke") {
        if (!arg && !values.all) fail("dashboard revoke requires a session id or --all");
        const { revoked } = await ownerRequest(store, "dashboard/revoke", values.all ? {} : { id: arg });
        process.stdout.write(`revoked ${revoked} session${revoked === 1 ? "" : "s"}\n`);
        return;
      }
      fail("dashboard requires url, sessions or revoke");
    }
    case "pairing": {
      if (!existsSync(join(store.dir, "control.sock"))) fail("the router is not running; start it with aar serve");
      if (sub === "list") {
        const { pairings } = await ownerRequest(store, "pairings/list", {}) as { pairings: { id: string; name: string; address: string | null; createdAt: string; expiresAt: string }[] };
        for (const p of pairings) process.stdout.write(`${p.id}\t${p.name}\tfrom ${p.address ?? "unknown"}\trequested ${p.createdAt}\texpires ${p.expiresAt}\n`);
        if (!pairings.length) process.stdout.write("no devices waiting to pair\n");
        return;
      }
      if (sub === "approve") {
        if (!arg) fail("pairing approve requires the code shown on the device");
        const wanted = values.pool ?? [];
        if (values.all && wanted.length) fail("--all cannot be combined with --pool");
        const known = wanted.length ? ((await ownerRequest(store, "overview", {})) as { pools: { id: string; name: string }[] }).pools : [];
        const poolIds = wanted.map(name => {
          const matches = known.filter(pool => pool.id === name || pool.name === name);
          if (matches.length !== 1) fail(matches.length ? `ambiguous pool ${name}` : `no pool ${name}`);
          return matches[0]!.id;
        });
        const { name } = await ownerRequest(store, "pairings/approve", { userCode: arg, poolIds, ...(values.all ? { grantAll: true } : {}) }) as { name: string };
        process.stdout.write(values.all
          ? `paired ${name} with ongoing access to all pools and accounts\n`
          : `paired ${name}${poolIds.length ? ` with ${poolIds.length} pool grant${poolIds.length === 1 ? "" : "s"}` : "; it has no access until you grant pools or run aar connection grant"}\n`);
        return;
      }
      if (sub === "deny") {
        if (!arg) fail("pairing deny requires a request id from aar pairing list");
        await ownerRequest(store, "pairings/deny", { id: arg });
        process.stdout.write("denied\n");
        return;
      }
      fail("pairing requires list, approve or deny");
    }
    case "connection": {
      type OwnerOverview = {
        integrations: { id: string; name: string; revision: number; revoked: boolean; grantAll?: boolean; poolIds: string[]; accountIds: string[] }[];
        pools: { id: string; name: string }[];
        accounts: { id: string }[];
      };
      if (sub === "list") {
        const { integrations } = await administer("overview", {}) as OwnerOverview;
        if (values.json) { process.stdout.write(JSON.stringify(integrations, null, 2) + "\n"); return; }
        for (const i of integrations) {
          const access = i.grantAll ? "all" : ([...i.poolIds.map(id => `pool:${id}`), ...i.accountIds.map(id => `account:${id}`)].join(",") || "none");
          process.stdout.write(`${i.id}\t${i.name}\t${i.revoked ? "revoked" : "active"}\t${access}\n`);
        }
        if (!integrations.length) process.stdout.write("no connections\n");
        return;
      }
      if (sub === "grant") {
        if (!arg) fail("connection grant requires a connection id or name");
        const grantAll = values.all === true;
        const none = values.none === true;
        const wantedPools = values.pool ?? [];
        const wantedAccounts = values.account ?? [];
        if (grantAll && (none || wantedPools.length || wantedAccounts.length)) fail("--all cannot be combined with --none, --pool or --account");
        if (none && (wantedPools.length || wantedAccounts.length)) fail("--none cannot be combined with --pool or --account");
        if (!grantAll && !none && !wantedPools.length && !wantedAccounts.length) fail("connection grant requires --all, --none, --pool or --account");
        const overview = await administer("overview", {}) as OwnerOverview;
        const matches = overview.integrations.filter(i => !i.revoked && (i.id === arg || i.name === arg));
        if (matches.length !== 1) fail(matches.length ? `ambiguous connection ${arg}; pass its id` : `no active connection ${arg}`);
        const target = matches[0]!;
        const poolIds = [...new Set(wantedPools.map(name => {
          const found = overview.pools.filter(pool => pool.id === name || pool.name === name);
          if (found.length !== 1) fail(found.length ? `ambiguous pool ${name}` : `no pool ${name}`);
          return found[0]!.id;
        }))];
        const accountIds = [...new Set(wantedAccounts.map(id => {
          if (!overview.accounts.some(account => account.id === id)) fail(`no account ${id}`);
          return id;
        }))];
        await administer("grants/save", { id: target.id, revision: target.revision, grantAll, poolIds, accountIds });
        process.stdout.write(grantAll
          ? `granted ${target.name} (${target.id}) ongoing access to all pools and accounts\n`
          : none
            ? `removed all grants from ${target.name} (${target.id})\n`
            : `updated ${target.name} (${target.id}): ${poolIds.length} pool grant${poolIds.length === 1 ? "" : "s"}, ${accountIds.length} direct account grant${accountIds.length === 1 ? "" : "s"}\n`);
        return;
      }
      if (sub === "revoke") {
        if (!arg) fail("connection revoke requires a connection id or name");
        const { integrations } = await administer("overview", {}) as OwnerOverview;
        const matches = integrations.filter(i => !i.revoked && (i.id === arg || i.name === arg));
        if (matches.length !== 1) fail(matches.length ? `ambiguous connection ${arg}; pass its id` : `no active connection ${arg}`);
        await administer("integrations/revoke", { id: matches[0]!.id });
        process.stdout.write(`revoked ${matches[0]!.name} (${matches[0]!.id})\n`);
        return;
      }
      fail("connection requires list, grant or revoke");
    }
    case "restart": {
      if (!existsSync(join(store.dir, "control.sock"))) fail("the router is not running; start it with aar serve");
      const quiet = values["quiet-seconds"];
      if (quiet !== undefined && !/^\d{1,3}$/.test(quiet)) fail("--quiet-seconds must be a whole number from 1 to 600");
      if (values.now && (values.cancel || quiet !== undefined)) fail("--now cannot be combined with --cancel or --quiet-seconds");
      const { routerId } = await ownerRequest(store, "overview", {});
      const result = await ownerRequest(store, "restart", { routerId, ...(values.cancel ? { cancel: true } : {}), ...(values.now ? { now: true } : {}), ...(quiet !== undefined ? { quietSeconds: Number(quiet) } : {}) })
        .catch((error: unknown) => {
          if (error instanceof Error && /unknown owner operation/.test(error.message)) fail("this router predates aar restart; stop and start it by hand once");
          throw error;
        });
      if (values.now) {
        // A router that predates --now ignores it and schedules an idle restart instead.
        if (!result.restarting) fail("this router predates aar restart --now; an idle restart is pending instead (aar restart --cancel withdraws it)");
        const deadline = Date.now() + 60_000;
        for (;;) {
          await new Promise(resolve => setTimeout(resolve, 250));
          const overview = await ownerRequest(store, "overview", {}).catch(() => undefined);
          if (overview && overview.pid !== result.pid) { process.stdout.write(`restarted: router process ${result.pid} replaced by ${overview.pid}\n`); return; }
          if (Date.now() > deadline) fail("the router did not answer within 60 seconds of restarting; see aar logs and aar logs --crashes");
        }
      }
      if (values.cancel) process.stdout.write(result.cancelled ? "restart cancelled\n" : "no restart was pending\n");
      else process.stdout.write(`restart pending: aar serve restarts after ${result.quietSeconds} seconds with no requests, usage checks, renewals or sign-ins; aar restart --now restarts at once\n`);
      return;
    }
    case "logs": {
      if (values.crashes) {
        const crashes = readCrashes(store.dir);
        process.stdout.write(crashes.length ? crashes.map(formatCrash).join("\n\n") + "\n" : "no crashes recorded\n");
        return;
      }
      const lines = values.lines ?? "100";
      if (!/^\d{1,6}$/.test(lines) || Number(lines) < 1) fail("--lines must be a whole number of at least 1");
      await showLogs(store.dir, Number(lines), values.follow === true);
      return;
    }
    case "serve":
    case "desktop-serve": {
      const desktop = command === "desktop-serve";
      if (!desktop && process.env.AAR_SERVE_CHILD !== "1") return supervise(store.dir);
      store.init();
      installLogFile(store.dir);
      // The desktop app uses its private socket; only the CLI opens the web dashboard.
      let dashboard: { port: number; dev?: boolean; publicReadonly?: boolean } | undefined;
      if (!desktop && !values["no-dashboard"]) {
        const raw = values["dashboard-port"] ?? process.env.AAR_DASHBOARD_PORT;
        if (raw !== undefined && (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535)) fail("dashboard port must be a number from 0 to 65535");
        // A test configuration with an ephemeral inference port gets an ephemeral dashboard too.
        dashboard = { port: raw !== undefined ? Number(raw) : store.loadConfig().listen.port === 0 ? 0 : DEFAULT_DASHBOARD_PORT, dev: values.dev === true, publicReadonly: values["dashboard-public-readonly"] === true };
      }
      let publicListener: { origin: string; port: number } | undefined;
      const publicOrigin = values["public-origin"] ?? process.env.AAR_PUBLIC_ORIGIN;
      if (!desktop && publicOrigin) {
        try { parsePublicOrigin(publicOrigin); } catch (error) { fail((error as Error).message); }
        const raw = values["public-port"] ?? process.env.AAR_PUBLIC_PORT;
        if (raw !== undefined && (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535)) fail("public port must be a number from 0 to 65535");
        publicListener = { origin: publicOrigin, port: raw !== undefined ? Number(raw) : DEFAULT_PUBLIC_PORT };
      } else if (values["public-port"] !== undefined) fail("--public-port needs --public-origin");
      let parentClosed = false;
      let router: Awaited<ReturnType<typeof startRouter>> | undefined;
      let stopping = false, restarting = false;
      const shutdown = () => {
        parentClosed = true;
        // A signal during a restart's drain stops instead and interrupts the drain.
        restarting = false;
        // Ctrl-C under npm arrives twice (from the terminal and forwarded by
        // npm). Repeats must not interrupt cleanup and strand the sockets.
        if (!router || stopping) return;
        stopping = true;
        void router.close(true).then(() => process.exit(0));
        setTimeout(() => process.exit(1), 10_000).unref();
      };
      if (desktop) {
        // The app holds this private pipe open. EOF also covers app crashes.
        process.stdin.on("end", shutdown);
        process.stdin.resume();
      } else {
        // Under the serve parent: losing it, even to SIGKILL, stops the router.
        process.on("disconnect", shutdown);
        process.channel?.unref();
      }
      // Unforced, waits for accepted streams (the owner calls it once idle); forced, cuts them off.
      const restart = { note: (message: string) => process.stdout.write(`aar: ${message}\n`), check: checkCodeLoads,
        now: (force: boolean) => {
          if (!router || stopping || restarting) return;
          restarting = true; void router.close(force);
          if (force) setTimeout(() => process.exit(RESTART_EXIT_CODE), 10_000).unref();
        } };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      installCrashHandler(store.dir, () => router?.events?.flush());
      try { router = await startRouter(store, {}, { desktop, recoverStaleSocket: true, cancelProcesses: stopManagedProcesses, onClosed: () => process.exit(restarting ? RESTART_EXIT_CODE : 0), ...(desktop ? {} : { restart }), ...(dashboard ? { dashboard } : {}), ...(publicListener ? { public: publicListener } : {}), ...(values["no-event-log"] ? { eventLog: false } : {}) }); }
      catch (error) {
        if (desktop) { process.stderr.write(`AAR_STARTUP_ERROR:${JSON.stringify({ message: desktopStartupError(error) })}\n`); process.exit(1); }
        throw error;
      }
      if (router.public) process.stdout.write(`Public origin: ${router.public.origin} (proxy it to 127.0.0.1:${router.public.port})\n`);
      if (router.dashboard) {
        const { url, publicUrl } = router.dashboard.mintCode();
        process.stdout.write(`Web dashboard: ${publicUrl ?? url}\n${publicUrl ? `  or on this host: ${url}\n` : ""}  This link signs in one browser. Run \`aar dashboard url\` for another.\n`);
        if (dashboard?.publicReadonly) process.stdout.write(`  View without signing in: ${router.dashboard.origin}/ (view only)\n`);
        if (dashboard?.dev) process.stdout.write("  Dev mode: signed-in browsers reload when the UI build in ui/dist changes.\n");
      }
      process.send?.(READY_MESSAGE);
      if (parentClosed) shutdown();
      return;
    }
    default:
      fail(`unknown command ${command}\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));

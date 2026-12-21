// Local owner authority. Never expose this credential or raw CLI output to a web view.
import { discoverProfiles, inspectProfile, physicalHome, profileHome, profileStore } from "./profiles.ts";
import { deleteProfile, profileRemoval } from "./profile-removal.ts";
import { TerminalLogin } from "./terminal-login.ts";
import type { CacheHealthReport } from "./cache-health.ts";
import { diagnose, diagnosticOptions } from "./diagnostics.ts";
import { BUILD_INFO } from "./build-info.ts";
import { acknowledgeCrashes, summarize, unacknowledgedCrashes } from "./crash.ts";
import { providerExecutable } from "./platform.ts";
import { log } from "./log.ts";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { COMPRESSION_CHOICES, type RequestCompression } from "./compression.ts";
import { MAX_RETENTION_DAYS } from "./history.ts";
import { PRICES_SOURCE } from "./prices-data.ts";
import { COUNTERS, isMetric, isRange, isScope, RANGES, type Metrics } from "./metrics.ts";
import { ControlError, providerDisabled, UNEXPECTED_CONTROL_ERROR, type ControlRegistry } from "./control.ts";
import { CredentialCoordinator } from "./coordinator.ts";
import { credentialReaderFor } from "./credentials.ts";
import { accountHelper } from "./helpers.ts";
import type { PoolEvidence } from "./pools.ts";
import { CLAUDE_FABLE_WEEKLY_BUCKET, LIMIT_RESET_ID, LimitResetUseError, type LimitResetOutcome, type LimitResetRequest, type LimitResetUse, type QuotaSnapshot } from "./quotas.ts";
import { accountEnv, helperEnv, startBounded, type BoundedProcess } from "./process.ts";
import { ensurePrivateDir, isUsageCeiling, type StateStore, validateAccounts } from "./state.ts";
import { EXPERIMENTAL_PROVIDERS, isExperimentalProvider, isProvider, type AccountConfig, type GatewayClientRecord } from "./types.ts";

export function ownerToken(store: StateStore, create = false): string {
  const path = join(store.dir, "owner.key");
  if (create && !existsSync(path))
    writeFileSync(path, `aar_owner_${randomBytes(32).toString("base64url")}`, {
      flag: "wx",
      mode: 0o600,
    });
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw new Error("insecure owner credential");
  const token = readFileSync(path, "utf8");
  if (!/^aar_owner_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("invalid owner credential");
  return token;
}

/** Quotes a value as one POSIX shell word that the shell does not interpret. */
export const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

/** The official CLI login command for a profile, for copy-paste sign-in. */
export function loginCommand(account: AccountConfig): string {
  const quote = shellQuote;
  const home = quote(account.home);
  if (account.provider === "codex") {
    return `env -u OPENAI_BASE_URL -u OPENAI_API_KEY -u CODEX_API_KEY CODEX_HOME=${home} codex login`;
  }
  if (account.provider === "antigravity") return `env -i PATH="$PATH" HOME=${home} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' AGY_CLI_DISABLE_AUTO_UPDATE=1 agy acp --login`;
  if (account.credentialStore === "claude-keychain-default") return `env -i PATH="$PATH" HOME=${quote(dirname(account.home))} USER=${quote(userInfo().username)} claude auth login --claudeai`;
  return `env -i PATH="$PATH" HOME="$HOME" USER=${quote(userInfo().username)} CLAUDE_CONFIG_DIR=${home} claude auth login --claudeai`;
}

/** The running web dashboard, when one is enabled. */
export interface DashboardControl {
  origin: string;
  mintCode(): { url: string; publicUrl?: string; expiresAt: string };
  sessions(): object[];
  revoke(id?: string): number;
}

/** An owner request that failed before it reached the router: the router was asked nothing. */
export class OwnerRequestNotSent extends Error {}

/**
 * Whether an owner request's failure leaves its effect unknown: it may have
 * reached the router, and been acted on, without an answer arriving. Router
 * refusals and failures before connecting are definite.
 */
export function ownerOutcomeUnknown(error: unknown): boolean {
  if (error instanceof OwnerRequestNotSent) return false;
  if (error instanceof ControlError) return error.status === 503 && error.message === UNEXPECTED_CONTROL_ERROR;
  return true;
}

export function ownerRequest(
  store: StateStore,
  operation: string,
  body: object = {},
): Promise<any> {
  if (!/^[a-z/-]+$/.test(operation)) return Promise.reject(new OwnerRequestNotSent("invalid owner operation"));
  let token: string;
  try { token = ownerToken(store); } catch (error) { return Promise.reject(new OwnerRequestNotSent((error as Error).message, { cause: error })); }
  // Until the socket connects, nothing can have reached the router.
  let connected = false;
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath: join(store.dir, "control.sock"),
        path: `/v1/owner/${operation}`,
        method: "POST",
        headers: {
          host: "localhost",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
      },
      (response) => {
        let size = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) response.destroy(new Error("owner response too large"));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          let value;
          // A parse error would quote the reply; this message never does.
          try { value = JSON.parse(Buffer.concat(chunks).toString()); }
          catch { reject(new Error(`owner reply was not valid JSON (HTTP ${response.statusCode})`)); return; }
          if (response.statusCode === 200) resolve(value);
          else reject(new ControlError(response.statusCode ?? 503, typeof value?.error === "string" ? value.error : "owner operation failed"));
        });
      },
    );
    const timeoutMs = operation === "accounts/use-limit-reset" ? LIMIT_RESET_OPERATION_MS + 5_000
      : ["accounts/quotas", "accounts/refresh", "accounts/renew", "diagnostics"].includes(operation) ? 45_000 : 20_000;
    const timer = setTimeout(() => request.destroy(new Error("owner request timed out")), timeoutMs);
    request.once("close", () => clearTimeout(timer));
    request.once("socket", (socket) => {
      if (!socket.connecting) connected = true;
      else socket.once("connect", () => { connected = true; });
    });
    request.on("error", (error) => reject(connected ? error : new OwnerRequestNotSent(error.message, { cause: error })));
    request.end(JSON.stringify(body));
  });
}

/** How the router stops and, under `aar serve`, restarts itself. `busy` excludes
 * the owner call being served unless asked not to. */
export interface OwnerLifecycle {
  active(): number;
  busy?(excludingCaller?: boolean): number;
  stop(force?: boolean): void;
  /** `now(true)` cuts open requests off; `check` rejects when the current code fails to load. */
  restart?: { now(force: boolean): void; note(message: string): void; check(): Promise<void> };
}
/** A requested restart waits for this long with no work of any kind. */
export const RESTART_QUIET_MS = 5_000;
const RESTART_POLL_MS = 500;
const CACHE_HEALTH_TTL_MS = 30_000;
/** While a dashboard stays open, it reprobes an account's quota at most this often. */
export const DISPLAY_QUOTA_STALE_MS = 2 * 60_000;
/** Opening the dashboard, or returning to its tab, reprobes readings this old. A failed
 * attempt counts as a reading, so reconnects and tab switches cannot probe an account more
 * than once in this interval. */
export const DISPLAY_QUOTA_OPEN_STALE_MS = 60_000;
/** The dashboard's Refresh button reprobes readings this old, so repeated clicks cannot hammer upstream. */
export const MANUAL_QUOTA_STALE_MS = 10_000;
/** After a provider refuses a request with 429, its quota is reread at most this often per account. */
export const REJECTION_QUOTA_PROBE_MS = 60_000;
/** Display probes in flight at once, across accounts. */
const DISPLAY_QUOTA_CONCURRENCY = 4;
export interface StaleQuotaOptions {
  /** Probe readings at least this old; DISPLAY_QUOTA_STALE_MS by default. */
  staleMs?: number;
}

/** The answer to `accounts/use-limit-reset`. */
export interface UseLimitResetResult {
  accountId: string;
  provider: "claude" | "codex";
  outcome: LimitResetOutcome;
  message: string;
  /** The account's quota, limit resets included, was read again after the provider answered. */
  quotaRefreshed: boolean;
}
/** Caller-chosen key for one attempt: printable ASCII without spaces, such as a UUID. */
const IDEMPOTENCY_KEY = /^[!-~]{8,128}$/;
/**
 * Budget for `accounts/use-limit-reset`: a Claude token renewal (30 s), the
 * provider call and the quota reread (up to 30 s each, after waiting for the
 * account's auth lock). The control socket and `ownerRequest` allow this long.
 */
export const LIMIT_RESET_OPERATION_MS = 120_000;

export class OwnerService {
  /** Optional services attached after construction by the runtime. */
  extensions: { metrics?: Metrics; dashboard?: DashboardControl; publicOrigin?: string; readQuotas?: (account: AccountConfig) => Promise<QuotaSnapshot>;
    /** Uses one granted limit reset with the provider; settings and account state are checked first. */
    useLimitReset?: (account: AccountConfig, request: LimitResetRequest) => Promise<LimitResetUse>;
    /** Tells live dashboards that quota changed, as each owner-started probe settles. */
    notifyChange?: () => void } = {};
  private readonly token: string;
  private readonly store: StateStore;
  private readonly registry: ControlRegistry;
  private readonly coordinators: Map<string, CredentialCoordinator>;
  private readonly evidence: PoolEvidence;
  private readonly invalidate: (id: string) => void;
  private readonly origin: string;
  private readonly lifecycle: OwnerLifecycle;
  private cacheHealthSnapshot: { at: number; report: CacheHealthReport | undefined } | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  /** The pending idle restart, from request until it restarts or is cancelled,
   * including while it checks the new code; a later request or cancel replaces it. */
  private pendingRestart: object | undefined;
  /** Accounts waiting for a display probe, each with the age that makes it due. */
  private readonly displayQueue = new Map<string, { staleMs: number; settled: () => void }>();
  private displayWorkers = 0;
  /** Owner-started probes per account, waiting for a read slot or reading now. */
  private readonly checking = new Map<string, number>();
  /** When each account's last post-rejection read began, and accounts with one pending. */
  private readonly rejectionProbes = new Map<string, number>();
  private readonly rejectionPending = new Set<string>();
  /** Accounts with a limit reset being used now: one at a time per account. */
  private readonly redeeming = new Set<string>();
  /** Set while `restart --now` decides to restart: no new limit-reset use starts. */
  private redeemBlocked = false;
  /** Set once the router is stopping or restarting: no new probes start. */
  private closing = false;
  private readonly terminals = new Map<string, TerminalLogin>();
  private readonly logins = new Map<
    string,
    {
      process: BoundedProcess;
      status: "running" | "complete" | "failed" | "cancelled";
      url?: string;
    }
  >();
  constructor(
    store: StateStore,
    registry: ControlRegistry,
    coordinators: Map<string, CredentialCoordinator>,
    evidence: PoolEvidence,
    invalidate: (id: string) => void,
    origin: string,
    lifecycle: OwnerLifecycle,
  ) {
    this.store = store;
    this.registry = registry;
    this.coordinators = coordinators;
    this.evidence = evidence;
    this.invalidate = invalidate;
    this.origin = origin;
    this.lifecycle = lifecycle;
    this.token = ownerToken(store, true);
  }
  authenticate(header: string | undefined): void {
    const expected = Buffer.from(`Bearer ${this.token}`),
      received = Buffer.from(header ?? "");
    if (expected.length !== received.length || !timingSafeEqual(expected, received))
      throw new ControlError(401, "local owner credential required");
  }
  private account(body: Record<string, unknown>): AccountConfig {
    return (
      this.store.loadAccounts().find((a) => a.id === body.id) ??
      (() => {
        throw new ControlError(404, "account not found");
      })()
    );
  }
  private metrics(): Metrics {
    return this.extensions.metrics ?? (() => { throw new ControlError(409, "traffic metrics unavailable"); })();
  }
  private cacheHealth(force = false): CacheHealthReport | undefined {
    const now = Date.now();
    const cached = this.cacheHealthSnapshot;
    if (!force && cached && now >= cached.at && now - cached.at < CACHE_HEALTH_TTL_MS) return cached.report;
    let report: CacheHealthReport | undefined;
    try { report = this.extensions.metrics?.cacheHealth(now); }
    catch { /* History is best effort and its failure must not break overview. */ }
    this.cacheHealthSnapshot = { at: now, report };
    return report;
  }
  private nickname(value: unknown): string {
    if (typeof value !== "string" || value.length > 80 || /[\x00-\x1f\x7f]/.test(value)) throw new ControlError(400, "nickname must be at most 80 characters without control characters");
    return value.trim();
  }
  private coordinator(account: AccountConfig): CredentialCoordinator {
    return new CredentialCoordinator({
      account,
      read: credentialReaderFor(account.provider, account.home, account.credentialStore),
      helper: accountHelper(account),
      helperContext: { workDir: this.store.workDir, routerOrigin: this.origin },
      enabled: () => this.store.providerEnabled(account.provider),
      onStatusChange: () => this.registry.onChange?.(),
    });
  }
  async operation(operation: string, body: Record<string, unknown>): Promise<object> {
    if (operation === "diagnostics") {
      let options;
      try { options = diagnosticOptions(body); } catch { throw new ControlError(400, "Choose an account for explicit diagnostic checks; options must be valid"); }
      return diagnose(this.store, options, {
        signIn: async account => {
          const current = this.account({ id: account.id });
          return (await (this.coordinators.get(current.id) ?? this.coordinator(current)).signIn()).state;
        },
        refresh: async account => {
          const current = this.account({ id: account.id });
          if (current.enabled === false) throw new Error("Account disabled");
          await this.evidence.refresh(current.id);
          if (this.evidence.get(current.id).error) throw new Error("Metadata unavailable");
        },
        observation: id => this.evidence.get(id),
        status: id => this.coordinators.get(id)?.status(),
        cacheHealth: () => this.cacheHealth(),
      });
    }
    if (operation === "providers") {
      const providers = await Promise.all(
        (["claude", "codex", "antigravity"] as const).map(async (provider) => {
          const probe = startBounded({
            command: providerExecutable(provider),
            args: ["--version"],
            env: helperEnv(provider, this.store.workDir),
            cwd: this.store.workDir,
            timeoutMs: 3000,
            maxStderrBytes: 0,
          });
          let output = "";
          probe.child.stdout?.on("data", (chunk: Buffer) => {
            if (output.length < 256) output += chunk.toString().slice(0, 256 - output.length);
          });
          probe.child.stdin?.end();
          const result = await probe.done;
          return {
            provider,
            available: result.code === 0,
            version: result.code === 0 ? (output.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null) : null,
          };
        }),
      );
      return { providers };
    }
    if (operation === "clients/add") {
      const record = body.record as GatewayClientRecord | undefined;
      if (
        !record ||
        typeof record.id !== "string" ||
        typeof record.name !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.tokenSha256) ||
        !record.accounts ||
        (record.pools !== undefined && (typeof record.pools !== "object" || Array.isArray(record.pools))) ||
        !Object.keys({ ...record.accounts, ...record.pools }).length
      )
        throw new ControlError(400, "invalid client");
      for (const [provider, id] of Object.entries(record.accounts))
        if (
          !this.store
            .loadAccounts()
            .some((a) => a.id === id && a.provider === provider && a.enabled !== false)
        )
          throw new ControlError(400, "invalid client account");
      for (const [provider, id] of Object.entries(record.pools ?? {}))
        if (provider in record.accounts || !this.registry.pools().some((p) => p.id === id && p.provider === provider))
          throw new ControlError(400, "invalid client pool");
      const clients = this.store.loadClients();
      if (clients.some((c) => c.id === record.id)) throw new ControlError(409, "client exists");
      this.store.saveClients([...clients, record]);
      return { added: true };
    }
    if (operation === "clients/revoke") {
      const clients = this.store.loadClients(),
        client = clients.find((c) => c.id === body.id);
      if (!client) throw new ControlError(404, "client not found");
      client.revokedAt = new Date().toISOString();
      this.store.saveClients(clients);
      return { revoked: true };
    }
    if (operation === "cache/health") return this.cacheHealth(true) ?? { available: false };
    if (operation === "overview")
      return {
        ...this.registry.overview(undefined, this.evidence),
        routerId: this.registry.routerId,
        pid: process.pid,
        build: BUILD_INFO,
        node: process.version,
        origin: this.origin,
        activeRequests: this.lifecycle.active(),
        showFableQuota: this.store.loadSettings().showFableQuota !== false,
        limitResetsEnabled: this.store.loadSettings().limitResets === true,
        claudeLimitResetRedeem: this.store.loadSettings().claudeLimitResetRedeem === true,
        integrations: this.registry.ownerIntegrations(),
        pairings: this.registry.pendingPairings(),
        ...(this.extensions.publicOrigin ? { publicOrigin: this.extensions.publicOrigin } : {}),
        logins: [...this.logins, ...this.terminals].map(([id, login]) => ({ id, status: login.status })),
        cacheHealth: this.cacheHealth(),
        crashes: unacknowledgedCrashes(this.store.dir).map(summarize),
      };
    if (operation === "crashes/acknowledge") {
      if (typeof body.id !== "string" || !acknowledgeCrashes(this.store.dir, body.id)) throw new ControlError(404, "crash not found");
      return { acknowledged: true };
    }
    if (operation === "metrics/snapshot") return this.metrics().snapshot();
    if (operation === "metrics/history") {
      const range = body.range ?? "10m", scope = body.scope ?? "all", metrics = body.metrics ?? [...COUNTERS], after = body.after;
      if (!isRange(range)) throw new ControlError(400, "invalid range");
      if (!isScope(scope)) throw new ControlError(400, "invalid scope");
      if (!Array.isArray(metrics) || metrics.length > 16 || metrics.some(m => m !== "quota" && !isMetric(m))) throw new ControlError(400, "invalid metrics");
      if (after !== undefined && !Number.isSafeInteger(after)) throw new ControlError(400, "invalid after");
      return this.metrics().history(range, scope, metrics as string[], after as number | undefined);
    }
    if (operation === "requests/recent") {
      if (body.after !== undefined && !Number.isSafeInteger(body.after)) throw new ControlError(400, "invalid after");
      return { requests: this.metrics().recentRequests(body.after as number | undefined) };
    }
    if (operation === "sessions/recent") {
      // Sessions active within the dashboard's selected range, narrowed by its scope.
      const range = body.range ?? "1h", scope = body.scope ?? "all";
      if (!isRange(range)) throw new ControlError(400, "invalid range");
      if (!isScope(scope)) throw new ControlError(400, "invalid scope");
      const since = Date.now() - RANGES[range].count * RANGES[range].bucketMs;
      const filter = scope.startsWith("account:") ? { accountId: scope.slice(8) } : scope.startsWith("pool:") ? { poolId: scope.slice(5) } : {};
      return { stored: this.metrics().historyStored(), sessions: this.metrics().sessions(since, filter) };
    }
    if (operation === "history/cost") {
      // Estimated cost at API rates of requests finished within the selected range and scope.
      const range = body.range ?? "1h", scope = body.scope ?? "all";
      if (!isRange(range)) throw new ControlError(400, "invalid range");
      if (!isScope(scope)) throw new ControlError(400, "invalid scope");
      const since = Date.now() - RANGES[range].count * RANGES[range].bucketMs;
      const filter = scope.startsWith("account:") ? { accountId: scope.slice(8) } : scope.startsWith("pool:") ? { poolId: scope.slice(5) } : {};
      return { summary: this.metrics().costSummary(since, filter), prices: PRICES_SOURCE };
    }
    if (operation === "settings/request-compression") {
      // Off passes request bodies through; see docs/compression.md.
      const current = this.store.loadSettings();
      if (body.provider !== undefined || body.value !== undefined) {
        const provider = body.provider, value = body.value;
        if (provider !== "claude" && provider !== "codex") throw new ControlError(400, "invalid provider");
        if (typeof value !== "string" || !(COMPRESSION_CHOICES[provider] as readonly string[]).includes(value)) throw new ControlError(400, `compression for ${provider} must be one of ${COMPRESSION_CHOICES[provider].join(", ")}`);
        this.store.saveSettings({ ...current, requestCompression: { ...current.requestCompression, [provider]: value as RequestCompression } });
      }
      const saved = this.store.loadSettings().requestCompression;
      return { requestCompression: { claude: saved.claude ?? "off", codex: saved.codex ?? "off" }, choices: COMPRESSION_CHOICES };
    }
    if (operation === "settings/limit-resets") {
      // Off by default: Claude's source is an undocumented endpoint. See docs/sources.md.
      const current = this.store.loadSettings();
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") throw new ControlError(400, "enabled must be true or false");
        const { limitResets: _previous, ...rest } = current;
        this.store.saveSettings(body.enabled ? { ...rest, limitResets: true } : rest);
      }
      return { enabled: this.store.loadSettings().limitResets === true };
    }
    if (operation === "settings/claude-limit-reset-redeem") {
      // Off by default: Claude's claim endpoint is undocumented. Using a reset also needs Show limit resets.
      const { claudeLimitResetRedeem: _previous, ...rest } = this.store.loadSettings();
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") throw new ControlError(400, "enabled must be true or false");
        this.store.saveSettings(body.enabled ? { ...rest, claudeLimitResetRedeem: true } : rest);
      }
      return { enabled: this.store.loadSettings().claudeLimitResetRedeem === true };
    }
    if (operation === "accounts/use-limit-reset") return this.useLimitReset(body);
    if (operation === "settings/show-fable-quota") {
      const { showFableQuota, ...rest } = this.store.loadSettings();
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") throw new ControlError(400, "enabled must be true or false");
        if ((showFableQuota !== false) !== body.enabled) {
          this.store.saveSettings(body.enabled ? rest : { ...rest, showFableQuota: false });
        }
      }
      return { enabled: this.store.loadSettings().showFableQuota !== false };
    }
    if (operation === "settings/experimental-providers") {
      // Off by default. Turning a provider on or off changes no account, pool, grant or pin; see docs/antigravity.md.
      if (body.provider !== undefined || body.enabled !== undefined) {
        const provider = body.provider;
        if (!isExperimentalProvider(provider)) throw new ControlError(400, "invalid experimental provider");
        if (typeof body.enabled !== "boolean") throw new ControlError(400, "enabled must be true or false");
        const { experimentalProviders = {}, ...rest } = this.store.loadSettings();
        if ((experimentalProviders[provider] === true) !== body.enabled) {
          const { [provider]: _previous, ...others } = experimentalProviders;
          const next = body.enabled ? { ...others, [provider]: true as const } : others;
          this.store.saveSettings(Object.keys(next).length ? { ...rest, experimentalProviders: next } : rest);
          // Forget what was read or refused under the other setting.
          for (const account of this.store.loadAccounts()) if (account.provider === provider) {
            if (!body.enabled) this.coordinators.get(account.id)?.cancelProfileProbe();
            this.invalidate(account.id);
          }
        }
      }
      return { providers: Object.fromEntries(EXPERIMENTAL_PROVIDERS.map(p => [p, this.store.providerEnabled(p)])) };
    }
    if (operation === "settings/retry-antigravity-not-found") {
      // Temporary workaround, on by default; remove once Antigravity stops returning transient NOT_FOUND 404s.
      const { retryAntigravityNotFound, ...rest } = this.store.loadSettings();
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") throw new ControlError(400, "enabled must be true or false");
        if ((retryAntigravityNotFound !== false) !== body.enabled) {
          this.store.saveSettings(body.enabled ? rest : { ...rest, retryAntigravityNotFound: false });
        }
      }
      return { enabled: this.store.loadSettings().retryAntigravityNotFound !== false };
    }
    // retentionDays null keeps history forever.
    const retention = () => ({ stored: this.metrics().historyStored(), retentionDays: this.metrics().retentionDays(), maxRetentionDays: MAX_RETENTION_DAYS });
    if (operation === "history/settings") return retention();
    if (operation === "history/set-retention") {
      const days = body.retentionDays;
      if (days !== null && (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_RETENTION_DAYS)) throw new ControlError(400, `retentionDays must be a whole number from 1 to ${MAX_RETENTION_DAYS}, or null to keep history forever`);
      if (!this.metrics().historyStored()) throw new ControlError(409, "history is not stored on this router");
      this.metrics().setRetentionDays(days as number | null);
      return retention();
    }
    if (operation === "accounts/login-command") {
      const account = this.account(body);
      return { id: account.id, command: loginCommand(account) };
    }
    if (operation.startsWith("dashboard/")) {
      const dashboard = this.extensions.dashboard ?? (() => { throw new ControlError(409, "The web dashboard is not running; start aar serve without --no-dashboard"); })();
      if (operation === "dashboard/code") return dashboard.mintCode();
      if (operation === "dashboard/sessions") return { origin: dashboard.origin, sessions: dashboard.sessions() };
      if (operation === "dashboard/revoke") {
        if (body.id !== undefined && (typeof body.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id))) throw new ControlError(400, "invalid session");
        return { revoked: dashboard.revoke(body.id as string | undefined) };
      }
    }
    if (operation === "pools/save") return this.registry.savePool(body);
    if (operation === "pools/remove") return this.registry.removePool(body);
    if (operation === "grants/save") return this.registry.grant(body);
    if (operation === "pairings/list") return { pairings: this.registry.pendingPairings() };
    if (operation === "pairings/approve") return this.registry.approvePairing(body);
    if (operation === "pairings/deny") return this.registry.denyPairing(body);
    if (operation === "integrations/revoke") {
      const integration = this.registry.ownerIntegrations().find((i) => i.id === body.id);
      if (!integration) throw new ControlError(404, "integration not found");
      return this.registry.revokeById(integration.id);
    }
    if (operation === "accounts/set-nickname") {
      const account = this.account(body);
      if (body.revision !== (account.revision ?? 0)) throw new ControlError(409, "account changed; reload before editing");
      const nickname = this.nickname(body.nickname);
      const next = { ...account, revision: (account.revision ?? 0) + 1 };
      if (nickname) next.nickname = nickname; else delete next.nickname;
      this.store.saveAccounts(this.store.loadAccounts().map(a => a.id === next.id ? next : a));
      return { updated: true };
    }
    if (operation === "accounts/set-usage-ceiling") {
      const account = this.account(body);
      if (body.revision !== (account.revision ?? 0)) throw new ControlError(409, "account changed; reload before editing");
      const ceiling = Object.fromEntries(["shortPercent", "weeklyPercent"].filter(k => body[k] !== undefined && body[k] !== null).map(k => [k, body[k]]));
      if (Object.keys(ceiling).length && !isUsageCeiling(ceiling)) throw new ControlError(400, "usage ceiling percentages must be whole numbers from 1 to 99");
      const next = { ...account, revision: (account.revision ?? 0) + 1 };
      if (Object.keys(ceiling).length) next.usageCeiling = ceiling; else delete next.usageCeiling;
      this.store.saveAccounts(this.store.loadAccounts().map(a => a.id === next.id ? next : a));
      return { updated: true, usageCeiling: next.usageCeiling ?? null };
    }
    if (operation === "accounts/set-credit-use") {
      const account = this.account(body);
      if (body.revision !== (account.revision ?? 0)) throw new ControlError(409, "account changed; reload before editing");
      if (typeof body.allowCredits !== "boolean") throw new ControlError(400, "allowCredits must be true or false");
      if (account.provider !== "codex") throw new ControlError(400, "credit use applies only to Codex accounts");
      const next = { ...account, revision: (account.revision ?? 0) + 1 };
      if (body.allowCredits) delete next.blockCredits; else next.blockCredits = true as const;
      this.store.saveAccounts(this.store.loadAccounts().map(a => a.id === next.id ? next : a));
      return { updated: true, allowCredits: body.allowCredits };
    }
    if (operation === "profiles/discover" || operation === "profiles/inspect") {
      if (!isProvider(body.provider)) throw new ControlError(400, "invalid provider");
      if (operation === "profiles/discover") return { profiles: discoverProfiles(body.provider).map(p => ({ ...p, enrolled: this.store.loadAccounts().some(a => physicalHome(a.home) === physicalHome(p.home)) })) };
      const home = profileHome(body.home), credentialStore = profileStore(body.provider, home, body.credentialStore);
      return inspectProfile({ id: "preview", provider: body.provider, home, credentialStore });
    }
    if (operation === "accounts/add") {
      if (body.id === undefined) body.id = randomUUID();
      if (
        typeof body.id !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,62}$/.test(body.id) ||
        !isProvider(body.provider)
      )
        throw new ControlError(400, "invalid account id or provider");
      if (this.store.removedAccountIds().includes(body.id as string)) throw new ControlError(409, "account identity was removed; choose a new ID");
      let accounts = this.store.loadAccounts();
      if (accounts.length >= 256) throw new ControlError(409, "account limit reached");
      if (typeof body.home === "string" && body.home.startsWith("~/")) body.home = join(homedir(), body.home.slice(2));
      if (body.home !== undefined && (typeof body.home !== "string" || !isAbsolute(body.home))) throw new ControlError(400, "profile folder must be an absolute path");
      const home =
        body.home === undefined
          ? join(this.store.profilesDir, body.id)
          : typeof body.home === "string"
            ? resolve(body.home)
            : "";
      if (body.enrollment !== undefined && body.enrollment !== "existing") throw new ControlError(400, "invalid enrollment mode");
      if (body.enrollment === "existing" && body.home === undefined) throw new ControlError(400, "Choose an existing profile folder");
      const account: AccountConfig = { id: body.id, provider: body.provider, home, revision: 1 };
      const nickname = this.nickname(body.nickname ?? "");
      if (nickname) account.nickname = nickname;
      if (body.enrollment === "existing") {
        account.home = profileHome(body.home);
        account.enrollment = "existing";
        account.credentialStore = profileStore(account.provider, account.home, body.credentialStore);
        const preview = await inspectProfile(account);
        if (!preview.canEnroll) throw new ControlError(409, preview.detail);
        // Inspection awaits I/O. Reload before publishing to retain concurrent owner edits.
        accounts = this.store.loadAccounts();
        if (accounts.length >= 256) throw new ControlError(409, "account limit reached");
      } else if (body.credentialStore !== undefined) {
        if (
          body.credentialStore !== "file" &&
          !(
            body.credentialStore === "claude-keychain" &&
            body.provider === "claude" &&
            process.platform === "darwin"
          )
        )
          throw new ControlError(400, "invalid credential store");
        account.credentialStore = body.credentialStore;
      }
      if (body.helper !== undefined && body.helper !== "none" && body.helper !== "codex-app-server" && body.helper !== "claude-cli")
        throw new ControlError(400, "invalid helper");
      if (
        body.helper === "codex-app-server" ||
        (body.helper === undefined && body.provider === "codex")
      )
        account.helper = { kind: "codex-app-server" };
      else if (body.helper === "claude-cli") account.helper = { kind: "claude-cli" };
      else if (body.helper === "none" && body.provider !== "codex") account.helper = { kind: "none" };
      if (accounts.some(a => physicalHome(a.home) === physicalHome(account.home))) throw new ControlError(409, "profile is already enrolled");
      try {
        validateAccounts([...accounts, account]);
      } catch {
        throw new ControlError(409, "account id or profile is already enrolled, or invalid");
      }
      if (!account.enrollment) ensurePrivateDir(home);
      if (!account.enrollment && account.provider === "codex" && !existsSync(join(home, "config.toml")))
        writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n', {
          flag: "wx",
          mode: 0o600,
        });
      const coordinator = this.coordinator(account);
      this.store.saveAccounts([...accounts, account]);
      this.coordinators.set(account.id, coordinator);
      this.invalidate(account.id);
      return { id: account.id, provider: account.provider, revision: 1 };
    }
    if (operation === "accounts/removal-preview") {
      const account = this.account(body);
      return { id: account.id, revision: account.revision ?? 0, home: account.home, ...profileRemoval(this.store, account) };
    }
    if (operation === "accounts/remove") {
      const account = this.account(body);
      if (body.revision !== (account.revision ?? 0)) throw new ControlError(409, "Account changed; reopen the Remove dialog.");
      if (body.deleteProfile !== undefined && typeof body.deleteProfile !== "boolean") throw new ControlError(400, "deleteProfile must be a boolean");
      // No await between this gate and removal. Do not race router-owned writes
      // or let a new enrollment overlap an old sign-in/renewal using its folder.
      if (this.lifecycle.active() || this.lifecycle.busy?.() || this.coordinators.get(account.id)?.authenticationBusy()
        || this.logins.get(account.id)?.status === "running" || this.terminals.get(account.id)?.busy())
        throw new ControlError(409, "Router busy; finish requests, usage checks and this account's sign-ins before removing it.");
      if (body.deleteProfile) {
        const preview = profileRemoval(this.store, account);
        if (!preview.canDeleteProfile) throw new ControlError(409, preview.reason);
        if (body.home !== account.home || body.deleteIdentity !== preview.deleteIdentity) throw new ControlError(409, "Profile folder changed; reopen the Remove dialog.");
        // A partial filesystem failure must leave an inspectable, disabled row.
        this.store.saveAccounts(this.store.loadAccounts().map(a => a.id === account.id ? { ...a, enabled: false, revision: (a.revision ?? 0) + 1 } : a));
        const coordinator = this.coordinators.get(account.id);
        if (coordinator) coordinator.account.enabled = false;
        this.invalidate(account.id);
        try { deleteProfile(this.store, account, preview.deleteIdentity!); }
        catch { throw new ControlError(409, "Could not fully delete the profile folder. The account is disabled and remains in the list. Reload to inspect it or remove it without deleting files."); }
      }
      this.store.removeAccount(account.id);
      this.coordinators.delete(account.id);
      this.logins.delete(account.id);
      this.terminals.delete(account.id);
      this.invalidate(account.id);
      this.registry.forgetAccounts([account.id]);
      return { removed: true, profileDeleted: body.deleteProfile === true };
    }
    if (operation === "accounts/set-enabled" || operation === "accounts/retire") {
      const account = this.account(body);
      if (body.revision !== (account.revision ?? 0))
        throw new ControlError(409, "account changed; reload before editing");
      if (account.retired)
        throw new ControlError(409, "account retired; enroll a new identity instead");
      if (operation === "accounts/retire") body.enabled = false;
      if (typeof body.enabled !== "boolean") throw new ControlError(400, "enabled must be boolean");
      const next = {
        ...account,
        ...(operation === "accounts/retire" ? { retired: true } : {}),
        enabled: body.enabled,
        revision: (account.revision ?? 0) + 1,
      };
      this.store.saveAccounts(this.store.loadAccounts().map((a) => (a.id === next.id ? next : a)));
      const coordinator = this.coordinators.get(next.id);
      if (coordinator) coordinator.account.enabled = next.enabled;
      // Preserve the existing coordinator and accepted streams; admission reads enabled state.
      if (!next.enabled) {
        coordinator?.cancelProfileProbe();
        this.logins.get(next.id)?.process.terminate();
        this.terminals.get(next.id)?.cancel();
      }
      this.invalidate(next.id);
      return { updated: true };
    }
    if (operation === "accounts/quotas") {
      const account = this.account(body);
      if (!this.extensions.readQuotas) throw new ControlError(409, "quota reads unavailable");
      return this.extensions.readQuotas(account);
    }
    if (operation === "accounts/refresh-quotas") {
      this.refreshStaleQuota(this.extensions.notifyChange ?? (() => {}), { staleMs: MANUAL_QUOTA_STALE_MS });
      return { checking: this.quotaChecking() };
    }
    if (operation === "accounts/refresh") {
      const account = this.account(body);
      if (account.enabled === false) throw new ControlError(409, "account disabled");
      await this.evidence.refresh(account.id);
      return this.operation("overview", {});
    }
    if (operation === "accounts/renew") {
      const account = this.account(body),
        coordinator = this.coordinators.get(account.id);
      if (account.enabled === false || !coordinator)
        throw new ControlError(409, "account unavailable");
      // Renewal runs the official CLI against the provider; sign-in stays available.
      if (!this.store.providerEnabled(account.provider)) throw providerDisabled(account.provider);
      const before = await credentialReaderFor(
        account.provider,
        account.home,
        account.credentialStore,
      )();
      if (before.status !== "ok") throw new ControlError(409, "Sign in before attempting renewal");
      const renewed = await coordinator.recoverFromUnauthorized(before.credential);
      // Turned off while this ran: the renewal was stopped, which is not the same as the CLI declining to renew.
      if (!this.store.providerEnabled(account.provider)) throw providerDisabled(account.provider);
      this.invalidate(account.id);
      return {
        id: account.id,
        replaced: !!renewed,
        state: coordinator.status().state,
        expiresAt: renewed?.expiresAt ?? null,
      };
    }
    if (operation === "accounts/login-status") {
      const account = this.account(body),
        signIn = await (this.coordinators.get(account.id) ?? this.coordinator(account)).signIn();
      return {
        id: account.id,
        signIn: signIn.state,
        detail: signIn.detail ?? null,
        expiresAt: signIn.expiresAt !== undefined ? new Date(signIn.expiresAt).toISOString() : null,
        loginExpiresAt: signIn.loginExpiresAt !== undefined ? new Date(signIn.loginExpiresAt).toISOString() : null,
        loginStatus: this.terminals.get(account.id)?.status ?? this.logins.get(account.id)?.status ?? "idle",
        canOpenLogin: this.logins.get(account.id)?.status === "running" && !!this.logins.get(account.id)?.url,
      };
    }
    if (operation.startsWith("accounts/terminal-")) {
      const account = this.account(body);
      if (operation === "accounts/terminal-begin") {
        if (account.enabled === false || this.terminals.get(account.id)?.busy() || this.logins.get(account.id)?.status === "running") throw new ControlError(409, "account unavailable or sign-in already running");
        if (!Number.isSafeInteger(body.pid) || (body.pid as number) <= 1 || body.pid === process.pid) throw new ControlError(400, "invalid terminal process");
        const coordinator = this.coordinators.get(account.id);
        if (!coordinator?.beginLogin()) throw new ControlError(409, "account authentication already running");
        this.logins.delete(account.id);
        const terminal = new TerminalLogin(body.pid as number, () => { coordinator.endLogin(); this.invalidate(account.id); });
        this.terminals.set(account.id, terminal);
        this.invalidate(account.id);
        return { token: terminal.token };
      }
      const terminal = this.terminals.get(account.id);
      if (!terminal || body.token !== terminal.token) throw new ControlError(409, "terminal sign-in changed");
      if (operation === "accounts/terminal-attach") {
        if (!Number.isSafeInteger(body.pid) || (body.pid as number) <= 1 || body.pid === process.pid) throw new ControlError(400, "invalid CLI process");
        terminal.attach(body.pid as number);
      } else if (operation === "accounts/terminal-end") terminal.end(body.success === true);
      else if (operation !== "accounts/terminal-status") throw new ControlError(404, "unknown terminal operation");
      return { status: terminal.status };
    }
    if (operation === "accounts/login") {
      const account = this.account(body);
      if (account.provider === "antigravity") throw new ControlError(409, "Use the official Antigravity terminal sign-in command");
      if (account.enabled === false) throw new ControlError(409, "account disabled");
      if (
        this.logins.get(account.id)?.status === "running" ||
        this.terminals.get(account.id)?.busy() ||
        this.coordinators.get(account.id)?.status().state === "renewing"
      )
        throw new ControlError(409, "account authentication already running");
      const coordinator = this.coordinators.get(account.id);
      if (!coordinator?.beginLogin())
        throw new ControlError(409, "account authentication already running");
      this.terminals.delete(account.id);
      this.invalidate(account.id);
      const child = startBounded({
        command: providerExecutable(account.provider),
        args: account.provider === "codex" ? ["login"] : ["auth", "login", "--claudeai"],
        env: accountEnv(account),
        cwd: this.store.workDir,
        timeoutMs: 10 * 60_000,
        maxStderrBytes: 0,
      });
      child.child.stdin?.end();
      const login: {
        process: BoundedProcess;
        status: "running" | "complete" | "failed" | "cancelled";
        url?: string;
      } = { process: child, status: "running" };
      this.logins.set(account.id, login);
      // Retain only an allowlisted official authorization URL, never raw output.
      let tail = "";
      const observe = (chunk: Buffer) => {
        tail = (tail + chunk.toString()).slice(-8192);
        for (const match of tail.matchAll(/https:\/\/[^\s<>"\x1b]+/g)) {
          try {
            const url = new URL(match[0]);
            if (
              [
                "auth.openai.com",
                "claude.ai",
                "platform.claude.com",
                "console.anthropic.com",
              ].includes(url.hostname) &&
              url.pathname === "/oauth/authorize" &&
              !url.username &&
              !url.password &&
              !url.port &&
              !url.hash &&
              ![...url.searchParams.keys()].some((key) =>
                /(?:access_token|refresh_token|secret|password)/i.test(key),
              )
            )
              login.url = url.href;
          } catch {}
        }
      };
      child.child.stdout?.on("data", observe);
      child.child.stderr?.on("data", observe);
      void child.done.then((result) => {
        coordinator.endLogin();
        if (login.status !== "cancelled") login.status = result.code === 0 ? "complete" : "failed";
        this.invalidate(account.id);
      });
      return { id: account.id, status: login.status };
    }
    if (operation === "accounts/open-login") {
      const account = this.account(body),
        url = this.logins.get(account.id)?.url;
      if (!url || account.enabled === false || this.logins.get(account.id)?.status !== "running")
        throw new ControlError(409, "No official sign-in page is available yet");
      if (process.platform !== "darwin")
        throw new ControlError(409, "Opening sign-in pages is currently supported on macOS");
      const opened = startBounded({
        command: "/usr/bin/open",
        args: [url],
        cwd: this.store.workDir,
        env: accountEnv(account),
        timeoutMs: 3000,
        maxStderrBytes: 0,
      });
      opened.child.stdout?.resume();
      opened.child.stdin?.end();
      if ((await opened.done).code !== 0)
        throw new ControlError(503, "Could not open the official sign-in page");
      return { opened: true };
    }
    if (operation === "accounts/cancel-login") {
      this.terminals.get(this.account(body).id)?.cancel();
      const account = this.account(body),
        login = this.logins.get(account.id);
      if (login) {
        login.status = "cancelled";
        login.process.terminate();
      }
      return { cancelled: true };
    }
    if (operation === "stop" || operation === "shutdown") {
      if (body.routerId !== this.registry.routerId)
        throw new ControlError(409, "router identity changed");
      if (operation === "stop" && this.busy(true))
        throw new ControlError(409, "router busy; finish requests and logins before stopping");
      this.quiesce();
      this.lifecycle.stop(operation === "shutdown");
      return { stopping: true };
    }
    if (operation === "restart") {
      if (body.routerId !== this.registry.routerId)
        throw new ControlError(409, "router identity changed");
      const restart = this.lifecycle.restart ?? (() => { throw new ControlError(409, "restart is available only under aar serve"); })();
      if (body.cancel === true) {
        const pending = this.pendingRestart !== undefined;
        clearInterval(this.restartTimer); this.restartTimer = undefined; this.pendingRestart = undefined;
        if (pending) restart.note("restart cancelled");
        return { cancelled: pending };
      }
      if (body.cancel !== undefined && body.cancel !== false) throw new ControlError(400, "cancel must be a boolean");
      if (body.now !== undefined && typeof body.now !== "boolean") throw new ControlError(400, "now must be a boolean");
      if (body.now === true) {
        if (body.quietSeconds !== undefined) throw new ControlError(400, "now cannot be combined with quietSeconds");
        // Killing an official CLI mid-renewal could lose a rotated credential; requests are retried by clients.
        if (this.credentialWork()) throw new ControlError(409, "a renewal or sign-in is running; try again when it finishes");
        // Replaces a pending idle restart, which must not fire during the check and wait on streams.
        clearInterval(this.restartTimer); this.restartTimer = undefined; this.pendingRestart = undefined;
        await this.checkRestart(restart);
        // No limit-reset use may start between this check and the restart.
        this.redeemBlocked = true;
        if (this.credentialWork()) { this.redeemBlocked = false; throw new ControlError(409, "a renewal or sign-in is running; try again when it finishes"); }
        restart.note("restarting now; open requests are cut off");
        // Reply first; the caller waits for the new router to answer.
        setImmediate(() => { this.quiesce(); restart.now(true); });
        return { restarting: true, pid: process.pid };
      }
      const quiet = body.quietSeconds;
      const quietMs = quiet === undefined ? RESTART_QUIET_MS
        : typeof quiet === "number" && Number.isInteger(quiet) && quiet >= 1 && quiet <= 600 ? quiet * 1000
        : (() => { throw new ControlError(400, "quietSeconds must be a whole number from 1 to 600"); })();
      clearInterval(this.restartTimer);
      const token = this.pendingRestart = {};
      // Idle means nothing at all in flight, including this caller once it returns.
      const arm = () => {
        let quietSince: number | undefined;
        this.restartTimer = setInterval(() => {
          const now = Date.now();
          if (this.busy(false)) { quietSince = undefined; return; }
          quietSince ??= now;
          if (now - quietSince < quietMs) return;
          clearInterval(this.restartTimer); this.restartTimer = undefined;
          this.checkRestart(restart).then(() => {
            // Cancelled, replaced, or the router began stopping during the check.
            if (this.closing || this.pendingRestart !== token) return;
            // Work that began during the check (a request, a quota probe) is not cut off.
            if (this.busy(false)) { restart.note("work started during the restart check; waiting again"); arm(); return; }
            this.pendingRestart = undefined;
            restart.note("idle; restarting");
            this.quiesce();
            restart.now(false);
          }, (error: unknown) => {
            if (this.closing || this.pendingRestart !== token) return;
            this.pendingRestart = undefined;
            restart.note(`restart abandoned: ${error instanceof Error ? error.message : String(error)}`);
          });
        }, RESTART_POLL_MS);
        this.restartTimer.unref();
      };
      arm();
      restart.note(`restart requested; waiting for ${quietMs / 1000} idle seconds`);
      return { pending: true, quietSeconds: quietMs / 1000 };
    }
    throw new ControlError(404, "unknown owner operation");
  }
  /**
   * Uses one granted limit reset for an account, then rereads its quota so the
   * overview and pool admission see the result at once. Owner-only. Refused
   * unless Show limit resets is on, and for Claude also its own setting; one
   * use at a time per account; never for a retired or disabled account. The
   * provider is asked once: a retry is the caller's, with the same key.
   */
  private async useLimitReset(body: Record<string, unknown>): Promise<UseLimitResetResult> {
    if (typeof body.id !== "string" || !body.id) throw new ControlError(400, "id must name an account");
    if (typeof body.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(body.idempotencyKey))
      throw new ControlError(400, "idempotencyKey must be 8 to 128 printable characters without spaces, such as a UUID");
    // Only a string or absent: null is not "let the provider choose".
    const resetId = body.resetId;
    if (resetId !== undefined && (typeof resetId !== "string" || !LIMIT_RESET_ID.test(resetId) || resetId.includes("..")))
      throw new ControlError(400, "resetId must be a reset id the overview reported");
    const account = this.account(body);
    if (account.provider !== "claude" && account.provider !== "codex") throw new ControlError(400, "limit resets apply only to Claude and Codex accounts");
    // Claude's next grant can change between attempts; naming it keeps a retry on the same grant.
    if (account.provider === "claude" && resetId === undefined) throw new ControlError(400, "Claude limit reset requires a grant id; refresh usage first");
    const id = account.id, idempotencyKey = body.idempotencyKey;
    const allowed = (): void => {
      const current = this.store.loadAccounts().find(a => a.id === id);
      if (!current) throw new ControlError(404, "account not found");
      const settings = this.store.loadSettings();
      if (settings.limitResets !== true) throw new ControlError(403, "Enable Show limit resets in Settings first");
      if (current.provider === "claude" && settings.claudeLimitResetRedeem !== true) throw new ControlError(403, "Enable Claude limit-reset redemption in Settings first");
      if (current.retired) throw new ControlError(409, "account retired; enroll a new identity instead");
      if (current.enabled === false) throw new ControlError(409, "account disabled; enable it before using a reset");
      if (this.closing || this.redeemBlocked) throw new ControlError(409, "router is stopping or restarting; no reset was used");
    };
    allowed();
    const use = this.extensions.useLimitReset ?? (() => { throw new ControlError(409, "limit-reset use unavailable"); })();
    if (this.redeeming.has(id)) throw new ControlError(409, "a limit reset is already being used for this account");
    this.redeeming.add(id);
    try {
      let result: LimitResetUse;
      try {
        // Checked again just before the provider is asked: a wait for the auth lock or a renewal may have outlasted the settings.
        result = await use(account, { ...(typeof resetId === "string" ? { resetId } : {}), idempotencyKey, beforeSend: () => {
          try { allowed(); } catch (error) { throw new LimitResetUseError((error as ControlError).status, (error as ControlError).message); }
        } });
      } catch (error) {
        const refusal = error instanceof LimitResetUseError ? new ControlError(error.status, error.message)
          : error instanceof ControlError ? error : new ControlError(502, "limit-reset use failed");
        log("limit_reset.refused", { account: id, provider: account.provider, status: refusal.status });
        throw refusal;
      }
      log("limit_reset.used", { account: id, provider: account.provider, outcome: result.outcome });
      const started = Date.now();
      let read = false, quotaRefreshed = false;
      try {
        // Not answered by a read that began before the provider acted, nor by a recent one.
        const observation = await this.evidence.refreshQuota(account.id, { afterRejection: true, onRead: () => { read = true; },
          allowed: () => !this.closing && this.enabled(account.id) });
        quotaRefreshed = read && !!observation.quota && Date.parse(observation.quota.observedAt) >= started;
      } catch { /* The provider's answer stands; the quota is read again on demand. */ }
      this.extensions.notifyChange?.();
      return { accountId: account.id, provider: account.provider, outcome: result.outcome, message: result.message, quotaRefreshed };
    } finally {
      this.redeeming.delete(account.id);
    }
  }
  /**
   * Dashboard demand: quota-only probes of enabled accounts whose quota is
   * unknown, was last observed or attempted `staleMs` ago (never less than
   * MANUAL_QUOTA_STALE_MS), or has a window
   * that reset since then, at most DISPLAY_QUOTA_CONCURRENCY at a time.
   * Claude's Fable window has its own observation time because inference only
   * updates shared windows. A failed attempt counts, so an open dashboard costs
   * at most one probe per account per interval or reset. `settled` runs as each
   * probe finishes. Routing never waits on this; admission refreshes what it needs itself.
   */
  refreshStaleQuota(settled: () => void, options: StaleQuotaOptions = {}): void {
    if (this.closing) return;
    const staleMs = Math.max(options.staleMs ?? DISPLAY_QUOTA_STALE_MS, MANUAL_QUOTA_STALE_MS);
    for (const account of this.enabledAccounts()) {
      const id = account.id, queued = this.displayQueue.get(id);
      if (this.checking.has(id) || !this.quotaStale(id, staleMs)) continue;
      if (!queued || staleMs < queued.staleMs) this.displayQueue.set(id, { staleMs, settled });
    }
    // Each worker takes its first account before the next one starts.
    while (this.displayWorkers < DISPLAY_QUOTA_CONCURRENCY && this.displayQueue.size) {
      this.displayWorkers++;
      void this.displayWorker().finally(() => { this.displayWorkers--; });
    }
  }
  /** Takes accounts from the queue; a read waits for a free slot rather than being dropped. */
  private async displayWorker(): Promise<void> {
    for (let next = this.takeDisplay(); next; next = this.takeDisplay()) {
      const [id, { staleMs, settled }] = next;
      if (this.closing || this.checking.has(id) || !this.enabled(id) || !this.quotaStale(id, staleMs)) continue;
      this.check(id, 1);
      // Asked again once a slot is free: inference may have refreshed the reading meanwhile.
      try { await this.evidence.refreshQuota(id, { allowed: () => !this.closing && this.enabled(id) && this.quotaStale(id, staleMs) }).catch(() => undefined); }
      finally { this.check(id, -1); }
      settled();
    }
  }
  private takeDisplay(): [string, { staleMs: number; settled: () => void }] | undefined {
    const next = this.displayQueue.entries().next();
    if (next.done) return undefined;
    this.displayQueue.delete(next.value[0]);
    return next.value;
  }
  private check(id: string, delta: 1 | -1): void {
    const count = (this.checking.get(id) ?? 0) + delta;
    if (count > 0) this.checking.set(id, count); else this.checking.delete(id);
  }
  /**
   * After a provider refuses a request with 429, reread the account's quota so a
   * provider that sends no quota headers (Antigravity) shows it used up and
   * when it resets. The read waits for a free slot, and for any read that began
   * before the rejection, then reads afresh. Only such a read uses the account's
   * once-per-REJECTION_QUOTA_PROBE_MS allowance; one pending at a time per
   * account. Never for a disabled or retired account. Nothing waits on it.
   */
  probeAfterRejection(id: string, settled: () => void): void {
    if (this.closing || this.rejectionPending.has(id)) return;
    const now = Date.now(), last = this.rejectionProbes.get(id);
    if (last !== undefined && now >= last && now - last < REJECTION_QUOTA_PROBE_MS) return;
    const account = this.enabledAccounts().find(a => a.id === id);
    if (!account || !this.store.providerEnabled(account.provider)) return;
    this.rejectionPending.add(id);
    this.check(id, 1);
    void this.evidence.refreshQuota(id, {
      afterRejection: true,
      // Asked again once a slot is free; onRead runs only if a read then starts.
      allowed: () => !this.closing && this.enabled(id) && this.store.providerEnabled(account.provider),
      onRead: () => this.rejectionProbes.set(id, Date.now()),
    }).catch(() => undefined).finally(() => {
      this.rejectionPending.delete(id);
      this.check(id, -1);
      settled();
    });
  }
  private enabledAccounts(): AccountConfig[] { return this.store.loadAccounts().filter(a => a.enabled !== false && !a.retired); }
  private enabled(id: string): boolean { return this.enabledAccounts().some(a => a.id === id); }
  /** The accounts owner-started probes are waiting on or reading now. */
  quotaChecking(): string[] { return [...this.checking.keys()]; }
  /** Stopping or restarting: drop queued probes and start no new ones. The router
   * calls it first thing on close, before draining streams. */
  quiesce(): void {
    this.closing = true;
    this.displayQueue.clear();
    // An explicit stop is not a restart: drop a pending idle one, even mid-check.
    clearInterval(this.restartTimer); this.restartTimer = undefined; this.pendingRestart = undefined;
  }
  private quotaStale(id: string, staleMs: number): boolean {
    const o = this.evidence.get(id), now = Date.now();
    const attempted = Date.parse(o.attemptedAt ?? "") || 0;
    const last = Math.max(Date.parse(o.quota?.observedAt ?? "") || 0, attempted);
    const fableAt = o.quota?.provider === "claude"
      ? Math.max(Date.parse(o.claudeUsageObservedAt ?? "") || 0, attempted) : last;
    // A reset after the last read or attempt makes the reading wrong, not just old.
    return now - Math.min(last, fableAt) >= staleMs || !!o.quota?.windows.some(w => {
      const reset = Date.parse(w.resetsAt ?? "");
      return reset <= now && reset > (w.bucket === CLAUDE_FABLE_WEEKLY_BUCKET ? fableAt : last);
    });
  }
  /** Requests, usage and catalog reads, owner quota probes, renewals, sign-ins and terminal logins. */
  private busy(excludingCaller: boolean): boolean {
    return !!this.lifecycle.active() || !!this.lifecycle.busy?.(excludingCaller) || this.credentialWork() ||
      this.checking.size > 0 || this.displayQueue.size > 0;
  }
  /** Limit-reset uses, renewals, profile probes, sign-ins and terminal logins: work an immediate restart must not cut off. */
  private credentialWork(): boolean {
    return this.redeeming.size > 0 || [...this.coordinators.values()].some((c) => c.authenticationBusy()) ||
      [...this.logins.values()].some((l) => l.status === "running") ||
      [...this.terminals.values()].some(t => t.busy());
  }
  /** The serve parent gives up on a router that exits before serving, so new code must load first. */
  private async checkRestart(restart: NonNullable<OwnerLifecycle["restart"]>): Promise<void> {
    try { await restart.check(); }
    catch (error) { throw new ControlError(409, `restart refused; the current code does not load: ${error instanceof Error ? error.message : String(error)}`); }
  }
  async close(): Promise<void> {
    this.quiesce();
    clearInterval(this.restartTimer); this.restartTimer = undefined; this.pendingRestart = undefined;
    for (const login of this.logins.values()) login.process.terminate();
    await Promise.all([...this.logins.values()].map((l) => l.process.done));
    await Promise.all([...this.terminals.values()].map(t => t.close()));
  }
}

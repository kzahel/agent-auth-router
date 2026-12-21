// Router-owned state: listener config, account registry and gateway client
// registry, stored as JSON in a private directory. Provider credentials are
// never stored here; account entries only point at dedicated profile homes.

import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { COMPRESSION_CHOICES, type RequestCompression } from "./compression.ts";
import { parseUpstreamOrigin } from "./providers.ts";
import { EXPERIMENTAL_PROVIDERS, isExperimentalProvider, isProvider, type AccountConfig, type ExperimentalProvider, type GatewayClientRecord, type Provider, type RouterConfig, type UsageCeiling } from "./types.ts";

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.AAR_STATE_DIR ?? join(homedir(), ".agent-auth-router"));
}

export interface RouterSettings {
  /** Absent providers pass request bodies through ("off"). */
  requestCompression: Partial<Record<"claude" | "codex", RequestCompression>>;
  /** Read granted usage-limit resets with each quota read. Off unless the owner turns it on. */
  limitResets?: boolean;
  /**
   * Let the owner use a granted Claude limit reset. Off unless turned on, and
   * only with `limitResets`: Claude's claim endpoint is undocumented.
   */
  claudeLimitResetRedeem?: true;
  /** Display the Fable quota meter. On unless the owner hides it. */
  showFableQuota?: false;
  /** Experimental adapters the owner turned on. An absent one is off. */
  experimentalProviders?: Partial<Record<ExperimentalProvider, true>>;
  /**
   * Temporary workaround (on by default): retry transient upstream 404
   * ("Requested entity was not found.") on Antigravity streamGenerateContent.
   * Remove once upstream stops returning them.
   */
  retryAntigravityNotFound?: false;
}

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function writePrivateJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  if (process.platform !== "win32") { const parent = openSync(join(path, ".."), "r"); try { fsyncSync(parent); } finally { closeSync(parent); } }
}

function readJsonFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export class StateStore {
  readonly dir: string;
  /** Called after a registry write, so live UIs can refresh. */
  onWrite?: () => void;
  constructor(dir: string) {
    this.dir = dir;
  }

  get configPath(): string {
    return join(this.dir, "config.json");
  }
  get accountsPath(): string {
    return join(this.dir, "accounts.json");
  }
  get clientsPath(): string {
    return join(this.dir, "clients.json");
  }
  get profilesDir(): string {
    return join(this.dir, "profiles");
  }
  get workDir(): string {
    return join(this.dir, "helper-cwd");
  }

  init(): void {
    ensurePrivateDir(this.dir);
    ensurePrivateDir(this.profilesDir);
    ensurePrivateDir(this.workDir);
  }

  upgradeRegistries(): void {
    for (const [path, read, save] of [
      [this.accountsPath, () => this.loadAccounts(), (value: unknown) => this.saveAccounts(value as AccountConfig[])],
      [this.clientsPath, () => this.loadClients(), (value: unknown) => this.saveClients(value as GatewayClientRecord[])],
    ] as const) {
      if (!existsSync(path) || Array.isArray(JSON.parse(readFileSync(path, "utf8")))) {
        const value = read();
        if (existsSync(path) && !existsSync(`${path}.pre-v3`)) writePrivateJson(`${path}.pre-v3`, JSON.parse(readFileSync(path, "utf8")));
        save(value);
      }
    }
  }

  get settingsPath(): string {
    return join(this.dir, "settings.json");
  }
  private settingsCache: RouterSettings | undefined;
  /** Owner-adjustable router settings; the router reads them per request, so they are cached. */
  loadSettings(fresh = false): RouterSettings {
    if (this.settingsCache && !fresh) return this.settingsCache;
    const raw = readJsonFile<{ version?: number; requestCompression?: Record<string, unknown>; limitResets?: unknown; claudeLimitResetRedeem?: unknown; showFableQuota?: unknown; experimentalProviders?: Record<string, unknown>; retryAntigravityNotFound?: unknown }>(this.settingsPath, {});
    const compression: RouterSettings["requestCompression"] = {};
    for (const [provider, value] of Object.entries(raw.requestCompression ?? {})) {
      if ((provider === "claude" || provider === "codex") && typeof value === "string" && (COMPRESSION_CHOICES[provider] as readonly string[]).includes(value)) compression[provider] = value as RequestCompression;
    }
    const experimental: NonNullable<RouterSettings["experimentalProviders"]> = {};
    for (const provider of EXPERIMENTAL_PROVIDERS) if (raw.experimentalProviders?.[provider] === true) experimental[provider] = true;
    return this.settingsCache = { requestCompression: compression, ...(raw.limitResets === true ? { limitResets: true } : {}),
      ...(raw.claudeLimitResetRedeem === true ? { claudeLimitResetRedeem: true } : {}),
      ...(raw.showFableQuota === false ? { showFableQuota: false } : {}),
      ...(raw.retryAntigravityNotFound === false ? { retryAntigravityNotFound: false } : {}),
      ...(Object.keys(experimental).length ? { experimentalProviders: experimental } : {}) };
  }
  /**
   * False only for an experimental provider its owner has not turned on.
   * `fresh` rereads the file, for a process other than the router that
   * writes it.
   */
  providerEnabled(provider: Provider, fresh = false): boolean {
    return !isExperimentalProvider(provider) || this.loadSettings(fresh).experimentalProviders?.[provider] === true;
  }
  saveSettings(settings: RouterSettings): void {
    writePrivateJson(this.settingsPath, { version: 1, ...settings });
    this.settingsCache = settings;
    this.onWrite?.();
  }

  loadConfig(): RouterConfig {
    const config = readJsonFile<RouterConfig>(this.configPath, { listen: { host: "127.0.0.1", port: 8417 } });
    return validateConfig(config);
  }

  loadAccounts(): AccountConfig[] {
    const value = readJsonFile<AccountConfig[] | { version: number; accounts: AccountConfig[] }>(this.accountsPath, []);
    if (Array.isArray(value)) return validateAccounts(value);
    if (value.version !== 3) throw new Error("unsupported account registry version");
    return validateAccounts(value.accounts);
  }

  saveAccounts(accounts: AccountConfig[]): void {
    const removedIds = this.removedAccountIds();
    if (accounts.some(a => removedIds.includes(a.id))) throw new Error("account identity was removed; choose a new ID");
    writePrivateJson(this.accountsPath, { version: 3, accounts: validateAccounts(accounts), removedIds });
    this.onWrite?.();
  }

  removedAccountIds(): string[] {
    const value = readJsonFile<{ removedIds?: string[] }>(this.accountsPath, {});
    const ids = value.removedIds ?? [];
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !ACCOUNT_ID.test(id))) throw new Error("invalid removed account identities");
    return ids;
  }

  removeAccount(id: string): void {
    const accounts = this.loadAccounts().filter(a => a.id !== id);
    // One atomic write hides the enrollment and reserves its identity. Old pins
    // and legacy gateway tokens can never attach to a later enrollment.
    const removedIds = [...new Set([...this.removedAccountIds(), id])];
    writePrivateJson(this.accountsPath, { version: 3, accounts, removedIds });
    this.onWrite?.();
  }

  loadClients(): GatewayClientRecord[] {
    const value = readJsonFile<GatewayClientRecord[] | { version: number; clients: GatewayClientRecord[] }>(this.clientsPath, []);
    if (Array.isArray(value)) return value;
    if (value.version !== 3 || !Array.isArray(value.clients)) throw new Error("unsupported client registry version");
    return value.clients;
  }

  saveClients(clients: GatewayClientRecord[]): void {
    writePrivateJson(this.clientsPath, { version: 3, clients });
    this.onWrite?.();
  }
}

/**
 * Rereads the client registry when the file changes so revocation applies
 * to the next request without a restart.
 */
export class LiveClients {
  private readonly store: StateStore;
  private cached: GatewayClientRecord[] = [];
  private stamp = "";
  constructor(store: StateStore) {
    this.store = store;
  }

  current(): GatewayClientRecord[] {
    let next = "absent";
    try {
      const stat = statSync(this.store.clientsPath);
      next = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {}
    if (next !== this.stamp) {
      this.cached = this.store.loadClients();
      this.stamp = next;
    }
    return this.cached;
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function validateConfig(config: RouterConfig): RouterConfig {
  const { host, port } = config.listen ?? {};
  if (typeof host !== "string" || !LOOPBACK_HOSTS.has(host)) {
    throw new Error("listen.host must be a loopback address in this prototype");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("listen.port is invalid");
  for (const [provider, origin] of Object.entries(config.upstreams ?? {})) {
    if (!isProvider(provider)) throw new Error(`unknown upstream provider ${provider}`);
    if (origin !== undefined) parseUpstreamOrigin(origin);
  }
  return config;
}

const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

const ceilingPercent = (value: unknown) => value === undefined || (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 99);
export function isUsageCeiling(value: unknown): value is UsageCeiling {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { shortPercent, weeklyPercent, ...rest } = value as Record<string, unknown>;
  return !Object.keys(rest).length && ceilingPercent(shortPercent) && ceilingPercent(weeklyPercent) && (shortPercent !== undefined || weeklyPercent !== undefined);
}

export function validateAccounts(accounts: AccountConfig[]): AccountConfig[] {
  const seen = new Set<string>();
  const homes = new Set<string>();
  for (const account of accounts) {
    if (!ACCOUNT_ID.test(account.id)) throw new Error(`invalid account id ${JSON.stringify(account.id)}`);
    if (account.nickname !== undefined && (typeof account.nickname !== "string" || account.nickname.length > 80 || /[\x00-\x1f\x7f]/.test(account.nickname))) throw new Error("invalid account nickname");
    if (account.usageCeiling !== undefined && !isUsageCeiling(account.usageCeiling)) throw new Error(`account ${account.id} has an invalid usage ceiling`);
    if (account.blockCredits !== undefined && account.blockCredits !== true) throw new Error(`account ${account.id} has an invalid credit setting`);
    if (seen.has(account.id)) throw new Error(`duplicate account id ${account.id}`);
    if (!isProvider(account.provider)) throw new Error(`account ${account.id} has unknown provider`);
    if (typeof account.home !== "string" || !account.home.startsWith("/")) {
      throw new Error(`account ${account.id} home must be an absolute path`);
    }
    if (account.credentialStore !== undefined && account.credentialStore !== "file" && account.credentialStore !== "claude-keychain" && account.credentialStore !== "claude-keychain-default") {
      throw new Error(`account ${account.id} has unknown credential store`);
    }
    if (account.credentialStore?.startsWith("claude-keychain") && account.provider !== "claude") {
      throw new Error(`account ${account.id}: claude-keychain requires a Claude account`);
    }
    if (account.credentialStore === "claude-keychain-default" && account.home !== join(homedir(), ".claude")) throw new Error("default Claude Keychain requires the normal CLI profile");
    if (account.enrollment !== undefined && account.enrollment !== "existing") throw new Error("invalid enrollment mode");
    // Two accounts sharing a home would share one refresh credential.
    const home = resolve(account.home);
    if (homes.has(home)) throw new Error(`account ${account.id} shares a profile home with another account`);
    if (account.helper?.kind === "codex-app-server" && account.provider !== "codex") {
      throw new Error(`account ${account.id}: codex-app-server helper requires a codex account`);
    }
    if (account.helper?.kind === "claude-cli" && account.provider !== "claude") {
      throw new Error(`account ${account.id}: claude-cli helper requires a Claude account`);
    }
    seen.add(account.id);
    homes.add(home);
  }
  return accounts;
}

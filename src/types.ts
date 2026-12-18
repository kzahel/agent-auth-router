export const PROVIDERS = ["claude", "codex", "antigravity"] as const;
export type Provider = (typeof PROVIDERS)[number];

export function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value);
}

/** Adapters the router leaves off until its owner turns them on in Settings. */
export const EXPERIMENTAL_PROVIDERS = ["antigravity"] as const satisfies readonly Provider[];
export type ExperimentalProvider = (typeof EXPERIMENTAL_PROVIDERS)[number];
export function isExperimentalProvider(value: unknown): value is ExperimentalProvider {
  return typeof value === "string" && (EXPERIMENTAL_PROVIDERS as readonly string[]).includes(value);
}
const PROVIDER_NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
/**
 * What a client is told while an experimental provider is off. Integrations
 * quote refusals to people and accept only letters and light punctuation.
 */
export function providerDisabledMessage(provider: Provider): string {
  return `${PROVIDER_NAMES[provider]} routing is turned off; the router owner can turn it on in AAR Settings`;
}

/**
 * The parts of a provider credential the router needs to forward a request.
 * Refresh tokens are deliberately absent: readers never return them.
 */
export interface UpstreamCredential {
  accessToken: string;
  /** Epoch milliseconds, when the store or token reveals it. */
  expiresAt: number | undefined;
  /** Epoch milliseconds when the access token was issued, if known. */
  issuedAt?: number;
  /** Provider workspace/account identifier needed on upstream requests. */
  accountId: string | undefined;
  /** Opaque comparison value for detecting replacement. Never logged. */
  revision: string;
  /** Whether the store also holds a refresh credential (never its value). */
  refreshable?: boolean;
  /**
   * Epoch milliseconds after which the refresh credential stops renewing, so
   * the login needs an interactive sign-in (Claude `refreshTokenExpiresAt`).
   * Renewals do not move it.
   */
  loginExpiresAt?: number;
  /** Non-secret subscription kind from the credential store (e.g. Claude `pro`/`max`/`team`). */
  subscriptionType?: string;
  /** Non-secret rate-limit tier from the credential store (e.g. Claude `default_claude_max_5x`). */
  rateLimitTier?: string;
}

export type HelperConfig =
  | {
      /** `codex app-server` JSON-RPC `account/read` with `refreshToken: true`. */
      kind: "codex-app-server";
      command?: string;
      args?: string[];
      timeoutSeconds?: number;
    }
  | {
      /**
       * Claude Code stream-json control session: `initialize`, then
       * `get_usage`, with no prompt. The CLI refreshes its own credential
       * before the usage call. Default for Claude accounts.
       */
      kind: "claude-cli";
      command?: string;
      args?: string[];
      timeoutSeconds?: number;
    }
  | {
      /** Explicit opt-out of the provider's default helper. */
      kind: "none";
    }
  | {
      /** An explicit argv to run against the profile, for experiments. */
      kind: "command";
      command: string;
      args: string[];
      timeoutSeconds?: number;
    };

export interface AccountConfig {
  id: string;
  /** Optional owner-editable label; never an identity or profile path. */
  nickname?: string;
  provider: Provider;
  /** Dedicated CODEX_HOME, CLAUDE_CONFIG_DIR, or OS home for Antigravity. */
  home: string;
  /** Explicit, version-specific Keychain opt-in; absent selects file storage. */
  credentialStore?: "file" | "claude-keychain" | "claude-keychain-default";
  /** Existing profiles are enrolled without provisioning or changing permissions. */
  enrollment?: "existing";
  enabled?: boolean;
  revision?: number;
  retired?: boolean;
  /** Absent selects the provider default (Claude: claude-cli; Codex: none). */
  helper?: HelperConfig;
  renewBeforeSeconds?: number;
  /** Owner-set share of each window that pools may use; absent means all of it. */
  usageCeiling?: UsageCeiling;
  /** Owner refusal of paid provider credits (Codex credits) past the plan
   * limit, even when a session asks to allow them; absent permits the ask. */
  blockCredits?: true;
}

/** Whole percentages from 1 to 99 of the account's total use, per window class. */
export interface UsageCeiling {
  /** Windows shorter than a week, such as Claude's five hours. */
  shortPercent?: number;
  weeklyPercent?: number;
}

export interface GatewayClientRecord {
  id: string;
  name: string;
  tokenSha256: string;
  createdAt: string;
  revokedAt?: string;
  /** One explicitly selected account per provider in this slice. */
  accounts: Partial<Record<Provider, string>>;
  /** A router-owned pool per provider instead of an account: each client
   * session is pinned to the member the pool's policy picks. */
  pools?: Partial<Record<Provider, string>>;
}

export interface RouterConfig {
  listen: { host: string; port: number };
  /**
   * Upstream origin overrides. Only loopback http origins or https origins
   * are accepted; intended for local mock upstreams in tests.
   */
  upstreams?: Partial<Record<Provider, string>>;
  limits?: Partial<Limits>;
}

export interface Limits {
  maxBodyBytes: number;
  /** Aggregate in-flight HTTP upload buffer budget across concurrent requests. */
  maxTotalBodyBytes: number;
  maxHeaderBytes: number;
  /** In-flight work: HTTP requests, WebSocket upgrade handshakes and running WebSocket turns. */
  maxActiveRequests: number;
  /** Open upgraded WebSocket connections, idle or not, so warm idle sockets cannot exhaust descriptors. */
  maxWebSocketConnections: number;
  /**
   * Longest a graceful close waits for running WebSocket turns before closing
   * their connections with 1001 Going Away anyway.
   */
  webSocketDrainTimeoutMs: number;
  /** Time to receive upstream response headers. */
  upstreamHeadersTimeoutMs: number;
  /** Socket inactivity bound while streaming. */
  streamIdleTimeoutMs: number;
  /** Time for a client to deliver its request headers and body. */
  clientRequestTimeoutMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxBodyBytes: 128 * 1024 * 1024,
  maxTotalBodyBytes: 256 * 1024 * 1024,
  maxHeaderBytes: 32 * 1024,
  maxActiveRequests: 64,
  maxWebSocketConnections: 64,
  webSocketDrainTimeoutMs: 30_000,
  upstreamHeadersTimeoutMs: 120_000,
  streamIdleTimeoutMs: 10 * 60_000,
  clientRequestTimeoutMs: 120_000,
};

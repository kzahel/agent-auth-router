// Payloads of the app protocol, as the UI reads them. Written from the
// core's operations (src/owner.ts, src/control.ts, src/metrics.ts,
// src/history.ts); only fields the UI uses are listed.

export type Provider = "claude" | "codex" | "antigravity";
export interface DiagnosticReport {
  version: 1;
  at: string;
  mode: "passive" | "check-login" | "refresh-usage";
  accountId?: string;
  findings: { code: string; status: "ok" | "warning" | "error" | "unknown" | "skipped"; subject: string; observedAt: string; message: string; action?: "accounts" | "pools" | "integrations" | "install-cli" | "start-router" }[];
  exitCode: 0 | 1 | 2;
  copyText: string;
}
export type PoolPolicy = "manual" | "round-robin" | "most-remaining" | "weekly-pace" | "weekly-pace-warm";

export interface QuotaWindow {
  bucket: string;
  windowMinutes: number | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
}

/** Granted usage-limit resets, read only while the owner's setting is on (src/quotas.ts). */
export interface LimitReset {
  id?: string | null;
  label: string | null;
  available: number;
  total: number | null;
  expiresAt: string | null;
  usableNow: boolean | null;
}
export interface LimitResets {
  observedAt: string;
  available: number | null;
  resets: LimitReset[];
  error?: string;
}

export type LimitResetOutcome = "reset" | "nothing_to_reset" | "no_credit" | "already_redeemed" | "not_usable" | "unconfirmed";

export interface UseLimitResetResult {
  accountId: string;
  provider: "claude" | "codex";
  outcome: LimitResetOutcome;
  message: string;
  quotaRefreshed: boolean;
}

/** Paid Codex credits the provider spends after included usage runs out. */
export interface ProviderCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
  spendControlReached: boolean;
}

export interface Account {
  id: string;
  home?: string;
  nickname: string | null;
  provider: Provider;
  enabled: boolean;
  retired?: boolean;
  imported?: boolean;
  revision: number;
  bindingCount?: number;
  freshness: "fresh" | "stale" | "unknown";
  windows: (QuotaWindow & { scope: string })[];
  quota?: { observedAt: string; limitResets?: LimitResets; ordinaryUsageAllowed?: boolean; credits?: ProviderCredits } | null;
  /** Whether a session may consent to paid credits on this account. */
  creditUse?: "on-request" | "blocked";
  error?: string | null;
  blocked?: string | null;
  /** When the saved login needs an interactive sign-in, as last read by the router. */
  loginExpiresAt?: string | null;
  renewalWarning?: { state: "login_required" | "renewal_failed"; expiresAt: string } | null;
}

export interface Pool {
  id: string;
  name: string;
  provider: Provider;
  policy: PoolPolicy | string;
  revision: number;
  accountIds: string[];
  bindings: { accountId: string; count: number }[];
}

export interface Integration {
  id: string;
  name: string;
  revision: number;
  revoked: boolean;
  grantAll?: boolean;
  poolIds: string[];
  accountIds: string[];
}

/** A device waiting to pair over the public origin. The code is absent: the owner types the one shown on the device. */
export interface PendingPairing {
  id: string;
  name: string;
  address: string | null;
  createdAt: string;
  expiresAt: string;
}

type CacheHealthStatus = "ok" | "warning" | "error" | "insufficient_data";
type CacheHealthPeriod = "6h" | "24h";
type CacheHealthReason = "low-hit-rate" | "invalidations" | "account-switches" | "usage-tap-blind";

export interface CacheHealthWindow {
  status: CacheHealthStatus;
  warmStatus: CacheHealthStatus;
  usageTapStatus: CacheHealthStatus;
  reasons: CacheHealthReason[];
  warmTurns: number;
  warmPromptTokens: number;
  warmCacheReadTokens: number;
  warmHitRate: number | null;
  invalidationCount: number;
  invalidationRate: number | null;
  accountSwitches: number;
  completedInference: number;
  zeroTokenCompleted: number;
  zeroTokenRate: number | null;
}

export interface CacheHealthProvider {
  provider: Provider;
  status: CacheHealthStatus;
  activeWindow: CacheHealthPeriod | null;
  reasons: CacheHealthReason[];
  windows: Record<CacheHealthPeriod, CacheHealthWindow>;
}

export interface CacheHealthReport { providers: CacheHealthProvider[] }

export interface Overview {
  routerId: string;
  build?: { version?: string; source?: string };
  activeRequests: number;
  showFableQuota?: boolean;
  limitResetsEnabled?: boolean;
  claudeLimitResetRedeem?: boolean;
  accounts: Account[];
  pools: Pool[];
  integrations: Integration[];
  /** Devices waiting to pair over the public origin. Older routers omit it. */
  pairings?: PendingPairing[];
  /** The public HTTPS origin, when the router runs a public listener. */
  publicOrigin?: string;
  logins: { id: string; status: string }[];
  /** Crashes the owner has not acknowledged, oldest first. Older routers omit it. */
  crashes?: Crash[];
  cacheHealth?: CacheHealthReport;
}

export interface Crash {
  id: string;
  at: string;
  kind: "exception" | "exit";
  code?: string;
  message: string;
  frame?: string;
}

export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** One proxied request; `outcome` is "active" while it streams. */
export interface RequestEntry {
  id: number;
  startedAt: number;
  endedAt: number | null;
  client: string;
  accountId: string;
  poolId: string | null;
  sessionId: string | null;
  route: string;
  model: string | null;
  status: number | null;
  outcome: "active" | "ok" | "error" | "client_closed";
  usage: Usage;
  estimated: boolean;
  cost: number | null;
  costFlags: number;
}

export type Counter = "requests" | "errors" | "input" | "cacheRead" | "cacheWrite" | "output" | "reasoning"
  | "cacheWrite1h" | "webSearches" | "bytesUp" | "bytesSent" | "bytesDown" | "unreported";
export type RangeName = "2m" | "10m" | "1h" | "24h" | "30d";

export interface ScopeRates {
  active: number;
  sessions: number;
  /** Per second over the last five seconds. */
  rate: Record<Counter, number>;
  /** Totals over the last minute. */
  minute: Record<Counter, number>;
}

/** The `live` subscription's snapshot, repeated every tick. */
export interface LiveSnapshot {
  at: number;
  epoch: string;
  scopes: Record<string, ScopeRates>;
  quota?: Record<string, QuotaWindow[]>;
  quotaAt?: Record<string, number>;
  quotaChecking?: string[];
}

/** A `history` snapshot or append: bucket sums from `start` through `completeThrough`. */
export interface HistoryData {
  range: RangeName;
  scope: string;
  bucketMs: number;
  count: number;
  epoch: string;
  start: number;
  completeThrough: number;
  series: Record<string, (number | null)[]>;
  /** 24-hour and 30-day ranges: sums so far in the bucket after `completeThrough`, which an append replaces. */
  partial?: { bucket: number; elapsedMs: number; series: Record<string, number | null> };
}

/** The `activity` subscription: per account, the summed series per second. */
export interface ActivityData {
  range: RangeName;
  bucketMs: number;
  count: number;
  start: number;
  completeThrough: number;
  accounts: Record<string, (number | null)[]>;
}

export interface CostSummary {
  cost: number;
  low: number;
  requests: number;
  unpriced: number;
  estimated: number;
}

export interface SessionSummary {
  sessionId: string;
  client: string;
  accountIds: string[];
  model: string | null;
  firstAt: number;
  lastAt: number;
  requests: number;
  errors: number;
  usage: Usage;
  estimated: boolean;
  cost: CostSummary;
}

export interface RangeCost {
  summary: CostSummary | null;
  prices: { date: string };
}

export interface RemovalPreview {
  id: string;
  revision: number;
  home: string;
  canDeleteProfile: boolean;
  deleteIdentity: string | null;
  reason: string;
}

export interface LoginStatus {
  signIn: string;
  detail?: string | null;
  loginExpiresAt?: string | null;
  loginStatus: string;
  canOpenLogin?: boolean;
}

export type RequestCompression = Record<"claude" | "codex", string>;

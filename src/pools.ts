// Pool observations are metadata only. Reading an overview never runs a provider.
import type { CatalogModel, CliModel } from "./contract.ts";
import { CLAUDE_FABLE_WEEKLY_BUCKET, creditsUsable, normalizeResponseHeaderMeta, normalizeResponseHeaderQuotas, type QuotaHeaderMeta, type QuotaRead, type QuotaSnapshot, type QuotaWindow, type ResponseHeaders } from "./quotas.ts";
import type { Provider, UsageCeiling } from "./types.ts";

export const POOL_POLICIES = ["manual", "round-robin", "most-remaining", "weekly-pace", "weekly-pace-warm"] as const;
export type PoolPolicy = typeof POOL_POLICIES[number];
export const isPoolPolicy = (value: unknown): value is PoolPolicy => POOL_POLICIES.includes(value as PoolPolicy);
export const POLICY_LABELS: Record<PoolPolicy, string> = { manual: "Manual", "round-robin": "Round robin", "most-remaining": "Most remaining", "weekly-pace": "Weekly pace", "weekly-pace-warm": "Warm weekly pace" };
/** English display names, so a consumer can offer every policy without knowing it. */
export const POLICY_LIST = POOL_POLICIES.map(id => ({ id, label: POLICY_LABELS[id] }));
export const WEEKLY_MINUTES = 10_080;
/** Weekly pace backs off an account whose windows shorter than a week are projected to have less than this left at reset. */
export const SHORT_RESERVE_PERCENT = 30;
/** Weekly pace treats accounts within this many points of the furthest behind as even,
 * and prefers the most projected short-window headroom among them. */
export const PACE_BAND_POINTS = 5;
/** Burn rate spans at most the newest 30 minutes of a short window's samples, and needs
 * at least 10 so one burst is not extrapolated across the window. */
const BURN_LOOKBACK_MS = 30 * 60_000, BURN_MIN_SPAN_MS = 10 * 60_000;
/** Responses arrive many times a minute; keep one sample per this interval plus the latest. */
const BURN_SAMPLE_MS = 30_000;
const HOUR_MS = 3_600_000;
const tenth = (n: number) => Math.round(n * 10) / 10;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
/** Version 2 of Weekly pace projects short-window burn and bands pace; version 3 spreads
 * startup reservations only among accounts behind pace. Warm weekly pace version 1 falls
 * back to Weekly pace version 3's ordering; bump it whenever that fallback ordering changes.
 * The others are unchanged. */
const POLICY_VERSIONS: Record<PoolPolicy, number> = { manual: 1, "round-robin": 1, "most-remaining": 1, "weekly-pace": 3, "weekly-pace-warm": 1 };
export const policyVersion = (policy: PoolPolicy) => POLICY_VERSIONS[policy];
/** An optional hint of how much short-window allowance a new session is expected to use. */
export const SESSION_SIZES = ["small", "standard", "large"] as const;
export type SessionSize = typeof SESSION_SIZES[number];
export const isSessionSize = (value: unknown): value is SessionSize => SESSION_SIZES.includes(value as SessionSize);
/** Short-window headroom a sized session wants left at reset when the plan's capacity is unknown. */
export const SESSION_SIZE_RESERVE_PERCENT: Record<SessionSize, number> = { small: 15, standard: 30, large: 50 };
/** Short-window allowance a sized session wants left at reset, in USD 200 plan units
 * (Claude Pro 0.05, Max 5x 0.25, Max 20x 1). Calibrated on Claude 2026-12-10: Pro's
 * five-hour window is about USD 19 at API rates, Max 5x about USD 95. */
export const SESSION_SIZE_MIN_UNITS: Record<SessionSize, number> = { small: 0.01, standard: 0.04, large: 0.12 };
export type SessionSizeFit = "fits" | "unknown" | "tight";
export interface SelectionOptions {
  /** Starts on this account, in any pool, since its quota was last observed (ControlRegistry). */
  recentStarts?: number;
  sessionSize?: SessionSize;
  /** The owner's short-window usage ceiling, which scales the plan's short capacity. */
  shortCeilingPercent?: number;
}
export interface SelectionEvidence {
  headroomPercent: number | null;
  limitingBuckets: string[];
  reservations: number;
  catalogAt: string | null;
  quotaAt: string | null;
  /** Tightest applicable window shorter than a week (Claude's five_hour); null when none is reported. */
  shortHeadroomPercent: number | null;
  /** Lowest short-window headroom left at its reset if recent use continues; negative
   * means it would run out first. Equals the headroom when no burn rate is known. */
  shortProjectedHeadroomPercent: number | null;
  /** Recent use of the window that sets the projection, in points per hour; null when unknown. */
  shortBurnPercentPerHour: number | null;
  /** An applicable short window (e.g. Claude's five_hour) is unused with no reset time. */
  shortUnstarted: boolean;
  /** An applicable weekly window is unused with no reset time, so its timer starts on first use. */
  weeklyUnstarted: boolean;
  /** Lowest (share of the week elapsed − percent used) across started applicable weekly windows.
   * Positive means behind pace: allowance that would otherwise go unused at reset. */
  weeklyPacePercent: number | null;
  /** Sessions started on this account, in any pool, since its quota was last observed,
   * within the prepare window: starts the quota evidence cannot reflect yet. */
  recentStarts: number;
  /** The requested session size; absent when the session gave none. The fields below appear only with it. */
  sessionSize?: SessionSize;
  /** `fits`: the projected short-window capacity meets the size's target; `unknown`: no
   * calibrated plan capacity, but the size's percentage reserve is kept; `tight`: neither. */
  sessionSizeFit?: SessionSizeFit;
  /** The size's percentage reserve, used when capacity units are unknown. */
  effectiveShortReservePercent?: number;
  /** Claude only: the plan's short-window capacity in USD 200 plan units, scaled by a short usage ceiling. */
  shortPlanCapacityUnits?: number;
  /** That capacity times the projected short-window headroom, to 4 decimals. */
  shortProjectedCapacityUnits?: number;
  /** Included usage is refused but the provider would spend credits; such an
   * account is chosen only for a session that allows credits, and ranks last. */
  creditsRequired?: true;
  creditBalance?: string | null;
}
/** A session's consent to paid credits, and the account owner's veto. */
export interface CreditPolicy { allow: boolean; ownerBlocked?: boolean }
export interface Pool {
  id: string; name: string; provider: Provider;
  accountIds: string[]; policy: PoolPolicy; revision: number;
  deleted?: boolean; cursor?: string;
}
export const QUOTA_FRESH_MS = 120_000;
const QUOTA_REFRESH_UNAVAILABLE = "Quota refresh unavailable";
const LOGIN_ENDED = "Login expired or was cleared; sign in again";
/** A failed quota probe, which a later successful quota observation clears. */
const quotaRefreshFailed = (error: string | null | undefined) => !!error?.startsWith(QUOTA_REFRESH_UNAVAILABLE);
export const CATALOG_FRESH_MS = 60_000;
/** Admission rereads evidence with less than this left, so what it reuses outlives its own
 * refresh of the other members (12 s at most) and is still fresh when prepare ranks it. */
export const ADMISSION_LEAD_MS = 15_000;
/** Commit accepts evidence this far past its expiry, or past a window's reset: prepare admitted
 * on it moments ago, and age alone is not a change. No lead time can replace this for a reset,
 * which a reread before it does not move. Everything else is checked as strictly as at prepare. */
export const COMMIT_GRACE_MS = 15_000;
/** Missing, unreadable, future or too old. `slackMs` extends the lifetime; a negative one shortens it. */
const expired = (at: string | null | undefined, freshMs: number, now: number, slackMs = 0): boolean => {
  const observed = Date.parse(at ?? "");
  return !Number.isFinite(observed) || now - observed >= freshMs + slackMs || now < observed;
};
/** CLI model rows change with CLI releases, not per request. */
export const CLI_MODELS_FRESH_MS = 3_600_000;
const CLI_MODELS_RETRY_MS = 300_000;
export type EligibilityReason = "eligible" | "disabled" | "model-required" | "catalog-unknown" | "catalog-stale" | "model-unavailable" | "quota-unknown" | "quota-stale" | "scope-unknown" | "exhausted" | "credits-required" | "credits-blocked" | "reset-unverified" | "cooldown" | "auth-unavailable";
export interface Observation {
  quota: QuotaSnapshot | null;
  /** When the CLI last reported Claude usage, including model-scoped windows. */
  claudeUsageObservedAt?: string;
  models: CatalogModel[];
  catalogAt: string | null;
  /** The Claude CLI's own model rows and when they were read. Display and
   * alias metadata only; eligibility stays keyed on `models` ids. */
  cliModels?: CliModel[];
  cliModelsAt?: string;
  attemptedAt: string | null;
  error: string | null;
  blocked?: "auth-unavailable" | "cooldown";
  cooldownUntil?: string;
  usageCeilingBuckets?: string[];
}
export interface QuotaObserved { source: "inference" | "probe"; windows: QuotaWindow[]; requestId?: string | undefined; meta?: QuotaHeaderMeta | undefined }
export const emptyObservation = (): Observation => ({ quota: null, models: [], catalogAt: null, attemptedAt: null, error: null });
const snapshotOf = ({ cliModels: _cliModels, probeMeta: _probeMeta, loginRequired: _loginRequired, ...snapshot }: QuotaRead): QuotaSnapshot => snapshot;
const cliModelsFresh = (o: Observation, now: number): boolean =>
  !!o.cliModelsAt && now - Date.parse(o.cliModelsAt) < CLI_MODELS_FRESH_MS && now >= Date.parse(o.cliModelsAt);

/** Unknown scopes are never guessed to grant model access. */
export type WindowScope = "all" | "opus" | "sonnet" | "fable" | "gemini" | "gemini-argon" | "gemini-carbon" | "3p" | "unknown";
export function windowScope(provider: Provider, bucket: string): WindowScope {
  if (provider === "codex") return /^codex:(primary|secondary)$/.test(bucket) ? "all" : "unknown";
  if (provider === "antigravity") {
    if (/^gemini-(?:5h|weekly)$/.test(bucket)) return "gemini";
    if (/^gemini-argon(?:-wtu)?-(?:5h|weekly)$/.test(bucket)) return "gemini-argon";
    if (/^gemini-carbon(?:-wtu)?-(?:5h|weekly)$/.test(bucket)) return "gemini-carbon";
    if (/^3p-(?:5h|weekly)$/.test(bucket)) return "3p";
    return "unknown";
  }
  if (["five_hour", "seven_day", "seven_day_oauth_apps"].includes(bucket)) return "all";
  if (bucket === "seven_day_opus") return "opus";
  if (bucket === "seven_day_sonnet") return "sonnet";
  if (bucket === CLAUDE_FABLE_WEEKLY_BUCKET) return "fable";
  return "unknown";
}
function antigravityModelScope(model: string, windows: readonly QuotaWindow[]): WindowScope {
  const lower = model.toLowerCase();
  if (/^gemini-pro-orchestrator(?:-|$)/.test(lower)) return "unknown";
  if (lower.startsWith("gemini-")) {
    if (lower.includes("argon")) {
      return windows.some(w => windowScope("antigravity", w.bucket) === "gemini-argon") ? "gemini-argon" : "gemini";
    }
    if (lower.includes("carbon")) {
      return windows.some(w => windowScope("antigravity", w.bucket) === "gemini-carbon") ? "gemini-carbon" : "gemini";
    }
    return "gemini";
  }
  if (/^(?:claude|gpt)-/.test(lower)) return "3p";
  return "unknown";
}
const isClaudeFamilyModel = (model: string) => /^claude-(opus|sonnet|haiku|fable)-/.test(model);

function fableQuotaStale(observation: Observation, model: string, now: number, slackMs: number): boolean {
  if (observation.quota?.provider !== "claude" || !model.startsWith("claude-fable-")) return false;
  return expired(observation.claudeUsageObservedAt, QUOTA_FRESH_MS, now, slackMs);
}

function applies(provider: Provider, window: QuotaWindow, model: string, allWindows: readonly QuotaWindow[]): boolean {
  const scope = windowScope(provider, window.bucket);
  if (provider === "antigravity") {
    const target = antigravityModelScope(model, allWindows);
    return target === "unknown" ? true : scope === target || scope === "unknown";
  }
  if (scope === "fable") return model.startsWith("claude-fable-");
  return scope === "all" || scope === "unknown" || !isClaudeFamilyModel(model) || model.startsWith(`claude-${scope}-`);
}
export function applicableWindows(provider: Provider, observation: Observation, model: string): QuotaWindow[] {
  const all = observation.quota?.windows ?? [];
  return all.filter(w => applies(provider, w, model, all));
}
const ceilingPercent = (ceiling: UsageCeiling | undefined, w: QuotaWindow) =>
  w.windowMinutes === null ? undefined : w.windowMinutes < WEEKLY_MINUTES ? ceiling?.shortPercent : ceiling?.weeklyPercent;
/**
 * The observation as pool selection sees it under an owner's ceiling:
 * each capped window is rescaled so the ceiling reads as 100% used. Exhaustion,
 * the short-window reserve and weekly pace then apply to the allowed share.
 * The ceiling bounds the account's total use, the owner's own included.
 */
export function withCeiling(observation: Observation, ceiling: UsageCeiling | undefined): Observation {
  if (!observation.quota || (!ceiling?.shortPercent && !ceiling?.weeklyPercent)) return observation;
  return {
    ...observation,
    usageCeilingBuckets: observation.quota.windows.filter(w => {
      const percent = ceilingPercent(ceiling, w);
      const used = w.usedPercent ?? (w.remainingPercent === null ? null : 100 - w.remainingPercent);
      return percent !== undefined && used !== null && used >= percent;
    }).map(w => w.bucket),
    quota: {
      ...observation.quota, windows: observation.quota.windows.map(w => {
        const percent = ceilingPercent(ceiling, w);
        const used = w.usedPercent ?? (w.remainingPercent === null ? null : 100 - w.remainingPercent);
        if (!percent || used === null) return w;
        const scaled = Math.min(100, tenth(used * 100 / percent));
        return { ...w, usedPercent: scaled, remainingPercent: tenth(100 - scaled) };
      })
    }
  };
}
/** Short-window burn in points of the allowed share, to match `withCeiling`. */
export function burnWithCeiling(burn: Readonly<Record<string, number>>, ceiling: UsageCeiling | undefined): Record<string, number> {
  const percent = ceiling?.shortPercent;
  return Object.fromEntries(Object.entries(burn).map(([bucket, rate]) => [bucket, percent ? rate * 100 / percent : rate]));
}
/** How a sized session fits: by Claude plan capacity units when the plan and a short window
 * are known (v1 calibration covers Claude only), otherwise by the size's percentage reserve. */
type SessionSizing = Pick<SelectionEvidence, "sessionSize" | "sessionSizeFit" | "effectiveShortReservePercent" | "shortPlanCapacityUnits" | "shortProjectedCapacityUnits">;
function sessionSizing(provider: Provider, observation: Observation, projected: number | undefined, options: SelectionOptions): SessionSizing {
  const size = options.sessionSize;
  if (!size) return {};
  const plan = provider === "claude" ? observation.quota?.planCapacityUnits : undefined;
  const shortPlanCapacityUnits = plan === undefined ? undefined : round4(plan * (options.shortCeilingPercent ?? 100) / 100);
  const shortProjectedCapacityUnits = shortPlanCapacityUnits === undefined || projected === undefined ? undefined
    : Math.round(shortPlanCapacityUnits * Math.max(0, projected) * 100) / 10_000;
  const reserve = SESSION_SIZE_RESERVE_PERCENT[size];
  const fit: SessionSizeFit = shortProjectedCapacityUnits !== undefined
    ? shortProjectedCapacityUnits >= SESSION_SIZE_MIN_UNITS[size] ? "fits" : "tight"
    : (projected ?? 100) >= reserve ? "unknown" : "tight";
  return { sessionSize: size, sessionSizeFit: fit, effectiveShortReservePercent: reserve,
    ...(shortPlanCapacityUnits === undefined ? {} : { shortPlanCapacityUnits }),
    ...(shortProjectedCapacityUnits === undefined ? {} : { shortProjectedCapacityUnits }) };
}
/** `burn` holds recent use per short-window bucket in points per hour (PoolEvidence.burn). */
export function selectionEvidence(provider: Provider, observation: Observation, model: string, reservations: number, now = Date.now(), burn: Readonly<Record<string, number>> = {}, options: SelectionOptions = {}): SelectionEvidence {
  const windows = applicableWindows(provider, observation, model);
  const headroomPercent = windows.length && windows.every(w => w.remainingPercent !== null)
    ? Math.min(...windows.map(w => w.remainingPercent!)) : null;
  const short = windows.filter(w => w.windowMinutes !== null && w.windowMinutes < WEEKLY_MINUTES && w.remainingPercent !== null);
  const projected = short.map(w => {
    const rate = burn[w.bucket] ?? null, hours = w.resetsAt ? Math.max(Date.parse(w.resetsAt) - now, 0) / HOUR_MS : 0;
    return { headroom: tenth(w.remainingPercent! - (rate ?? 0) * hours), rate: rate === null ? null : tenth(rate) };
  }).sort((a, b) => a.headroom - b.headroom)[0];
  const weekly = windows.filter(w => w.windowMinutes === WEEKLY_MINUTES && w.usedPercent !== null);
  const unstarted = (w: QuotaWindow) => w.usedPercent === 0 && !w.resetsAt;
  const paces = weekly.filter(w => w.resetsAt && !unstarted(w)).map(w => {
    const left = Math.min(Math.max((Date.parse(w.resetsAt!) - now) / (WEEKLY_MINUTES * 60_000), 0), 1);
    return tenth((1 - left) * 100 - w.usedPercent!);
  });
  const quota = observation.quota;
  const credits = creditsNeeded(provider, observation) ? { creditsRequired: true as const, creditBalance: quota!.credits!.balance } : {};
  return { ...credits, headroomPercent, limitingBuckets: headroomPercent === null ? [] : windows.filter(w => w.remainingPercent === headroomPercent).map(w => w.bucket).sort(),
    reservations, catalogAt: observation.catalogAt, quotaAt: observation.quota?.observedAt ?? null,
    shortHeadroomPercent: short.length ? Math.min(...short.map(w => w.remainingPercent!)) : null,
    shortProjectedHeadroomPercent: projected?.headroom ?? null, shortBurnPercentPerHour: projected?.rate ?? null,
    shortUnstarted: short.some(unstarted),
    weeklyUnstarted: weekly.some(unstarted), weeklyPacePercent: paces.length ? Math.min(...paces) : null,
    recentStarts: options.recentStarts ?? 0, ...sessionSizing(provider, observation, projected?.headroom, options) };
}
/**
 * Codex's permission and credit read expires on its own clock, which passive
 * headers do not move; a header that shows the general allowance used up after
 * a "permitted" read also calls for a new read before admission.
 */
function codexPermissionNeedsRead(o: Observation, now: number, slackMs: number): boolean {
  const quota = o.quota;
  if (quota?.provider !== "codex" || quota.ordinaryUsageAllowed === undefined) return false;
  return expired(quota.ordinaryUsageObservedAt, QUOTA_FRESH_MS, now, slackMs) || permissionContradicted(quota);
}
/** A "permitted" read followed by a response header that shows the general allowance used up. */
function permissionContradicted(quota: QuotaSnapshot): boolean {
  return quota.ordinaryUsageAllowed === true && quota.source === "inference" &&
    Date.parse(quota.observedAt) > Date.parse(quota.ordinaryUsageObservedAt ?? quota.observedAt) &&
    quota.windows.some(w => windowScope("codex", w.bucket) === "all" && w.remainingPercent !== null && w.remainingPercent <= 0);
}
/**
 * Claude's plan capacity comes only from the usage probe; after a restart, response headers
 * alone leave it unknown, and a sized session would fall back to a percentage reserve. Probe
 * once, and again at most every CLI_MODELS_RETRY_MS while the probe cannot name the plan.
 */
function claudePlanNeedsProbe(o: Observation, now: number): boolean {
  const quota = o.quota;
  if (quota?.source !== "inference" || quota.planCapacityUnits !== undefined) return false;
  const probed = Date.parse(o.claudeUsageObservedAt ?? "");
  return !Number.isFinite(probed) || now - probed >= CLI_MODELS_RETRY_MS || now < probed;
}
/** Codex refuses included usage while credits it would spend are on hand. */
function creditsNeeded(provider: Provider, observation: Observation): boolean {
  const quota = observation.quota;
  return provider === "codex" && quota?.ordinaryUsageAllowed === false && creditsUsable(quota.credits);
}
const projectedHeadroom = (e: SelectionEvidence) => e.shortProjectedHeadroomPercent ?? e.shortHeadroomPercent;
const effectiveReserve = (e: SelectionEvidence) => e.effectiveShortReservePercent ?? SHORT_RESERVE_PERCENT;
/** A sized session keeps the reserve when it fits or, with no calibrated capacity, keeps its
 * size's percentage reserve; an unsized one keeps SHORT_RESERVE_PERCENT. */
const keepsReserve = (e: SelectionEvidence) => e.sessionSizeFit !== undefined ? e.sessionSizeFit !== "tight" : (projectedHeadroom(e) ?? 100) >= SHORT_RESERVE_PERCENT;
/** Sized sessions rank fitting accounts first, then those with unknown capacity that keep the
 * size's reserve, then the rest. Unsized sessions all rank alike. Nothing is refused. */
const fitRank = (e: SelectionEvidence) => e.sessionSizeFit === "fits" ? 2 : e.sessionSizeFit === "tight" ? 0 : 1;
// Pace lies in [-100, 100]; no started weekly window ranks last.
const pace = (e: SelectionEvidence) => e.weeklyPacePercent ?? -101;
/** Weekly allowance that would otherwise go unused: an unstarted weekly timer (when not tight
 * for a requested session size), or behind pace with the short-window reserve kept. Weekly pace
 * spreads startup reservations among these accounts before any account ahead of pace takes a session. */
const coldWeek = (e: SelectionEvidence) => e.weeklyUnstarted && e.sessionSizeFit !== "tight";
const behindPace = (e: SelectionEvidence) => coldWeek(e) || (keepsReserve(e) && e.weeklyPacePercent !== null && e.weeklyPacePercent >= 0);
/** Among otherwise even accounts, a small session takes the smallest known plan and a large
 * one the largest, keeping big windows for big work. Unknown plans follow known ones. */
function planAffinity(a: SelectionEvidence, b: SelectionEvidence): number {
  const direction = a.sessionSize === "small" ? 1 : a.sessionSize === "large" ? -1 : 0;
  if (!direction) return 0;
  const unknown = (e: SelectionEvidence) => Number(e.shortPlanCapacityUnits === undefined);
  return unknown(a) - unknown(b) || direction * ((a.shortPlanCapacityUnits ?? 0) - (b.shortPlanCapacityUnits ?? 0));
}
/** Among accounts under the reserve: for a sized session, the most projected capacity units
 * (known before unknown); then the most projected short-window headroom. */
function tightHeadroomOrder(a: SelectionEvidence, b: SelectionEvidence): number {
  const headroom = (projectedHeadroom(b) ?? 100) - (projectedHeadroom(a) ?? 100);
  if (a.sessionSize === undefined) return headroom;
  const known = (e: SelectionEvidence) => Number(e.shortProjectedCapacityUnits !== undefined);
  return known(b) - known(a) || (b.shortProjectedCapacityUnits ?? -1) - (a.shortProjectedCapacityUnits ?? -1) || headroom;
}
/** Unstarted weekly timer first, then the projected short-window reserve, then weekly pace:
 * accounts within PACE_BAND_POINTS of `leader` (the furthest behind) by plan affinity and
 * projected headroom, the rest furthest behind first. */
function weeklyPaceOrder(a: SelectionEvidence, b: SelectionEvidence, leader: number): number {
  const inBand = (e: SelectionEvidence) => pace(e) >= leader - PACE_BAND_POINTS, keeps = keepsReserve(a);
  return Number(coldWeek(b)) - Number(coldWeek(a)) ||
    Number(keepsReserve(b)) - Number(keeps) ||
    (keeps ? Number(inBand(b)) - Number(inBand(a)) || (inBand(a) ? planAffinity(a, b) || (projectedHeadroom(b) ?? 100) - (projectedHeadroom(a) ?? 100) : 0)
      : tightHeadroomOrder(a, b)) ||
    pace(b) - pace(a);
}
/** Warm weekly pace starts idle timers before using warm accounts: 2 for an unstarted weekly
 * window, 1 for an unstarted short window with the reserve's headroom in every applicable
 * window, 0 otherwise. Tight accounts and accounts with a start since the last quota
 * observation never win the warm tier. */
const warmRank = (e: SelectionEvidence) => e.recentStarts > 0 || e.sessionSizeFit === "tight" ? 0
  : e.weeklyUnstarted ? 2 : e.shortUnstarted && (e.headroomPercent ?? 0) >= effectiveReserve(e) ? 1 : 0;
/** Input is already eligible and in cursor order; stable ties preserve that order. Each key
 * reads only the two candidates' evidence and their preceding tier's leader, so the order is total. */
export function rankCandidates(policy: PoolPolicy, candidates: { accountId: string; evidence: SelectionEvidence }[]) {
  const tierKey = (e: SelectionEvidence) => `${Number(!!e.creditsRequired)}:${fitRank(e)}`;
  const leaders = new Map<string, number>();
  for (const { evidence: e } of candidates) {
    if (!keepsReserve(e) || (policy === "weekly-pace-warm" && warmRank(e) > 0)) continue;
    const key = tierKey(e);
    leaders.set(key, Math.max(leaders.get(key) ?? -101, pace(e)));
  }
  const weeklyPace = (a: SelectionEvidence, b: SelectionEvidence) =>
    Number(behindPace(b)) - Number(behindPace(a)) || a.reservations - b.reservations || weeklyPaceOrder(a, b, leaders.get(tierKey(a)) ?? -101);
  const order = (a: SelectionEvidence, b: SelectionEvidence): number => {
    switch (policy) {
      case "most-remaining": return a.reservations - b.reservations || (b.headroomPercent ?? -1) - (a.headroomPercent ?? -1);
      case "weekly-pace": return weeklyPace(a, b);
      case "weekly-pace-warm": return warmRank(b) - warmRank(a) || (warmRank(a) > 0 ? planAffinity(a, b) || pace(b) - pace(a) : weeklyPace(a, b));
      default: return a.reservations - b.reservations;
    }
  };
  return [...candidates].sort(({ evidence: a }, { evidence: b }) => Number(!!a.creditsRequired) - Number(!!b.creditsRequired) ||
    fitRank(b) - fitRank(a) || order(a, b));
}
/** The persisted, human-readable explanation of an automatic or manual choice. */
export function selectionReason(policy: PoolPolicy, e: SelectionEvidence): string {
  if (!e.sessionSize) return baseReason(policy, e);
  const units = e.shortProjectedCapacityUnits === undefined ? "" : `, ${e.shortProjectedCapacityUnits} short units`;
  return `${baseReason(policy, e)}; ${e.sessionSize} session (${e.sessionSizeFit}${units})`;
}
function baseReason(policy: PoolPolicy, e: SelectionEvidence): string {
  const spread = "; among accounts with fewest startup reservations";
  if (e.creditsRequired) return `Credits allowed: included usage is used up, so this session spends Codex credits (balance ${e.creditBalance ?? "not reported"})${policy === "manual" ? "; explicit manual account" : spread}`;
  if (policy === "most-remaining") return `Most remaining: tightest window has ${e.headroomPercent}% remaining${spread}`;
  if (policy === "round-robin") return "Round robin among eligible accounts";
  if (policy === "manual") return "Explicit manual account";
  const name = POLICY_LABELS[policy];
  if (policy === "weekly-pace-warm" && warmRank(e) === 2) return `${name}: weekly window not started; this session starts its timer`;
  if (policy === "weekly-pace-warm" && warmRank(e) === 1) return `${name}: short window not started; this session starts its timer (headroom ${e.headroomPercent}%)`;
  const among = behindPace(e) ? "; among accounts behind weekly pace, fewest startup reservations"
    : "; no candidate is behind weekly pace, so among all with fewest startup reservations";
  const short = e.shortHeadroomPercent === null ? "not reported" : `${e.shortHeadroomPercent}%` +
    (e.shortBurnPercentPerHour === null ? "" : `, ${projectedHeadroom(e)}% projected at reset at ${e.shortBurnPercentPerHour} points/hour`);
  if (coldWeek(e)) return `${name}: weekly window not started; this session starts its timer${among}`;
  if (!keepsReserve(e)) return e.sessionSizeFit === "tight" && e.shortProjectedCapacityUnits !== undefined
    ? `${name}: every candidate is under the ${e.sessionSize} capacity target (this one has ${e.shortProjectedCapacityUnits} short units; ${short})${among}`
    : `${name}: every candidate is under the ${effectiveReserve(e)}% short-window reserve; this one has the most (${short})${among}`;
  const paceText = e.weeklyPacePercent === null ? "no started weekly window"
    : e.weeklyPacePercent >= 0 ? `${e.weeklyPacePercent} points behind weekly pace` : `${-e.weeklyPacePercent} points ahead of weekly pace`;
  return `${name}: ${paceText}; short-window headroom ${short}${among}`;
}
/** `graceMs` (COMMIT_GRACE_MS at commit) forgives only age: expired evidence and a just-passed reset. */
export function eligibility(provider: Provider, enabled: boolean, model: string | undefined, observation: Observation, automatic: boolean, now = Date.now(), credits: CreditPolicy = { allow: false }, graceMs = 0): EligibilityReason {
  if (!enabled) return "disabled";
  if (observation.blocked) return observation.blocked;
  if (!model) return "model-required";
  if (!observation.catalogAt) return "catalog-unknown";
  if (expired(observation.catalogAt, CATALOG_FRESH_MS, now, graceMs)) return "catalog-stale";
  if (!observation.models.some((m) => m.id === model)) return "model-unavailable";
  const quota = observation.quota;
  const windows = applicableWindows(provider, observation, model);
  if (windows.some(w => observation.usageCeilingBuckets?.includes(w.bucket))) return "exhausted";
  const permission = provider === "codex" ? quota?.ordinaryUsageAllowed : undefined;
  if (permission === false) {
    if (!creditsNeeded(provider, observation)) return "exhausted";
    // Credits stand in for the general included allowance only; any other applicable window still binds.
    const other = windows.filter(w => windowScope(provider, w.bucket) !== "all");
    if (other.some(w => w.remainingPercent !== null && w.remainingPercent <= 0)) return "exhausted";
    if (credits.ownerBlocked) return "credits-blocked";
    // Consent is asked for only when it would admit the account.
    if (observation.error) return "quota-unknown";
    if (automatic && other.length) return "scope-unknown";
    if (!credits.allow) return "credits-required";
    // Spending money needs current evidence: the credit state is as old as the permission read with it.
    if (expired(quota!.ordinaryUsageObservedAt, QUOTA_FRESH_MS, now, graceMs)) return "quota-stale";
    return "eligible";
  }
  if (permission === true) {
    if (observation.error) return "quota-unknown";
    if (expired(quota!.ordinaryUsageObservedAt ?? quota!.observedAt, QUOTA_FRESH_MS, now, graceMs)) return "quota-stale";
    // A later response showing the allowance used up outranks the permission until a new read.
    if (permissionContradicted(quota!)) return "quota-stale";
  }
  // Known rejection is retained even when freshness expires; only new evidence clears it.
  if (windows.some((w) => w.remainingPercent !== null && w.remainingPercent <= 0 &&
    !(permission === true && windowScope(provider, w.bucket) === "all"))) return "exhausted";
  if (!automatic) return "eligible";
  if (!quota || observation.error || !windows.length || windows.some((w) => w.remainingPercent === null)) return "quota-unknown";
  if (expired(quota.observedAt, QUOTA_FRESH_MS, now, graceMs) || fableQuotaStale(observation, model, now, graceMs)) return "quota-stale";
  if (windows.some((w) => windowScope(provider, w.bucket) === "unknown" || (provider === "claude" && ["opus", "sonnet"].includes(windowScope(provider, w.bucket)) && !isClaudeFamilyModel(model))) || (provider === "antigravity" && antigravityModelScope(model, quota.windows) === "unknown")) return "scope-unknown";
  // A window with no recorded use and no reset time has not started yet; its
  // full headroom is observed, not inferred from a passed reset.
  if (permission !== true && windows.some((w) => w.resetsAt ? Date.parse(w.resetsAt) <= now - graceMs : w.usedPercent !== 0)) return "reset-unverified";
  return "eligible";
}

interface BurnSample { at: number; used: number; resetsAt: number }
/** `generation` is the account's at the job's start; after an invalidation the job's result is discarded, so it is never joined.
 * `rejections` is the account's count when the job's quota read began; that read cannot clear a later one. */
interface Job { observation: Promise<Observation>; read: Promise<QuotaRead> | undefined; ticket: number; generation: number | undefined; rejections: number }
export interface QuotaRefreshOptions {
  afterRejection?: boolean;
  /** Asked just before a read starts; false answers from the last observation. */
  allowed?: () => boolean;
  onRead?: () => void;
}
/** The control layer's definitive refusal; a transient credential or upstream failure has another code. */
export const isLoginRequired = (error: unknown): boolean =>
  (error as { details?: { code?: unknown } } | undefined)?.details?.code === "login_required";
/** An ended login blocks for a minute, never shortening a longer cooldown already set (a 429's Retry-After). */
const loginCooldown = (existing: string | undefined): string =>
  new Date(Math.max(Date.now() + 60_000, Date.parse(existing ?? "") || 0)).toISOString();
/** Bounded, demand-owned observations; no timers, persistence or background work. */
export class PoolEvidence {
  /** Called when an account's quota observation changes. `observed` holds only
   * the windows this read reported; the observation carries merged state. */
  onQuota?: (id: string, observation: Observation, observed: QuotaObserved) => void;
  private readonly generations = new Map<string, number>();
  invalidate(id: string): void { this.generations.set(id, (this.generations.get(id) ?? 0) + 1); this.values.delete(id); this.retryAt.delete(id); this.quotaFreshUntil.delete(id); this.quotaRetryAt.delete(id); this.cliRetryAt.delete(id); this.discoveryRetryAt.delete(id); this.samples.delete(id); this.probedAt.delete(id); }
  /** Rejections recorded per account. A read already under way when one arrives cannot clear it, and
   * two rejections can share a deadline, so they are counted rather than compared. */
  private readonly rejections = new Map<string, number>();
  private rejectionCount(id: string): number { return this.rejections.get(id) ?? 0; }
  private noteRejection(id: string): void { this.rejections.set(id, this.rejectionCount(id) + 1); }
  /** Catalog reads recorded per account, successful or not, in the order they finished. */
  private readonly catalogReads = new Map<string, number>();
  private noteCatalogRead(id: string): number { const read = (this.catalogReads.get(id) ?? 0) + 1; this.catalogReads.set(id, read); return read; }
  /** When each account's last successful quota probe was observed. Response headers move
   * `quota.observedAt` but may carry other windows forward unread, so they do not count here. */
  private readonly probedAt = new Map<string, string>();
  /** Recent short-window use per account and bucket, memory-only and bounded by BURN_LOOKBACK_MS. */
  private readonly samples = new Map<string, Map<string, BurnSample[]>>();
  private sample(id: string, windows: QuotaWindow[], at: number): void {
    const buckets = this.samples.get(id) ?? new Map<string, BurnSample[]>();
    for (const w of windows) {
      if (w.windowMinutes === null || w.windowMinutes >= WEEKLY_MINUTES || w.usedPercent === null || !w.resetsAt) continue;
      const next = { at, used: w.usedPercent, resetsAt: Date.parse(w.resetsAt) };
      let list = buckets.get(w.bucket) ?? [];
      const last = list.at(-1);
      // A moved reset or a real drop starts a new window. Probes round to whole
      // points and their reset to the minute, so small differences are noise.
      if (last && (Math.abs(last.resetsAt - next.resetsAt) > 5 * 60_000 || next.used < last.used - 1)) list = [];
      if (list.length >= 2 && at - list.at(-2)!.at < BURN_SAMPLE_MS) list[list.length - 1] = next; else list.push(next);
      buckets.set(w.bucket, list.filter(s => s.at >= at - BURN_LOOKBACK_MS));
    }
    this.samples.set(id, buckets);
  }
  /** Points per hour used in each short window over its recent samples; buckets with too short a history are omitted. */
  burn(id: string): Record<string, number> {
    const rates: Record<string, number> = {};
    for (const [bucket, list] of this.samples.get(id) ?? []) {
      const first = list[0], last = list.at(-1);
      if (first && last && last.at - first.at >= BURN_MIN_SPAN_MS) rates[bucket] = Math.max(0, (last.used - first.used) / ((last.at - first.at) / HOUR_MS));
    }
    return rates;
  }
  private readonly values = new Map<string, Observation>();
  /** Full refreshes (catalog and quota) and quota-only reads under way, by account.
   * `ticket` orders when each quota read began; a full refresh that joined a
   * quota-only read carries that read's ticket. */
  private readonly jobs = new Map<string, Job>();
  private readonly quotaJobs = new Map<string, Job>();
  private tickets = 0;
  /** Accounts with a read under way; at most four, however many reads each has. */
  active(): number { return new Set([...this.jobs.keys(), ...this.quotaJobs.keys()]).size; }
  private holds(id: string): boolean { return this.jobs.has(id) || this.quotaJobs.has(id); }
  private current(id: string, job: Job | undefined): boolean { return !!job && job.generation === this.generations.get(id); }
  /** A read for the account begun before its last invalidation, still upstream. */
  private staleJob(id: string): Job | undefined { return [this.jobs.get(id), this.quotaJobs.get(id)].find(job => job && !this.current(id, job)); }
  /** Resolves when any read under way settles. */
  private anySettled(): Promise<unknown> {
    return Promise.race([...this.jobs.values(), ...this.quotaJobs.values()].map(job => job.observation.catch(() => undefined)));
  }
  /** Admission workers waiting for a read slot or for an invalidated read to end. Each
   * reserves a slot that quota-only reads leave to it, so dashboard and post-rejection
   * reads cannot hold admission past its deadline. */
  private admissionWaiters = 0;
  private slotWaiters: (() => void)[] = [];
  /** Resolves when a read settles or an admission worker stops waiting. */
  private slotChange(): Promise<void> { return new Promise(resolve => this.slotWaiters.push(resolve)); }
  private wake(): void { const waiters = this.slotWaiters; this.slotWaiters = []; for (const resolve of waiters) resolve(); }
  /** Full refresh backoff: a refresh within it answers from the last observation. */
  private readonly retryAt = new Map<string, number>();
  /** A quota-only read within a second of a successful quota read answers from it. */
  private readonly quotaFreshUntil = new Map<string, number>();
  /** Set only by a failed quota read (its Retry-After, at least 5 s); a successful one clears it. */
  private readonly quotaRetryAt = new Map<string, number>();
  private noteQuotaRead(id: string, ok: boolean, retryAfterSeconds: number | undefined): void {
    const now = Date.now();
    if (ok) { this.quotaFreshUntil.set(id, now + 1000); this.quotaRetryAt.delete(id); }
    else this.quotaRetryAt.set(id, now + Math.max(5, Math.min(retryAfterSeconds ?? 5, 3600)) * 1000);
  }
  private readonly catalog: (id: string) => Promise<CatalogModel[]>;
  private readonly quota: (id: string) => Promise<QuotaRead>;
  private readonly credentialVersion: ((id: string) => string | undefined) | undefined;
  constructor(catalog: (id: string) => Promise<CatalogModel[]>, quota: (id: string) => Promise<QuotaRead>, credentialVersion?: (id: string) => string | undefined) {
    this.catalog = catalog;
    this.quota = quota;
    this.credentialVersion = credentialVersion;
  }
  reject(id: string, status: number, retryAfter?: string): void {
    if (![401, 403, 429].includes(status)) return;
    const seconds = retryAfter && /^\d{1,6}$/.test(retryAfter) ? Math.min(Number(retryAfter), 3600) : 60;
    this.noteRejection(id);
    this.values.set(id, { ...this.get(id), blocked: status === 429 ? "cooldown" : "auth-unavailable", cooldownUntil: new Date(Date.now() + seconds * 1000).toISOString() });
  }
  get(id: string): Observation { return this.values.get(id) ?? emptyObservation(); }
  /**
   * Record the quota windows a successful proxied response carried. Buckets
   * the headers do not report keep their last probed values, so Claude's
   * model-family weeklies survive; a 2xx also clears an earlier rejection and
   * a failed quota probe, since the credential has just worked. Catalog
   * failures are untouched: a response proves nothing about the catalog.
   */
  observe(id: string, provider: Provider, headers: ResponseHeaders, now = Date.now(), requestId?: string): boolean {
    const windows = normalizeResponseHeaderQuotas(provider, headers, now);
    if (!windows.length) return false;
    const meta = normalizeResponseHeaderMeta(provider, headers);
    const { blocked: _blocked, cooldownUntil: _cooldownUntil, ...previous } = this.get(id);
    const carried = previous.quota?.windows.filter(w => !windows.some(n => n.bucket === w.bucket)) ?? [];
    // A header without the window length keeps the probed one, so ceilings and pace still classify it.
    const merged = windows.map(w => w.windowMinutes !== null ? w
      : { ...w, windowMinutes: previous.quota?.windows.find(p => p.bucket === w.bucket)?.windowMinutes ?? null });
    this.values.set(id, { ...previous,
      quota: { ...previous.quota, accountId: id, provider, observedAt: new Date(now).toISOString(), status: "ok", windows: [...merged, ...carried], source: "inference" },
      error: quotaRefreshFailed(previous.error) ? null : previous.error });
    this.sample(id, windows, now);
    this.onQuota?.(id, this.get(id), { source: "inference", windows, requestId, ...(meta ? { meta } : {}) });
    return true;
  }
  /** `at` is when the provider was read; a caller serving a cached catalog must not pass a later time.
   * A read that worked clears a login error, except one from quota, which also blocks the account. */
  setCatalog(id: string, models: CatalogModel[], at = Date.now()): void {
    this.noteCatalogRead(id);
    const previous = this.get(id);
    this.values.set(id, { ...previous, models, catalogAt: new Date(at).toISOString(),
      error: previous.error === LOGIN_ENDED && !previous.blocked ? null : previous.error });
  }
  /** A catalog read found the login ended. As after a full refresh that did, no catalog is held, so
   * nothing prepared on it commits, and the error stays until a later read proves the login. */
  catalogLoginEnded(id: string): void {
    this.noteCatalogRead(id);
    this.values.set(id, { ...this.get(id), catalogAt: null, error: LOGIN_ENDED });
  }
  /** True for evidence that cannot admit now or has less than ADMISSION_LEAD_MS left. */
  needsRefresh(provider: Provider, model: string, id: string, now = Date.now(), credits?: CreditPolicy, sessionSize?: SessionSize): boolean {
    const o = this.get(id);
    if (o.blocked && Date.parse(o.cooldownUntil ?? "") > now) return false;
    const reason = eligibility(provider, true, model, o, true, now, credits);
    // A reread before a reset cannot move it, so quota probed within the lead time is not probed again for one still ahead.
    const resetBy = expired(this.probedAt.get(id), ADMISSION_LEAD_MS, now) ? now + ADMISSION_LEAD_MS : now;
    return !!o.blocked || !!o.error || expired(o.catalogAt, CATALOG_FRESH_MS, now, -ADMISSION_LEAD_MS) ||
      expired(o.quota?.observedAt, QUOTA_FRESH_MS, now, -ADMISSION_LEAD_MS) ||
      fableQuotaStale(o, model, now, -ADMISSION_LEAD_MS) || codexPermissionNeedsRead(o, now, -ADMISSION_LEAD_MS) || (!!sessionSize && provider === "claude" && claudePlanNeedsProbe(o, now)) ||
      applicableWindows(provider, o, model).some(w => !!w.resetsAt && Date.parse(w.resetsAt) <= resetBy) ||
      ["quota-unknown", "quota-stale", "reset-unverified"].includes(reason);
  }
  /** Demand-owned queue: at most four account reads globally, no retry loop/polling.
   * Aborting a waiter leaves shared reads to finish within their provider deadlines. */
  async refreshAdmission(ids: string[], provider: Provider, model: string, signal: AbortSignal, allowed: (id: string) => boolean, credits?: CreditPolicy, sessionSize?: SessionSize): Promise<void> {
    const wait = async (job: Promise<unknown>) => {
      signal.throwIfAborted();
      let abort!: () => void;
      try {
        await Promise.race([job, new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        })]);
      } finally { signal.removeEventListener("abort", abort); }
    };
    const queue = [...new Set(ids)].slice(0, 16);
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        signal.throwIfAborted();
        if (!allowed(id) || !this.needsRefresh(provider, model, id, Date.now(), credits, sessionSize)) continue;
        // Wait out a read begun before an invalidation, then for a slot, counted as an
        // admission waiter throughout so quota-only reads cannot take the slot it frees.
        // Leaving the loop, refresh starts at once: no stale read, and a slot or a current read.
        for (;;) {
          const stale = this.staleJob(id);
          if (!stale && (this.holds(id) || this.active() < 4)) break;
          this.admissionWaiters++;
          try { await wait(stale ? stale.observation.catch(() => undefined) : this.anySettled()); }
          finally { this.admissionWaiters--; this.wake(); }
          signal.throwIfAborted();
        }
        const wanted = () => allowed(id) && this.needsRefresh(provider, model, id, Date.now(), credits, sessionSize);
        if (wanted()) await wait(this.refresh(id, { signal, allowed: wanted }).catch(() => undefined));
      }
    }));
  }
  private readonly discoveries = new Map<string, Promise<void>>();
  private readonly discoveryRetryAt = new Map<string, number>();
  private readonly cliReads = new Map<string, Promise<void>>();
  private readonly cliRetryAt = new Map<string, number>();
  /**
   * Catalog discovery with no idle work. For Claude it also reads the CLI's
   * model rows when they are missing or older than CLI_MODELS_FRESH_MS; that
   * read is the usage probe, so its quota is recorded too.
   */
  async discover(ids: string[], signal: AbortSignal, allowed: (id: string) => boolean, provider?: Provider): Promise<void> {
    const queue = [...new Set(ids)].slice(0, 256);
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        signal.throwIfAborted();
        if (!allowed(id)) continue;
        const before = this.get(id), now = Date.now();
        if (before.blocked && Date.parse(before.cooldownUntil ?? "") > now) continue;
        const jobs: Promise<void>[] = [];
        const catalogFresh = !expired(before.catalogAt, CATALOG_FRESH_MS, now, -ADMISSION_LEAD_MS);
        if (!catalogFresh && (this.discoveryRetryAt.get(id) ?? 0) <= now) jobs.push(this.discoverCatalog(id));
        if (provider === "claude" && !cliModelsFresh(before, now) && (this.cliRetryAt.get(id) ?? 0) <= now) jobs.push(this.discoverCliModels(id));
        if (!jobs.length) continue;
        let abort!: () => void;
        try { await Promise.race([Promise.all(jobs), new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        })]); } finally { signal.removeEventListener("abort", abort); }
      }
    }));
  }
  private discoverCatalog(id: string): Promise<void> {
    let job = this.discoveries.get(id);
    if (!job) {
      const generation = this.generations.get(id);
      job = this.catalog(id).then(models => {
        if (generation === this.generations.get(id)) this.setCatalog(id, models);
      }).catch((error: unknown) => {
        // A read begun before an invalidation says nothing about the next one.
        if (generation !== this.generations.get(id)) return;
        if (isLoginRequired(error)) this.catalogLoginEnded(id);
        this.discoveryRetryAt.set(id, Date.now() + 5_000);
      })
        .finally(() => this.discoveries.delete(id));
      this.discoveries.set(id, job);
    }
    return job;
  }
  private discoverCliModels(id: string): Promise<void> {
    let job = this.cliReads.get(id);
    if (!job) {
      const generation = this.generations.get(id);
      job = this.quota(id).then(read => {
        if (generation !== this.generations.get(id)) return;
        const previous = this.get(id), snapshot = snapshotOf(read), ok = snapshot.status === "ok";
        this.values.set(id, { ...previous,
          ...(ok ? { quota: { ...snapshot, source: "probe" }, error: quotaRefreshFailed(previous.error) ? null : previous.error } : {}),
          ...(ok && snapshot.provider === "claude" ? { claudeUsageObservedAt: snapshot.observedAt } : {}),
          ...(read.cliModels ? { cliModels: read.cliModels, cliModelsAt: new Date(Date.now()).toISOString() } : {}) });
        if (ok) { this.probedAt.set(id, snapshot.observedAt); this.sample(id, snapshot.windows, Date.now()); this.onQuota?.(id, this.get(id), { source: "probe", windows: snapshot.windows, ...(read.probeMeta ? { meta: read.probeMeta } : {}) }); }
        if (!read.cliModels) this.cliRetryAt.set(id, Date.now() + CLI_MODELS_RETRY_MS);
      }).catch(() => { this.cliRetryAt.set(id, Date.now() + CLI_MODELS_RETRY_MS); })
        .finally(() => this.cliReads.delete(id));
      this.cliReads.set(id, job);
    }
    return job;
  }
  /** `signal` and `allowed` are asked again before starting after waiting out a read begun
   * before an invalidation, so a caller that gave up starts no new read. */
  refresh(id: string, options: { signal?: AbortSignal; allowed?: () => boolean } = {}): Promise<Observation> {
    // A read begun before an invalidation will be discarded, but it is still upstream and
    // holds the account's slot: wait for it to end, then start afresh if still wanted.
    const stale = this.staleJob(id);
    if (stale) return stale.observation.catch(() => undefined).then(() =>
      options.signal?.aborted || (options.allowed && !options.allowed()) ? this.get(id) : this.refresh(id, options));
    const pending = this.jobs.get(id);
    if (pending) return pending.observation;
    if (!this.holds(id) && this.active() >= 4) return Promise.reject(new Error("quota refresh busy"));
    if ((this.retryAt.get(id) ?? 0) > Date.now()) return Promise.resolve(this.get(id));
    const generation = this.generations.get(id), rejectionsAtStart = this.rejectionCount(id);
    // A quota-only read under way, begun since the last invalidation, answers for
    // the quota half and records its own result. A failed quota read's Retry-After
    // holds here too: the catalog is still read, and the last quota kept.
    const shared = this.quotaJobs.get(id);
    // A shared quota read may have begun before a rejection that this refresh began after.
    let rejections = shared ? shared.rejections : rejectionsAtStart;
    const backoff = !shared && (this.quotaRetryAt.get(id) ?? 0) > Date.now();
    const read = shared?.read ?? (backoff ? undefined : this.quota(id));
    const job = (async () => {
      let quotaVersion: string | undefined, reused = !!shared;
      const quotaRead = read?.then(
        value => { quotaVersion = this.credentialVersion?.(id); return value; },
        error => { quotaVersion = this.credentialVersion?.(id); throw error; },
      );
      // A catalog keeps the time and order in which it was read, but is staged until quota finishes:
      // published alone, it could make an expired binding eligible on quota about to be replaced.
      // A failure is recorded at once, since it can only refuse.
      let catalogRead: number | undefined, staged: Pick<Observation, "models" | "catalogAt"> | undefined;
      const [catalog, first] = await Promise.allSettled([this.catalog(id).then(
        models => { if (generation === this.generations.get(id)) { catalogRead = this.noteCatalogRead(id); staged = { models, catalogAt: new Date(Date.now()).toISOString() }; } },
        (error: unknown) => {
          if (generation === this.generations.get(id)) {
            catalogRead = this.noteCatalogRead(id);
            this.values.set(id, { ...this.get(id), catalogAt: null });
          }
          throw error;
        }), quotaRead]);
      let quota = quotaRead ? first as PromiseSettledResult<QuotaRead> : undefined;
      // If catalog recovery renewed the credential after quota finished on the
      // prior token (e.g. after a plan upgrade), re-read quota once on the new token.
      const afterVersion = this.credentialVersion?.(id);
      if (quota && generation === this.generations.get(id) && catalog.status === "fulfilled" && afterVersion && afterVersion !== quotaVersion) {
        rejections = rejectionsAtStart;
        [quota] = await Promise.allSettled([this.quota(id)]);
        // This read is this refresh's own, so it is sampled and reported here.
        reused = false;
      }
      if (generation !== this.generations.get(id)) return this.get(id);
      const previous = this.get(id), at = new Date(Date.now()).toISOString();
      // A refresh that skipped quota during its backoff did not attempt it, so display staleness is unchanged.
      const attemptedAt = quota ? at : previous.attemptedAt;
      const snapshot = quota?.status === "fulfilled" && quota.value.status === "ok" ? snapshotOf(quota.value) : null;
      const cliModels = quota?.status === "fulfilled" ? quota.value.cliModels : undefined;
      // The reader's error is fixed text plus an already-scrubbed excerpt.
      const reason = quota?.status === "fulfilled" ? quota.value.error : undefined;
      // A catalog outcome recorded since this refresh's own replaces it: a later success drops this
      // failure, and a later login refusal stands even if quota was read.
      const superseded = catalogRead !== this.catalogReads.get(id);
      const recorded = superseded ? previous : staged ?? { models: previous.models, catalogAt: null };
      const failed = catalog.status === "rejected" && !(superseded && previous.catalogAt);
      const refusal = failed ? catalog.reason as { message?: unknown; details?: { code?: unknown } } | undefined : undefined;
      const quotaLoginEnded = quota?.status === "fulfilled" && quota.value.loginRequired === true;
      const loginEnded = isLoginRequired(refusal) || quotaLoginEnded || (superseded && !previous.catalogAt && previous.error === LOGIN_ENDED);
      const error = loginEnded ? LOGIN_ENDED
        // The owner left this provider off, so neither read was sent; say so, not that the account failed.
        : refusal?.details?.code === "provider_disabled" && typeof refusal.message === "string" ? refusal.message
        : failed ? "Account catalog unavailable"
        // Not read during its backoff: the failed read's own error stands. The catalog worked, so a login
        // error stands only if quota set it (see setCatalog).
        : !quota ? (quotaRefreshFailed(previous.error) || (previous.error === LOGIN_ENDED && previous.blocked) ? previous.error : QUOTA_REFRESH_UNAVAILABLE)
        : !snapshot ? (reason ? `${QUOTA_REFRESH_UNAVAILABLE}: ${reason}` : QUOTA_REFRESH_UNAVAILABLE) : null;
      const claudeUsageObservedAt = snapshot?.provider === "claude" ? snapshot.observedAt : previous.claudeUsageObservedAt;
      const result: Observation = {
        quota: snapshot ? { ...snapshot, source: "probe" } : previous.quota,
        ...(claudeUsageObservedAt ? { claudeUsageObservedAt } : {}),
        models: recorded.models,
        catalogAt: quotaLoginEnded ? null : recorded.catalogAt,
        attemptedAt, error,
        ...(cliModels ? { cliModels, cliModelsAt: at } : previous.cliModels ? { cliModels: previous.cliModels, cliModelsAt: previous.cliModelsAt! } : {}),
        ...(quotaLoginEnded ? { blocked: "auth-unavailable" as const, cooldownUntil: loginCooldown(previous.cooldownUntil) }
          : previous.blocked && (rejections !== this.rejectionCount(id) || error || Date.parse(previous.cooldownUntil!) > Date.now()) ? { blocked: previous.blocked, cooldownUntil: previous.cooldownUntil } : {}),
      };
      this.values.set(id, result);
      if (quotaLoginEnded) this.noteRejection(id);
      if (snapshot) this.probedAt.set(id, snapshot.observedAt);
      const probeMeta = quota?.status === "fulfilled" ? quota.value.probeMeta : undefined;
      // A shared read was sampled and reported by the quota-only read that made it.
      if (snapshot && !reused) { this.sample(id, snapshot.windows, Date.now()); this.onQuota?.(id, result, { source: "probe", windows: snapshot.windows, ...(probeMeta ? { meta: probeMeta } : {}) }); }
      const retry = quota?.status === "fulfilled" ? quota.value.retryAfterSeconds : undefined;
      if (quota) this.noteQuotaRead(id, !!snapshot, retry);
      this.retryAt.set(id, Date.now() + (error ? Math.max(5, Math.min(retry ?? 5, 3600)) * 1000 : 1000));
      return result;
    })().finally(() => { this.jobs.delete(id); this.wake(); });
    // A catalog-only refresh (quota in backoff) reads no quota, so no ticket can let it answer a rejection.
    this.jobs.set(id, { observation: job, read, ticket: shared?.ticket ?? (read ? ++this.tickets : -1), generation, rejections });
    return job;
  }
  /**
   * A quota read alone, for display and after a rejection: no catalog read, so
   * Antigravity starts no `agy acp` process. Models and the catalog time are
   * kept, and so is a catalog error, which only a catalog read can clear. A read
   * under way for the account answers for it. It waits for one of the four read
   * slots rather than failing, leaving one slot to each admission waiter, and
   * `allowed` is asked again once it has a slot.
   * A failed quota read's backoff always holds. `afterRejection` also reads within
   * a second of a successful read, and does not join a read that began before
   * the call: a rejection has just contradicted both. `onRead` runs when a read
   * that began after the call answers it.
   */
  async refreshQuota(id: string, options: QuotaRefreshOptions = {}): Promise<Observation> {
    const after = this.tickets;
    for (;;) {
      const pending = this.jobs.get(id) ?? this.quotaJobs.get(id);
      // A read begun before an invalidation, or before a rejection, cannot answer; wait for it to end.
      if (pending && this.current(id, pending) && (!options.afterRejection || pending.ticket > after)) {
        if (pending.ticket > after) options.onRead?.();
        return pending.observation;
      }
      if (pending) { await pending.observation.catch(() => undefined); continue; }
      // Each admission waiter reserves a slot: a slot an admission waiter is waiting for
      // goes to admission, but spare slots beyond those serve quota-only reads at once.
      if (this.active() + this.admissionWaiters >= 4) { await this.slotChange(); continue; }
      if (options.allowed && !options.allowed()) return this.get(id);
      const now = Date.now();
      if ((this.quotaRetryAt.get(id) ?? 0) > now || (!options.afterRejection && (this.quotaFreshUntil.get(id) ?? 0) > now)) return this.get(id);
      options.onRead?.();
      return this.startQuota(id);
    }
  }
  private startQuota(id: string): Promise<Observation> {
    const generation = this.generations.get(id), rejections = this.rejectionCount(id);
    const read = this.quota(id);
    const job = (async () => {
      const [quota] = await Promise.allSettled([read]);
      if (generation !== this.generations.get(id)) return this.get(id);
      const { blocked, cooldownUntil, ...previous } = this.get(id), attemptedAt = new Date(Date.now()).toISOString();
      const snapshot = quota.status === "fulfilled" && quota.value.status === "ok" ? snapshotOf(quota.value) : null;
      const value = quota.status === "fulfilled" ? quota.value : undefined;
      const loginEnded = value?.loginRequired === true;
      // A quota read that worked proves the login, so it also clears a login error.
      const own = (e: string | null) => quotaRefreshFailed(e) || e === LOGIN_ENDED;
      const error = loginEnded ? LOGIN_ENDED
        : snapshot ? (own(previous.error) ? null : previous.error)
        : previous.error && !own(previous.error) ? previous.error
        : value?.error ? `${QUOTA_REFRESH_UNAVAILABLE}: ${value.error}` : QUOTA_REFRESH_UNAVAILABLE;
      const claudeUsageObservedAt = snapshot?.provider === "claude" ? snapshot.observedAt : previous.claudeUsageObservedAt;
      const result: Observation = { ...previous,
        quota: snapshot ? { ...snapshot, source: "probe" } : previous.quota,
        ...(claudeUsageObservedAt ? { claudeUsageObservedAt } : {}),
        catalogAt: loginEnded ? null : previous.catalogAt,
        attemptedAt, error,
        ...(value?.cliModels ? { cliModels: value.cliModels, cliModelsAt: attemptedAt } : {}),
        ...(loginEnded ? { blocked: "auth-unavailable" as const, cooldownUntil: loginCooldown(cooldownUntil) }
          : blocked && (rejections !== this.rejectionCount(id) || error || Date.parse(cooldownUntil!) > Date.now()) ? { blocked, cooldownUntil: cooldownUntil! } : {}),
      };
      this.values.set(id, result);
      if (loginEnded) this.noteRejection(id);
      if (snapshot) { this.probedAt.set(id, snapshot.observedAt); this.sample(id, snapshot.windows, Date.now()); this.onQuota?.(id, result, { source: "probe", windows: snapshot.windows, ...(value?.probeMeta ? { meta: value.probeMeta } : {}) }); }
      this.noteQuotaRead(id, !!snapshot, value?.retryAfterSeconds);
      return result;
    })().finally(() => { this.quotaJobs.delete(id); this.wake(); });
    this.quotaJobs.set(id, { observation: job, read, ticket: ++this.tickets, generation, rejections });
    return job;
  }
}

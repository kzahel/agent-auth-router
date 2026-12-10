// Pool observations are metadata only. Reading an overview never runs a provider.
import type { CatalogModel, CliModel } from "./contract.ts";
import { CLAUDE_FABLE_WEEKLY_BUCKET, creditsUsable, normalizeResponseHeaderMeta, normalizeResponseHeaderQuotas, type QuotaHeaderMeta, type QuotaRead, type QuotaSnapshot, type QuotaWindow, type ResponseHeaders } from "./quotas.ts";
import type { Provider, UsageCeiling } from "./types.ts";

export const POOL_POLICIES = ["manual", "round-robin", "most-remaining", "weekly-pace"] as const;
export type PoolPolicy = typeof POOL_POLICIES[number];
export const isPoolPolicy = (value: unknown): value is PoolPolicy => POOL_POLICIES.includes(value as PoolPolicy);
export const POLICY_LABELS: Record<PoolPolicy, string> = { manual: "Manual", "round-robin": "Round robin", "most-remaining": "Most remaining", "weekly-pace": "Weekly pace" };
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
/** Version 2 of Weekly pace projects short-window burn and bands pace; version 3 spreads
 * startup reservations only among accounts behind pace. The others are unchanged. */
export const policyVersion = (policy: PoolPolicy) => policy === "weekly-pace" ? 3 : 1;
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
/** A failed quota probe, which a later successful quota observation clears. */
const quotaRefreshFailed = (error: string | null | undefined) => !!error?.startsWith(QUOTA_REFRESH_UNAVAILABLE);
export const CATALOG_FRESH_MS = 60_000;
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
const snapshotOf = ({ cliModels: _cliModels, probeMeta: _probeMeta, ...snapshot }: QuotaRead): QuotaSnapshot => snapshot;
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

function fableQuotaStale(observation: Observation, model: string, now: number): boolean {
  if (observation.quota?.provider !== "claude" || !model.startsWith("claude-fable-")) return false;
  const at = Date.parse(observation.claudeUsageObservedAt ?? "");
  return !Number.isFinite(at) || now - at >= QUOTA_FRESH_MS || now < at;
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
/** `burn` holds recent use per short-window bucket in points per hour (PoolEvidence.burn). */
export function selectionEvidence(provider: Provider, observation: Observation, model: string, reservations: number, now = Date.now(), burn: Readonly<Record<string, number>> = {}): SelectionEvidence {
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
    weeklyUnstarted: weekly.some(unstarted), weeklyPacePercent: paces.length ? Math.min(...paces) : null };
}
/**
 * Codex's permission and credit read expires on its own clock, which passive
 * headers do not move; a header that shows the general allowance used up after
 * a "permitted" read also calls for a new read before admission.
 */
function codexPermissionNeedsRead(o: Observation, now: number): boolean {
  const quota = o.quota;
  if (quota?.provider !== "codex" || quota.ordinaryUsageAllowed === undefined) return false;
  const at = Date.parse(quota.ordinaryUsageObservedAt ?? "");
  if (!Number.isFinite(at) || now - at >= QUOTA_FRESH_MS || now < at) return true;
  return permissionContradicted(quota);
}
/** A "permitted" read followed by a response header that shows the general allowance used up. */
function permissionContradicted(quota: QuotaSnapshot): boolean {
  return quota.ordinaryUsageAllowed === true && quota.source === "inference" &&
    Date.parse(quota.observedAt) > Date.parse(quota.ordinaryUsageObservedAt ?? quota.observedAt) &&
    quota.windows.some(w => windowScope("codex", w.bucket) === "all" && w.remainingPercent !== null && w.remainingPercent <= 0);
}
/** Codex refuses included usage while credits it would spend are on hand. */
function creditsNeeded(provider: Provider, observation: Observation): boolean {
  const quota = observation.quota;
  return provider === "codex" && quota?.ordinaryUsageAllowed === false && creditsUsable(quota.credits);
}
const projectedHeadroom = (e: SelectionEvidence) => e.shortProjectedHeadroomPercent ?? e.shortHeadroomPercent;
const keepsReserve = (e: SelectionEvidence) => (projectedHeadroom(e) ?? 100) >= SHORT_RESERVE_PERCENT;
/** Weekly allowance that would otherwise go unused: an unstarted weekly timer, or behind
 * pace with the short-window reserve kept. Weekly pace spreads startup reservations among
 * these accounts before any account ahead of pace takes a session. */
const behindPace = (e: SelectionEvidence) => e.weeklyUnstarted || (keepsReserve(e) && e.weeklyPacePercent !== null && e.weeklyPacePercent >= 0);
/** Unstarted weekly timer first, then the projected short-window reserve, then weekly pace:
 * accounts within PACE_BAND_POINTS of `leader` (the furthest behind) by projected headroom,
 * the rest furthest behind first. */
function weeklyPaceOrder(a: SelectionEvidence, b: SelectionEvidence, leader: number): number {
  // Pace lies in [-100, 100]; no started weekly window ranks last.
  const pace = (e: SelectionEvidence) => e.weeklyPacePercent ?? -101, inBand = (e: SelectionEvidence) => pace(e) >= leader - PACE_BAND_POINTS;
  return Number(b.weeklyUnstarted) - Number(a.weeklyUnstarted) ||
    Number(keepsReserve(b)) - Number(keepsReserve(a)) ||
    (keepsReserve(a) ? Number(inBand(b)) - Number(inBand(a)) : 0) ||
    (!keepsReserve(a) || inBand(a) ? (projectedHeadroom(b) ?? 100) - (projectedHeadroom(a) ?? 100) : 0) ||
    pace(b) - pace(a);
}
/** Input is already eligible and in cursor order; stable ties preserve that order. */
export function rankCandidates(policy: PoolPolicy, candidates: { accountId: string; evidence: SelectionEvidence }[]) {
  const leader = Math.max(-101, ...candidates.filter(c => keepsReserve(c.evidence)).map(c => c.evidence.weeklyPacePercent ?? -101));
  const behind = (e: SelectionEvidence) => policy === "weekly-pace" ? Number(behindPace(e)) : 0;
  return [...candidates].sort((a, b) => Number(!!a.evidence.creditsRequired) - Number(!!b.evidence.creditsRequired) ||
    behind(b.evidence) - behind(a.evidence) ||
    a.evidence.reservations - b.evidence.reservations ||
    (policy === "most-remaining" ? (b.evidence.headroomPercent ?? -1) - (a.evidence.headroomPercent ?? -1)
      : policy === "weekly-pace" ? weeklyPaceOrder(a.evidence, b.evidence, leader) : 0));
}
/** The persisted, human-readable explanation of an automatic or manual choice. */
export function selectionReason(policy: PoolPolicy, e: SelectionEvidence): string {
  const spread = "; among accounts with fewest startup reservations";
  if (e.creditsRequired) return `Credits allowed: included usage is used up, so this session spends Codex credits (balance ${e.creditBalance ?? "not reported"})${policy === "manual" ? "; explicit manual account" : spread}`;
  if (policy === "most-remaining") return `Most remaining: tightest window has ${e.headroomPercent}% remaining${spread}`;
  if (policy === "round-robin") return "Round robin among eligible accounts";
  if (policy === "manual") return "Explicit manual account";
  const among = behindPace(e) ? "; among accounts behind weekly pace, fewest startup reservations"
    : "; no candidate is behind weekly pace, so among all with fewest startup reservations";
  const short = e.shortHeadroomPercent === null ? "not reported" : `${e.shortHeadroomPercent}%` +
    (e.shortBurnPercentPerHour === null ? "" : `, ${projectedHeadroom(e)}% projected at reset at ${e.shortBurnPercentPerHour} points/hour`);
  if (e.weeklyUnstarted) return `Weekly pace: weekly window not started; this session starts its timer${among}`;
  if (!keepsReserve(e)) return `Weekly pace: every candidate is under the ${SHORT_RESERVE_PERCENT}% short-window reserve; this one has the most (${short})${among}`;
  const pace = e.weeklyPacePercent === null ? "no started weekly window"
    : e.weeklyPacePercent >= 0 ? `${e.weeklyPacePercent} points behind weekly pace` : `${-e.weeklyPacePercent} points ahead of weekly pace`;
  return `Weekly pace: ${pace}; short-window headroom ${short}${among}`;
}
export function eligibility(provider: Provider, enabled: boolean, model: string | undefined, observation: Observation, automatic: boolean, now = Date.now(), credits: CreditPolicy = { allow: false }): EligibilityReason {
  if (!enabled) return "disabled";
  if (observation.blocked) return observation.blocked;
  if (!model) return "model-required";
  if (!observation.catalogAt) return "catalog-unknown";
  if (now - Date.parse(observation.catalogAt) >= CATALOG_FRESH_MS || now < Date.parse(observation.catalogAt)) return "catalog-stale";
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
    const at = Date.parse(quota!.ordinaryUsageObservedAt ?? "");
    if (!Number.isFinite(at) || now - at >= QUOTA_FRESH_MS || now < at) return "quota-stale";
    return "eligible";
  }
  if (permission === true) {
    if (observation.error) return "quota-unknown";
    const at = Date.parse(quota!.ordinaryUsageObservedAt ?? quota!.observedAt);
    if (!Number.isFinite(at) || now - at >= QUOTA_FRESH_MS || now < at) return "quota-stale";
    // A later response showing the allowance used up outranks the permission until a new read.
    if (permissionContradicted(quota!)) return "quota-stale";
  }
  // Known rejection is retained even when freshness expires; only new evidence clears it.
  if (windows.some((w) => w.remainingPercent !== null && w.remainingPercent <= 0 &&
    !(permission === true && windowScope(provider, w.bucket) === "all"))) return "exhausted";
  if (!automatic) return "eligible";
  if (!quota || observation.error || !windows.length || windows.some((w) => w.remainingPercent === null)) return "quota-unknown";
  if (now - Date.parse(quota.observedAt) >= QUOTA_FRESH_MS || now < Date.parse(quota.observedAt) || fableQuotaStale(observation, model, now)) return "quota-stale";
  if (windows.some((w) => windowScope(provider, w.bucket) === "unknown" || (provider === "claude" && ["opus", "sonnet"].includes(windowScope(provider, w.bucket)) && !isClaudeFamilyModel(model))) || (provider === "antigravity" && antigravityModelScope(model, quota.windows) === "unknown")) return "scope-unknown";
  // A window with no recorded use and no reset time has not started yet; its
  // full headroom is observed, not inferred from a passed reset.
  if (permission !== true && windows.some((w) => w.resetsAt ? Date.parse(w.resetsAt) <= now : w.usedPercent !== 0)) return "reset-unverified";
  return "eligible";
}

interface BurnSample { at: number; used: number; resetsAt: number }
/** Bounded, demand-owned observations; no timers, persistence or background work. */
export class PoolEvidence {
  /** Called when an account's quota observation changes. `observed` holds only
   * the windows this read reported; the observation carries merged state. */
  onQuota?: (id: string, observation: Observation, observed: QuotaObserved) => void;
  private readonly generations = new Map<string, number>();
  invalidate(id: string): void { this.generations.set(id, (this.generations.get(id) ?? 0) + 1); this.values.delete(id); this.retryAt.delete(id); this.cliRetryAt.delete(id); this.discoveryRetryAt.delete(id); this.samples.delete(id); }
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
  private readonly jobs = new Map<string, Promise<Observation>>();
  active(): number { return this.jobs.size; }
  private readonly retryAt = new Map<string, number>();
  private readonly catalog: (id: string) => Promise<CatalogModel[]>;
  private readonly quota: (id: string) => Promise<QuotaRead>;
  constructor(catalog: (id: string) => Promise<CatalogModel[]>, quota: (id: string) => Promise<QuotaRead>) { this.catalog = catalog; this.quota = quota; }
  reject(id: string, status: number, retryAfter?: string): void {
    if (![401, 403, 429].includes(status)) return;
    const seconds = retryAfter && /^\d{1,6}$/.test(retryAfter) ? Math.min(Number(retryAfter), 3600) : 60;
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
  setCatalog(id: string, models: CatalogModel[]): void {
    this.values.set(id, { ...this.get(id), models, catalogAt: new Date(Date.now()).toISOString() });
  }
  needsRefresh(provider: Provider, model: string, id: string, now = Date.now(), credits?: CreditPolicy): boolean {
    const o = this.get(id);
    if (o.blocked && Date.parse(o.cooldownUntil ?? "") > now) return false;
    const reason = eligibility(provider, true, model, o, true, now, credits);
    return !!o.blocked || !!o.error || !o.catalogAt || now - Date.parse(o.catalogAt) >= CATALOG_FRESH_MS || now < Date.parse(o.catalogAt) ||
      !o.quota || now - Date.parse(o.quota.observedAt) >= QUOTA_FRESH_MS || now < Date.parse(o.quota.observedAt) ||
      fableQuotaStale(o, model, now) || codexPermissionNeedsRead(o, now) ||
      applicableWindows(provider, o, model).some(w => !!w.resetsAt && Date.parse(w.resetsAt) <= now) ||
      ["quota-unknown", "quota-stale", "reset-unverified"].includes(reason);
  }
  /** Demand-owned queue: at most four account reads globally, no retry loop/polling.
   * Aborting a waiter leaves shared reads to finish within their provider deadlines. */
  async refreshAdmission(ids: string[], provider: Provider, model: string, signal: AbortSignal, allowed: (id: string) => boolean, credits?: CreditPolicy): Promise<void> {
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
        if (!allowed(id) || !this.needsRefresh(provider, model, id, Date.now(), credits)) continue;
        while (!this.jobs.has(id) && this.jobs.size >= 4) {
          await wait(Promise.race([...this.jobs.values()].map(job => job.catch(() => undefined))));
          signal.throwIfAborted();
        }
        if (allowed(id) && this.needsRefresh(provider, model, id, Date.now(), credits)) await wait(this.refresh(id).catch(() => undefined));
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
        const catalogFresh = before.catalogAt && now - Date.parse(before.catalogAt) < CATALOG_FRESH_MS && now >= Date.parse(before.catalogAt);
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
      }).catch(() => { /* A read begun before an invalidation says nothing about the next one. */ if (generation === this.generations.get(id)) this.discoveryRetryAt.set(id, Date.now() + 5_000); })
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
        if (ok) { this.sample(id, snapshot.windows, Date.now()); this.onQuota?.(id, this.get(id), { source: "probe", windows: snapshot.windows, ...(read.probeMeta ? { meta: read.probeMeta } : {}) }); }
        if (!read.cliModels) this.cliRetryAt.set(id, Date.now() + CLI_MODELS_RETRY_MS);
      }).catch(() => { this.cliRetryAt.set(id, Date.now() + CLI_MODELS_RETRY_MS); })
        .finally(() => this.cliReads.delete(id));
      this.cliReads.set(id, job);
    }
    return job;
  }
  refresh(id: string): Promise<Observation> {
    const pending = this.jobs.get(id);
    if (pending) return pending;
    if (this.jobs.size >= 4) return Promise.reject(new Error("quota refresh busy"));
    if ((this.retryAt.get(id) ?? 0) > Date.now()) return Promise.resolve(this.get(id));
    const before = this.get(id), generation = this.generations.get(id);
    const job = (async () => {
      const [catalog, quota] = await Promise.allSettled([this.catalog(id), this.quota(id)]);
      if (generation !== this.generations.get(id)) return this.get(id);
      const previous = this.get(id), attemptedAt = new Date(Date.now()).toISOString();
      const snapshot = quota.status === "fulfilled" && quota.value.status === "ok" ? snapshotOf(quota.value) : null;
      const cliModels = quota.status === "fulfilled" ? quota.value.cliModels : undefined;
      // The reader's error is fixed text plus an already-scrubbed excerpt.
      const reason = quota.status === "fulfilled" ? quota.value.error : undefined;
      const refusal = catalog.status === "rejected" ? catalog.reason as { message?: unknown; details?: { code?: unknown } } | undefined : undefined;
      const loginEnded = refusal?.details?.code === "login_required";
      const error = loginEnded ? "Login expired or was cleared; sign in again"
        // The owner left this provider off, so neither read was sent; say so, not that the account failed.
        : refusal?.details?.code === "provider_disabled" && typeof refusal.message === "string" ? refusal.message
        : catalog.status === "rejected" ? "Account catalog unavailable"
        : !snapshot ? (reason ? `${QUOTA_REFRESH_UNAVAILABLE}: ${reason}` : QUOTA_REFRESH_UNAVAILABLE) : null;
      const claudeUsageObservedAt = snapshot?.provider === "claude" ? snapshot.observedAt : previous.claudeUsageObservedAt;
      const result: Observation = {
        quota: snapshot ? { ...snapshot, source: "probe" } : previous.quota,
        ...(claudeUsageObservedAt ? { claudeUsageObservedAt } : {}),
        models: catalog.status === "fulfilled" ? catalog.value : previous.models,
        catalogAt: catalog.status === "fulfilled" ? attemptedAt : null,
        attemptedAt, error,
        ...(cliModels ? { cliModels, cliModelsAt: attemptedAt } : previous.cliModels ? { cliModels: previous.cliModels, cliModelsAt: previous.cliModelsAt! } : {}),
        ...(previous.blocked && (previous !== before || error || Date.parse(previous.cooldownUntil!) > Date.now()) ? { blocked: previous.blocked, cooldownUntil: previous.cooldownUntil } : {}),
      };
      this.values.set(id, result);
      const probeMeta = quota.status === "fulfilled" ? quota.value.probeMeta : undefined;
      if (snapshot) { this.sample(id, snapshot.windows, Date.now()); this.onQuota?.(id, result, { source: "probe", windows: snapshot.windows, ...(probeMeta ? { meta: probeMeta } : {}) }); }
      const retry = quota.status === "fulfilled" ? quota.value.retryAfterSeconds : undefined;
      this.retryAt.set(id, Date.now() + (error ? Math.max(5, Math.min(retry ?? 5, 3600)) * 1000 : 1000));
      return result;
    })().finally(() => this.jobs.delete(id));
    this.jobs.set(id, job);
    return job;
  }
}

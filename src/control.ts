// Private control protocol v1: integration use credentials and a separate
// local-owner administration credential. The inference listener serves neither.
import type { AccountCatalog, CatalogModel } from "./contract.ts";
import { modelCapabilities, supportsThinking, validThinking, supportsServiceTier, validServiceTier } from "./model-capabilities.ts";
export type { AccountCatalog, CatalogModel, CliModel } from "./contract.ts";
import { LIMIT_RESET_OPERATION_MS, OwnerService, type OwnerLifecycle } from "./owner.ts";
import { AppHub, startAppSocket } from "./app.ts";
import { DashboardTelemetryHub } from "./control-dashboard.ts";
import type { EventLog } from "./events.ts";
import { errorText, log } from "./log.ts";
import { Metrics } from "./metrics.ts";
import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { hashGatewayToken } from "./gateway-auth.ts";
import { clientAddress } from "./public.ts";
import { accountHelper } from "./helpers.ts";
import { ADAPTERS, bindingTransport, parseUpstreamOrigin } from "./providers.ts";
import { readAntigravityCatalog, type AntigravityProbeOptions } from "./antigravity-cli.ts";
import { fetchAccountQuotas, readAccountQuotas, remainingCapacityUnits, useAccountLimitReset, type QuotaReadOptions, type QuotaSnapshot } from "./quotas.ts";
import { CATALOG_FRESH_MS, COMMIT_GRACE_MS, PoolEvidence, burnWithCeiling, eligibility, isLoginRequired, withCeiling, windowScope, QUOTA_FRESH_MS, POOL_POLICIES, POLICY_LIST, isPoolPolicy, isSessionSize, policyVersion, rankCandidates, selectionEvidence, selectionReason, type CreditPolicy, type Observation, type SelectionEvidence, type SelectionOptions, type SessionSize, type Pool, type PoolPolicy } from "./pools.ts";
import { CredentialUnavailable, LOGIN_IN_PROGRESS, ProviderTurnedOff, type CredentialCoordinator } from "./coordinator.ts";
import type { StateStore } from "./state.ts";
import { EXPERIMENTAL_PROVIDERS, isProvider, providerDisabledMessage, type AccountConfig, type GatewayClientRecord, type Provider, type UpstreamCredential, type UsageCeiling } from "./types.ts";

export interface Integration { id: string; name: string; tokenHash: string; accountIds: string[]; poolIds: string[]; grantAll?: boolean; revision: number; revoked: boolean }
interface Binding {
  id: string; integrationId: string; accountId: string; provider: Provider;
  model: string; tokenHash: string; state: "prepared" | "committed" | "cancelled";
  createdAt: number;
  thinking?: string;
  serviceTier?: string;
  /** The session consented to paid provider credits past the plan limit. */
  allowCredits?: true;
  /** The session's size hint, which shaped automatic selection. */
  sessionSize?: SessionSize;
  policyVersion?: number; selectionEvidence?: SelectionEvidence;
  poolId?: string; policy?: PoolPolicy; request?: string; reason?: string; observedAt?: string | undefined;
}
/** A pool-backed gateway client's session and the member chosen for it. */
interface SessionPin { key: string; poolId: string; accountId: string; createdAt: number }
interface ControlState { version: 3; routerId: string; integrations: Integration[]; bindings: Binding[]; pools?: Pool[]; cancellations?: { id: string; integrationId: string }[]; sessions?: SessionPin[] }
/** The reply to an operation that failed unexpectedly while it ran: what it did is unknown. */
export const UNEXPECTED_CONTROL_ERROR = "control operation unavailable";
export class ControlError extends Error {
  status: number;
  /** Extra reply fields, such as a machine-readable code. */
  details: Record<string, unknown> | undefined;
  constructor(status: number, message: string, details?: Record<string, unknown>) { super(message); this.status = status; this.details = details; }
}
const reject = (status: number, message: string): never => { throw new ControlError(status, message); };
/** The refusal for an experimental provider its owner has not turned on. Pins and grants are untouched. */
export function providerDisabled(provider: Provider): ControlError {
  return new ControlError(409, providerDisabledMessage(provider), { code: "provider_disabled", provider });
}
export type ControlSite = { kind: "local" } | { kind: "public"; origin: string };

/** At most `limit` attempts per key within a sliding window; memory stays bounded. */
class AttemptLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  constructor(limit: number, windowMs: number) { this.limit = limit; this.windowMs = windowMs; }
  allow(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter(at => at > now - this.windowMs);
    if (recent.length >= this.limit) { this.hits.set(key, recent); return false; }
    recent.push(now);
    this.hits.delete(key);
    this.hits.set(key, recent);
    while (this.hits.size > 1024) this.hits.delete(this.hits.keys().next().value!);
    return true;
  }
}

// Integrations quote 4xx messages to people, and Yep Anywhere accepts only
// letters and light punctuation, so the text is fixed; the deadline goes in a field.
const CREDENTIAL_MESSAGES: Record<string, string> = {
  login_required: "Account login expired or was cleared; sign in to this account again in AAR",
  not_enrolled: "Account has no saved login; sign in to this account in AAR",
  unavailable: "Account credentials are unreadable or renewal failed; check this account in AAR",
};

/** A credential failure as a specific, retry-free refusal naming what to fix. */
export function credentialRefusal(coordinator: CredentialCoordinator, error: CredentialUnavailable): ControlError {
  if (error instanceof ProviderTurnedOff) return providerDisabled(error.provider);
  const status = coordinator.status();
  const signingIn = error.message === LOGIN_IN_PROGRESS;
  return new ControlError(409, signingIn ? "Account sign-in is in progress; retry when it finishes" : CREDENTIAL_MESSAGES[error.state] ?? CREDENTIAL_MESSAGES.unavailable!, {
    code: signingIn ? "login_in_progress" : error.state, accountId: coordinator.account.id, loginExpiresAt: status.loginExpiresAt ?? null });
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const PREPARE_MS = 5 * 60_000;
/** Pending network pairings: how long a code stays valid, and how many may wait. */
export const PAIRING_TTL_MS = 10 * 60_000;
const MAX_PENDING_PAIRINGS = 16;
const MAX_PENDING_PER_ADDRESS = 4;
// No 0/O or 1/I, so a code read aloud or retyped from another screen survives.
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
interface PendingPairing { id: string; name: string; tokenHash: string; userCode: string; address: string | null; createdAt: number; expiresAt: number }
/** Uppercases and drops separators, so `4f7q k9m2` matches `4F7Q-K9M2`. */
export function normalizePairingCode(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 32) return undefined;
  const code = value.toUpperCase().replace(/[\s-]/g, "");
  return code.length === 8 && [...code].every(c => PAIRING_ALPHABET.includes(c)) ? code : undefined;
}
const SESSION_PIN_MS = 7 * 86_400_000;
const MAX_SESSION_PINS = 10_000;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) reject(400, "expected object");
  return value as Record<string, unknown>;
}
function field(body: Record<string, unknown>, key: string, pattern?: RegExp): string {
  const value = body[key];
  if (typeof value !== "string" || !value.length || value.length > 200 || (pattern && !pattern.test(value))) reject(400, `invalid ${key}`);
  return value as string;
}
function requestedServiceTier(body: Record<string, unknown>): string | undefined {
  const tier = body.serviceTier;
  if (tier === undefined || tier === null || tier === "default") return undefined;
  if (!validServiceTier(tier)) reject(400, "invalid service tier");
  return tier as string;
}
function requestedCredits(body: Record<string, unknown>): boolean {
  if (body.allowCredits !== undefined && typeof body.allowCredits !== "boolean") reject(400, "invalid allowCredits");
  return body.allowCredits === true;
}
function requestedSessionSize(body: Record<string, unknown>): SessionSize | undefined {
  if (body.sessionSize === undefined) return undefined;
  if (!isSessionSize(body.sessionSize)) reject(400, "invalid session size");
  return body.sessionSize as SessionSize;
}
const formatCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
function equalHash(a: string, b: string): boolean {
  return HASH.test(a) && HASH.test(b) && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/** Atomic, durable single-file transactions. Only the socket owner writes. */
function persist(path: string, value: ControlState): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const dir = openSync(join(path, ".."), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export function assertPrivatePath(path: string, socket = false): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || (socket ? !st.isSocket() : !st.isDirectory()) || st.uid !== process.getuid?.() || (st.mode & 0o077)) {
    reject(400, "control endpoint must be private and owned by this user");
  }
}

export class ControlRegistry {
  /** Called after a registry or credential-status change, so live UIs can refresh. */
  onChange?: () => void;
  /** Optional analysis log for binding decisions; never sees token hashes. */
  events?: EventLog;
  /** When an account's login needs an interactive sign-in, as last read; owner wiring supplies it. */
  loginExpiry: (id: string) => string | undefined = () => undefined;
  renewalWarning: (id: string) => { state: "login_required" | "renewal_failed"; expiresAt: string } | undefined = () => undefined;
  private clientCache: Map<string, { name: string; poolId?: string; bindingId?: string }> | undefined;
  private bindingOwnerCache: Map<string, string> | undefined;
  private state: ControlState;
  private readonly path: string;
  private readonly store: StateStore;
  /** Network pairing requests awaiting owner approval; in memory only, so a restart drops them. */
  private readonly pending = new Map<string, PendingPairing>();
  constructor(store: StateStore) {
    this.store = store;
    this.path = join(store.dir, "control.json");
    if (existsSync(this.path)) {
      const st = lstatSync(this.path);
      if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077)) throw new Error("insecure control state");
      this.state = JSON.parse(readFileSync(this.path, "utf8")) as ControlState;
      if (![1, 2, 3].includes(this.state.version) || !UUID.test(this.state.routerId) || !Array.isArray(this.state.integrations) || !Array.isArray(this.state.bindings)) throw new Error("invalid control state");
      if (this.state.version !== 3) {
        // Keep the exact pre-upgrade bytes for recovery; old writers reject v3.
        const backup = `${this.path}.pre-v3`;
        if (!existsSync(backup)) writeFileSync(backup, readFileSync(this.path), { flag: "wx", mode: 0o600 });
        for (const i of this.state.integrations) {
          i.poolIds = (this.state.pools ?? []).filter(p => (p as Pool & { integrationId?: string }).integrationId === i.id && !p.deleted).map(p => p.id);
          i.revision = 1;
        }
        for (const p of this.state.pools ?? []) delete (p as Pool & { integrationId?: string }).integrationId;
        store.upgradeRegistries();
        this.state.version = 3;
        persist(this.path, this.state);
      }
    } else {
      store.upgradeRegistries();
      this.state = { version: 3, routerId: randomUUID(), integrations: [], bindings: [] };
      persist(this.path, this.state);
    }
    this.forgetAccounts(store.removedAccountIds());
  }
  forgetAccounts(ids: string[]): void {
    const removed = new Set(ids);
    const affected = (this.state.pools ?? []).some(p => p.accountIds.some(id => removed.has(id)))
      || this.state.integrations.some(i => i.accountIds.some(id => removed.has(id)));
    if (!affected) return;
    this.change(state => {
      for (const item of [...(state.pools ?? []), ...state.integrations]) {
        if (!item.accountIds.some(id => removed.has(id))) continue;
        item.accountIds = item.accountIds.filter(id => !removed.has(id));
        item.revision++;
      }
    });
  }
  private current(integration: Integration): Integration {
    return this.state.integrations.find(i => i.id === integration.id && !i.revoked) ?? reject(401, "integration revoked");
  }
  /** Live integration record if still active; undefined once revoked or unknown. */
  activeIntegration(id: string): Integration | undefined {
    return this.state.integrations.find(i => i.id === id && !i.revoked);
  }
  /** Enabled-provider accounts visible to this integration. */
  visibleAccountIds(integration: Integration): Set<string> {
    return new Set(this.accounts(integration, true).map(a => a.id));
  }
  /** Enabled-provider pools granted to this integration. */
  grantedPoolIds(integration: Integration): Set<string> {
    return new Set(this.pools(integration).map(p => p.id));
  }
  /** True iff `bindingId` belongs to a binding owned by `integrationId`. */
  bindingOwnedBy(integrationId: string, bindingId: string | null | undefined): boolean {
    if (typeof bindingId !== "string") return false;
    if (!this.bindingOwnerCache) {
      this.bindingOwnerCache = new Map(this.state.bindings.map(b => [b.id, b.integrationId]));
    }
    return this.bindingOwnerCache.get(bindingId) === integrationId;
  }
  /** All binding IDs owned by `integrationId`. */
  integrationBindingIds(integrationId: string): string[] {
    return this.state.bindings.filter(b => b.integrationId === integrationId).map(b => b.id);
  }
  private directAccountAccess(integration: Integration, accountId: string): boolean {
    const i = this.current(integration);
    if (i.accountIds.includes(accountId)) return true;
    return i.grantAll === true && this.store.loadAccounts().some(a => a.id === accountId && !a.retired);
  }
  private visibleIds(integration: Integration): Set<string> {
    const i = this.current(integration);
    if (i.grantAll === true) {
      return new Set([
        ...this.store.loadAccounts().filter(a => !a.retired).map(a => a.id),
        ...i.accountIds,
        ...this.grantedPools(i).flatMap(p => p.accountIds),
      ]);
    }
    return new Set([...i.accountIds, ...this.grantedPools(i).flatMap(p => p.accountIds)]);
  }
  /** Experimental providers the owner has left off; integrations are offered nothing of theirs. */
  disabledProviders(): Provider[] { return EXPERIMENTAL_PROVIDERS.filter(p => !this.store.providerEnabled(p)); }
  /** Every pool the owner sees; for an integration, the granted ones whose provider is on. */
  pools(integration?: Integration): Pool[] { return integration ? this.grantedPools(integration).filter(p => this.store.providerEnabled(p.provider)) : (this.state.pools ?? []).filter(p => !p.deleted); }
  private grantedPools(integration: Integration): Pool[] { const i = this.current(integration); return (this.state.pools ?? []).filter(p => !p.deleted && (i.grantAll === true || i.poolIds.includes(p.id))); }
  ownerIntegrations() { return this.state.integrations.map(({ id, name, accountIds, poolIds, grantAll, revision, revoked }) => ({ id, name, accountIds, poolIds, grantAll: grantAll === true, revision, revoked })); }
  private validGrants(poolIds: unknown, accountIds: unknown): { poolIds: string[]; accountIds: string[] } {
    if (!Array.isArray(poolIds) || poolIds.length > 256 || new Set(poolIds).size !== poolIds.length || poolIds.some(id => !this.pools().some(p => p.id === id))) reject(400, "invalid pool grants");
    if (!Array.isArray(accountIds) || accountIds.length > 256 || new Set(accountIds).size !== accountIds.length || accountIds.some(id => !this.store.loadAccounts().some(a => a.id === id))) reject(400, "invalid account grants");
    return { poolIds: poolIds as string[], accountIds: accountIds as string[] };
  }
  grant(body: Record<string, unknown>): object {
    const id = field(body, "id", UUID), i = this.state.integrations.find(i => i.id === id) ?? reject(404, "integration not found");
    if (i.revoked) reject(409, "integration revoked");
    if (body.revision !== i.revision) reject(409, "grants changed; reload before editing");
    if (body.grantAll !== undefined && typeof body.grantAll !== "boolean") reject(400, "invalid grantAll");
    const grantAll = body.grantAll === undefined ? i.grantAll === true : body.grantAll;
    const rawPools = body.poolIds === undefined && body.grantAll !== undefined ? i.poolIds : body.poolIds;
    const { poolIds, accountIds } = this.validGrants(rawPools, body.accountIds ?? i.accountIds);
    this.change(state => {
      const next = state.integrations.find(i => i.id === id)!;
      next.poolIds = poolIds;
      next.accountIds = accountIds;
      if (grantAll) next.grantAll = true; else delete next.grantAll;
      next.revision++;
    });
    return { updated: true };
  }
  pool(integration: Integration, id: string): Pool {
    const pool = this.grantedPools(integration).find(p => p.id === id) ?? reject(404, "pool not found");
    if (!this.store.providerEnabled(pool.provider)) throw providerDisabled(pool.provider);
    return pool;
  }
  savePool(body: Record<string, unknown>): object {
    const id = field(body, "id", UUID), name = field(body, "name");
    if (name.length > 80 || !name.trim()) reject(400, "invalid pool name");
    const existing = (this.state.pools ?? []).find(p => p.id === id);
    if (existing?.deleted) reject(409, "pool identity unavailable");
    if (body.revision !== (existing?.revision ?? 0)) reject(409, "pool changed; reload before editing");
    if (!isProvider(body.provider)) reject(400, "invalid pool provider");
    if (existing && body.provider !== existing.provider) reject(409, "pool provider cannot change");
    if (!isPoolPolicy(body.policy)) reject(400, "invalid pool policy");
    const accountIds = body.accountIds;
    if (!Array.isArray(accountIds) || !accountIds.length || accountIds.length > 16 || new Set(accountIds).size !== accountIds.length) reject(400, "choose 1 to 16 distinct pool accounts");
    for (const id of accountIds as unknown[]) {
      if (typeof id !== "string") reject(400, "invalid account");
      const account = this.store.loadAccounts().find(a => a.id === id);
      if (!account || account.retired || account.provider !== body.provider) reject(400, "pool account provider mismatch");
    }
    if (!existing && (this.state.pools?.length ?? 0) >= 256) reject(409, "pool limit reached");
    const pool: Pool = { id, name: name.trim(), provider: body.provider as Provider,
      accountIds: accountIds as string[], policy: body.policy as PoolPolicy, revision: (existing?.revision ?? 0) + 1,
      ...(existing?.cursor ? { cursor: existing.cursor } : {}) };
    this.change(state => { state.pools ??= []; const index = state.pools.findIndex(p => p.id === id); if (index < 0) state.pools.push(pool); else state.pools[index] = pool; });
    return this.poolMetadata(pool);
  }
  removePool(body: Record<string, unknown>): object {
    const pool = this.pools().find(p => p.id === field(body, "id", UUID)) ?? reject(404, "pool not found");
    if (body.revision !== pool.revision) reject(409, "pool changed; reload before deleting");
    this.change(state => { const p = state.pools!.find(p => p.id === pool.id)!; p.deleted = true; p.revision++; });
    return { deleted: true };
  }
  private poolAllows(b: Binding): boolean {
    const i = this.state.integrations.find(i => i.id === b.integrationId && !i.revoked);
    if (!i) return false;
    if (!b.poolId) return i.accountIds.includes(b.accountId) || (i.grantAll === true && this.store.loadAccounts().some(a => a.id === b.accountId && !a.retired));
    const p = this.state.pools?.find(p => p.id === b.poolId && (i.grantAll === true || i.poolIds.includes(p.id)) && !p.deleted);
    return !!p?.accountIds.includes(b.accountId);
  }
  poolMetadata(p: Pool, integration?: Integration): object {
    return { id: p.id, name: p.name, provider: p.provider, accountIds: p.accountIds, policy: p.policy, revision: p.revision,
      bindings: p.accountIds.map(accountId => ({ accountId, count: this.state.bindings.filter(b => (!integration || b.integrationId === integration.id) && b.poolId === p.id && b.accountId === accountId && b.state === "committed").length })) };
  }
  /** `about` narrows the reply's `disabledProviders` to the one provider a selection asked for. */
  overview(integration: Integration | undefined, evidence: PoolEvidence, body: Record<string, unknown> = {}, about?: Provider): object {
    const now = Date.now(), model = body.model === undefined ? undefined : field(body, "model");
    const disabled = this.disabledProviders().filter(p => !about || p === about);
    const showResets = this.store.loadSettings().limitResets === true;
    const accounts = this.accounts(integration, true).map(a => { const { claudeUsageObservedAt: _claudeUsageObservedAt, ...o } = evidence.get(a.id); return { ...a, ...o,
      // Resets read before the owner turned the setting off are not shown.
      ...(o.quota?.limitResets && !showResets ? { quota: withoutResets(o.quota) } : {}),
      freshness: !o.quota ? "unknown" : o.error || now - Date.parse(o.quota.observedAt) >= QUOTA_FRESH_MS ? "stale" : "fresh",
      windows: o.quota?.windows.map(w => ({ ...w, scope: windowScope(a.provider, w.bucket), remainingCapacityUnits: remainingCapacityUnits(o.quota!, w) })) ?? []
    };
    });
    const pool = body.poolId === undefined ? undefined : (integration ? this.pool(integration, field(body, "poolId", UUID)) : this.pools().find(p => p.id === field(body, "poolId", UUID)) ?? reject(404, "pool not found"));
    const policy = body.policy ?? pool?.policy;
    if (policy !== undefined && !isPoolPolicy(policy)) reject(400, "invalid pool policy");
    const configs = this.store.loadAccounts();
    const allowCredits = requestedCredits(body), sessionSize = requestedSessionSize(body);
    const decisions = pool?.accountIds.map(accountId => { const a = accounts.find(a => a.id === accountId), { observation, burn, ceiling } = this.capped(accountId, evidence, configs); return { accountId,
      reason: eligibility(pool.provider, !!a?.enabled, model, observation, policy !== "manual", now, this.creditPolicy(accountId, allowCredits, configs)),
      ...(model ? { evidence: selectionEvidence(pool.provider, observation, model, this.reservations(pool.id, accountId, now), now, burn, this.selectionOptions(accountId, observation, ceiling, now, sessionSize)) } : {}) }; });
    return { supportedPolicies: POOL_POLICIES, policies: POLICY_LIST, admissionRefresh: true, canManagePools: !integration, observedAt: new Date(now).toISOString(), quotaFreshSeconds: QUOTA_FRESH_MS / 1000,
      pools: this.pools(integration).map(p => this.poolMetadata(p, integration)), accounts,
      ...(integration && disabled.length ? { disabledProviders: disabled } : {}),
      ...(pool ? { selection: { poolId: pool.id, policy, model: model ?? null, decisions } } : {}) };
  }
  /** A session's credit consent, subject to the account owner's veto. */
  private creditPolicy(accountId: string, allow: boolean, accounts = this.store.loadAccounts()): CreditPolicy {
    return { allow, ownerBlocked: accounts.find(a => a.id === accountId)?.blockCredits === true };
  }
  /** An account's evidence under its owner's usage ceiling, as selection sees it. */
  private capped(accountId: string, evidence: PoolEvidence, accounts = this.store.loadAccounts()) {
    const ceiling = accounts.find(a => a.id === accountId)?.usageCeiling;
    return { observation: withCeiling(evidence.get(accountId), ceiling), burn: burnWithCeiling(evidence.burn(accountId), ceiling), ceiling };
  }
  /** Per-account selection inputs beyond the observation: recent starts, the size hint and the short ceiling. */
  private selectionOptions(accountId: string, observation: Observation, ceiling: UsageCeiling | undefined, now: number, sessionSize: SessionSize | undefined): SelectionOptions {
    return { recentStarts: this.recentStarts(accountId, observation.quota?.observedAt ?? null, now),
      ...(sessionSize ? { sessionSize } : {}), ...(ceiling?.shortPercent ? { shortCeilingPercent: ceiling.shortPercent } : {}) };
  }
  /** Startup reservations: prepared bindings and gateway sessions pinned within
   * the prepare window, so sessions that start together spread across members. */
  private reservations(poolId: string, accountId: string, now: number): number {
    return this.state.bindings.filter(b => b.poolId === poolId && b.accountId === accountId && b.state === "prepared" && b.createdAt + PREPARE_MS > now).length
      + (this.state.sessions ?? []).filter(s => s.poolId === poolId && s.accountId === accountId && s.createdAt + PREPARE_MS > now).length;
  }
  /** Sessions started on an account, in any pool or none, that its quota evidence cannot
   * reflect yet: non-cancelled bindings and gateway pins created after the last quota
   * observation and within the prepare window. A cold window counts as cold only while zero. */
  private recentStarts(accountId: string, quotaObservedAt: string | null, now: number): number {
    const observed = Date.parse(quotaObservedAt ?? "");
    const cutoff = now - PREPARE_MS;
    const recent = (createdAt: number) => createdAt > cutoff && (!Number.isFinite(observed) || createdAt >= observed);
    return this.state.bindings.filter(b => b.accountId === accountId && b.state !== "cancelled" && recent(b.createdAt)).length
      + (this.state.sessions ?? []).filter(s => s.accountId === accountId && recent(s.createdAt)).length;
  }
  private rank(pool: Pool, policy: PoolPolicy, model: string, thinking: string | undefined, evidence: PoolEvidence, now: number, serviceTier?: string, allowCredits = false, sessionSize?: SessionSize) {
    const accounts = this.store.loadAccounts();
    // Every member's decision is kept for the event log, not only the winner's.
    const decisions = pool.accountIds.map(accountId => {
      const a = accounts.find(a => a.id === accountId), { observation: o, burn, ceiling } = this.capped(accountId, evidence, accounts);
      const reason = eligibility(pool.provider, !!a && a.enabled !== false, model, o, policy !== "manual", now, this.creditPolicy(accountId, allowCredits, accounts));
      // A credit-only account is offered for consent only when it could then serve the request.
      const unsupported = !supportsThinking(o.models.find(m => m.id === model), thinking) ? "thinking-unsupported" : !supportsServiceTier(o.models.find(m => m.id === model), serviceTier) ? "service-tier-unsupported" : undefined;
      const q = o.quota;
      return { accountId, eligibility: reason === "eligible" || reason === "credits-required" ? unsupported ?? reason : reason,
        evidence: selectionEvidence(pool.provider, o, model, this.reservations(pool.id, accountId, now), now, burn, this.selectionOptions(accountId, o, ceiling, now, sessionSize)),
        meta: {
          ...(q?.planType ? { planType: q.planType } : {}),
          ...(q?.rateLimitTier ? { rateLimitTier: q.rateLimitTier } : {}),
          ...(q?.planCapacityUnits !== undefined ? { planCapacityUnits: q.planCapacityUnits } : {}),
          ...(a?.usageCeiling ? { usageCeiling: a.usageCeiling } : {}),
        } };
    });
    const eligible = decisions.filter(d => d.eligibility === "eligible").map(d => d.accountId);
    const cursor = pool.cursor ? pool.accountIds.indexOf(pool.cursor) : -1;
    const ordered = [...pool.accountIds.slice(cursor + 1), ...pool.accountIds.slice(0, cursor + 1)].filter(id => eligible.includes(id));
    const ranked = rankCandidates(policy, ordered.map(accountId => ({ accountId, evidence: decisions.find(d => d.accountId === accountId)!.evidence }))).map(c => c.accountId);
    const candidates = decisions.map(d => ({ accountId: d.accountId, eligibility: d.eligibility, rank: ranked.indexOf(d.accountId) < 0 ? null : ranked.indexOf(d.accountId), ...d.evidence, ...d.meta }));
    return { decisions, eligible, ranked, candidates };
  }
  private poolRequest(integration: Integration, body: Record<string, unknown>) {
    const id = field(body, "id", UUID), poolId = field(body, "poolId", UUID), model = field(body, "model"), tokenHash = field(body, "tokenHash", HASH);
    const pool = this.pool(integration, poolId);
    if (body.provider !== pool.provider) reject(400, "provider mismatch");
    const requestedPolicy = body.policy;
    if (requestedPolicy !== undefined && !isPoolPolicy(requestedPolicy)) reject(400, "invalid pool policy");
    const manual = body.accountId === undefined ? undefined : field(body, "accountId");
    if (body.thinking !== undefined && !validThinking(body.thinking)) reject(400, "invalid thinking");
    const serviceTier = requestedServiceTier(body);
    const allowCredits = requestedCredits(body), sessionSize = requestedSessionSize(body);
    const request = JSON.stringify([poolId, model, body.provider, requestedPolicy ?? null, manual ?? null, tokenHash, ...(body.thinking === undefined ? [] : [body.thinking]), ...(serviceTier ? [{ serviceTier }] : []), ...(allowCredits ? [{ allowCredits }] : []), ...(sessionSize ? [{ sessionSize }] : [])]);
    if (this.state.cancellations?.some(c => c.id === id && c.integrationId === integration.id)) reject(409, "allocation cancelled");
    const existing = this.state.bindings.find(b => b.id === id);
    if (existing && (existing.integrationId !== integration.id || existing.request !== request)) reject(409, "allocation conflicts with existing pin");
    if (existing && !this.poolAllows(existing)) reject(409, "pinned account removed from pool");
    const policy = existing?.policy ?? (requestedPolicy ?? pool.policy) as PoolPolicy;
    if (!isPoolPolicy(policy)) reject(409, "unsupported pool policy; update router");
    if (policy === "manual" && !manual) reject(400, "manual pool selection requires an account");
    if (policy !== "manual" && manual) reject(400, "automatic selection cannot specify an account");
    if (manual && !pool.accountIds.includes(manual)) reject(403, "account not in pool");
    return { id, poolId, model, tokenHash, pool, request, existing, policy, manual, serviceTier, allowCredits, sessionSize };
  }
  async preparePoolWithRefresh(integration: Integration, body: Record<string, unknown>, evidence: PoolEvidence, signal: AbortSignal, timeoutMs = 12_000): Promise<object> {
    const initial = this.poolRequest(integration, body);
    if (initial.existing) return this.preparePool(integration, body, evidence);
    const controller = new AbortController();
    const abort = () => controller.abort(new ControlError(409, "pool admission cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => controller.abort(new ControlError(409, "pool refresh deadline; retry admission")), timeoutMs);
    const check = () => {
      controller.signal.throwIfAborted();
      const current = this.poolRequest(this.current(integration), body);
      if (current.pool.revision !== initial.pool.revision) reject(409, "pool changed during admission; retry");
      return current;
    };
    try {
      const allowed = (id: string) => {
        const current = check();
        return current.pool.accountIds.includes(id) && this.store.loadAccounts().some(a => a.id === id && a.enabled !== false && !a.retired);
      };
      // Codex's explicit usage permission expires even for Manual. Refresh
      // only the picked member; keep Manual's eligibility rules and account pin.
      // A recorded rejection clears only on a fresh read, so a blocked pin takes
      // the refresh path; it reads nothing while the cooldown is still running.
      if (initial.manual && initial.pool.provider !== "codex" && !evidence.get(initial.manual).blocked) await evidence.discover([initial.manual], controller.signal, allowed);
      else await evidence.refreshAdmission(initial.manual ? [initial.manual] : initial.pool.accountIds, initial.pool.provider, initial.model, controller.signal, allowed, { allow: initial.allowCredits }, initial.sessionSize);
      check();
      return this.preparePool(this.current(integration), body, evidence);
    } finally { controller.abort(new ControlError(409, "pool admission ended")); clearTimeout(timer); signal.removeEventListener("abort", abort); }
  }
  preparePool(integration: Integration, body: Record<string, unknown>, evidence: PoolEvidence): object {
    const { id, poolId, model, tokenHash, pool, request, existing, policy, manual, serviceTier, allowCredits, sessionSize } = this.poolRequest(integration, body);
    if (existing) return this.prepare(integration, { id, accountId: existing.accountId, provider: pool.provider, model, tokenHash, thinking: existing.thinking, serviceTier: existing.serviceTier });
    const now = Date.now();
    const { decisions, eligible, ranked, candidates } = this.rank(pool, policy, model, body.thinking as string | undefined, evidence, now, serviceTier, allowCredits, sessionSize);
    // Accounts the session could use by consenting to credits, so the caller can ask and retry.
    const creditOnly = candidates.filter(c => c.eligibility === "credits-required" && (!manual || c.accountId === manual));
    const refuse = (message: string): never => {
      this.events?.write("binding", { action: "refuse", bindingId: id, integrationId: integration.id, provider: pool.provider, model, poolId, policy, requestedAccountId: manual ?? null, ...(sessionSize ? { sessionSize } : {}), error: message, candidates });
      if (creditOnly.length) throw new ControlError(409, message, { code: "credits_required", creditAccounts: creditOnly.map(c => ({ accountId: c.accountId, creditBalance: c.creditBalance ?? null })) });
      return reject(409, message);
    };
    let chosen = manual;
    if (chosen && !eligible.includes(chosen)) refuse(`manual account is not eligible: ${decisions.find(d => d.accountId === chosen)?.eligibility.replaceAll("-", " ") ?? "account unavailable"}; check Pools and usage`);
    if (!chosen) chosen = ranked[0];
    if (!chosen) {
      const reasons = [...new Set(decisions.map(d => d.eligibility.replaceAll("-", " ")))];
      refuse(`no eligible pool account: ${reasons.slice(0, 3).join(", ")}; check Pools and usage`);
    }
    if (this.state.bindings.length >= 100_000) reject(409, "binding limit reached");
    const selectedEvidence = decisions.find(d => d.accountId === chosen)!.evidence;
    const binding: Binding = { id, integrationId: integration.id, accountId: chosen!, provider: pool.provider, model, tokenHash,
      state: "prepared", createdAt: now, poolId, policy, request, ...(serviceTier ? { serviceTier } : {}), ...(allowCredits ? { allowCredits: true as const } : {}), ...(sessionSize ? { sessionSize } : {}), ...(body.thinking === undefined ? {} : { thinking: body.thinking as string }),
      policyVersion: policyVersion(policy), selectionEvidence: selectedEvidence,
      reason: selectionReason(policy, selectedEvidence),
      observedAt: evidence.get(chosen!).quota?.observedAt };
    this.change(state => state.bindings.push(binding));
    this.record("prepare", binding, { candidates });
    return this.metadata(binding);
  }
  /** Binding lifecycle for the event log: ids and evidence, never the token hash or request key. */
  private record(action: "prepare" | "commit" | "cancel", b: Binding, extra: Record<string, unknown> = {}): void {
    this.events?.write("binding", { action, bindingId: b.id, integrationId: b.integrationId, accountId: b.accountId, provider: b.provider, model: b.model, state: b.state,
      poolId: b.poolId ?? null, policy: b.policy ?? "manual", createdAt: new Date(b.createdAt).toISOString(),
      ...(b.thinking === undefined ? {} : { thinking: b.thinking }), ...(b.serviceTier ? { serviceTier: b.serviceTier } : {}), ...(b.allowCredits ? { allowCredits: true } : {}), ...(b.sessionSize ? { sessionSize: b.sessionSize } : {}), ...(b.policyVersion === undefined ? {} : { policyVersion: b.policyVersion }),
      ...(b.reason === undefined ? {} : { reason: b.reason }), ...(b.selectionEvidence ? { selectionEvidence: b.selectionEvidence } : {}), ...(b.observedAt ? { observedAt: b.observedAt } : {}), ...extra });
  }
  private sessionJobs = new Map<string, {
    controller: AbortController;
    selection: Promise<string>;
    waiters: number;
  }>();
  /**
   * The account for one request of a pool-backed gateway client. A named
   * session keeps the member first chosen for it while that member stays in
   * the pool and enabled, even when its quota runs low: conversation affinity
   * wins over balance. A new session gets the pool policy's pick after the
   * same admission refresh as pools/prepare. Requests that name no session
   * are chosen individually and never pinned; ones without a model (model
   * listings) take the first enabled member unless `requireModel` is set
   * (e.g. WebSocket upgrades that must not bypass model-aware admission).
   */
  async sessionAccount(client: GatewayClientRecord, provider: Provider, poolId: string, sessionId: string | undefined, model: () => string | undefined, evidence: PoolEvidence, timeoutMs = 12_000, requireModel = false, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const key = sessionId === undefined ? undefined : `${client.id}:${provider}:${sessionId}`;
    const pin = key === undefined ? undefined : this.state.sessions?.find(s => s.key === key);
    if (pin && pin.poolId === poolId && this.member(poolId, provider, pin.accountId)) return pin.accountId;
    const requested = model();
    if (requested === undefined) {
      if (requireModel) {
        this.gatewayPool(poolId, provider); // still fail 403 if pool itself is gone
        return reject(501, "websocket pool admission requires a model hint or existing session pin");
      }
      const pool = this.gatewayPool(poolId, provider);
      return pool.accountIds.find(id => this.member(poolId, provider, id)) ?? reject(503, "no enabled pool account");
    }
    if (key === undefined) return this.selectSession(client, provider, poolId, undefined, requested, evidence, timeoutMs, signal);
    let job = this.sessionJobs.get(key);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const selection = this.selectSession(client, provider, poolId, sessionId, requested, evidence, timeoutMs, controller.signal)
        .finally(() => {
          if (this.sessionJobs.get(key)?.selection === selection) this.sessionJobs.delete(key);
        });
      job = { controller, selection, waiters: 0 };
      this.sessionJobs.set(key, job);
    }
    const admission = job;
    admission.waiters++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      // Keep a shared selection alive while another request still needs the pin.
      if (--admission.waiters === 0 && this.sessionJobs.get(key) === admission)
        admission.controller.abort(new ControlError(503, "pool admission cancelled"));
    };
    let cancel: (() => void) | undefined;
    try {
      if (!signal) return await admission.selection;
      return await new Promise<string>((resolve, reject) => {
        admission.selection.then(resolve, reject);
        cancel = () => {
          release();
          reject(signal.reason);
        };
        if (signal.aborted) cancel();
        else signal.addEventListener("abort", cancel, { once: true });
      });
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
      release();
    }
  }
  /** Synchronous lookup of an existing valid session pin without triggering admission. */
  pinnedSessionAccount(client: GatewayClientRecord, provider: Provider, poolId: string, sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) return undefined;
    const key = `${client.id}:${provider}:${sessionId}`;
    const pin = this.state.sessions?.find(s => s.key === key);
    if (pin && pin.poolId === poolId && this.poolHasMember(poolId, provider, pin.accountId)) return pin.accountId;
    return undefined;
  }
  /** True while `accountId` remains an enabled, non-retired member of `poolId` for `provider`. */
  poolHasMember(poolId: string, provider: Provider, accountId: string): boolean {
    const pool = this.pools().find(p => p.id === poolId && p.provider === provider);
    if (!pool || !pool.accountIds.includes(accountId)) return false;
    return this.store.loadAccounts().some(a => a.id === accountId && a.enabled !== false && !a.retired);
  }
  private gatewayPool(poolId: string, provider: Provider): Pool {
    return this.pools().find(p => p.id === poolId && p.provider === provider) ?? reject(403, "gateway pool unavailable");
  }
  /** Claude Code names older models by alias (`claude-haiku-4-5`) while the
   * catalog lists their dated snapshot (`claude-haiku-4-5-20251001`). */
  private catalogModel(pool: Pool, model: string, evidence: PoolEvidence): string {
    const ids = new Set(pool.accountIds.flatMap(id => evidence.get(id).models.map(m => m.id)));
    if (ids.has(model)) return model;
    return [...ids].find(id => id.startsWith(`${model}-`) && /^\d{8}$/.test(id.slice(model.length + 1))) ?? model;
  }
  private member(poolId: string, provider: Provider, accountId: string): boolean {
    return this.gatewayPool(poolId, provider).accountIds.includes(accountId) && this.store.loadAccounts().some(a => a.id === accountId && a.enabled !== false && !a.retired);
  }
  private async selectSession(client: GatewayClientRecord, provider: Provider, poolId: string, sessionId: string | undefined, model: string, evidence: PoolEvidence, timeoutMs: number, cancellation?: AbortSignal): Promise<string> {
    const controller = new AbortController();
    const signal = cancellation ? AbortSignal.any([cancellation, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new ControlError(503, "pool refresh deadline; retry")), timeoutMs);
    try {
      await evidence.refreshAdmission(this.gatewayPool(poolId, provider).accountIds, provider, model, signal, id => this.member(poolId, provider, id));
      signal.throwIfAborted();
    } finally { controller.abort(new ControlError(503, "pool admission ended")); clearTimeout(timer); }
    const pool = this.gatewayPool(poolId, provider), now = Date.now();
    const catalogModel = this.catalogModel(pool, model, evidence);
    const { ranked, decisions, candidates } = this.rank(pool, pool.policy, catalogModel, undefined, evidence, now);
    const chosen = ranked[0];
    const base = { action: "session", clientId: client.id, client: client.name, sessionId: sessionId ?? null, provider, model, ...(catalogModel !== model ? { catalogModel } : {}), poolId, policy: pool.policy };
    if (!chosen) {
      this.events?.write("binding", { ...base, error: "no eligible pool account", candidates });
      return reject(503, "no eligible pool account");
    }
    const chosenEvidence = decisions.find(d => d.accountId === chosen)!.evidence;
    if (sessionId !== undefined) {
      const key = `${client.id}:${provider}:${sessionId}`;
      this.change(state => {
        state.sessions = [...(state.sessions ?? []).filter(s => s.key !== key && s.createdAt + SESSION_PIN_MS > now), { key, poolId, accountId: chosen, createdAt: now }].slice(-MAX_SESSION_PINS);
        if (pool.policy !== "manual") state.pools!.find(p => p.id === poolId)!.cursor = chosen;
      });
    }
    this.events?.write("binding", { ...base, accountId: chosen, policyVersion: policyVersion(pool.policy), reason: selectionReason(pool.policy, chosenEvidence), selectionEvidence: chosenEvidence, candidates });
    return chosen;
  }
  get routerId(): string { return this.state.routerId; }
  private change(edit: (state: ControlState) => void): void {
    const next = structuredClone(this.state);
    edit(next);
    persist(this.path, next);
    this.state = next;
    this.clientCache = undefined;
    this.bindingOwnerCache = undefined;
    this.onChange?.();
  }
  /** Display name and pool for traffic accounting; bindings show their integration. */
  describeClient(client: GatewayClientRecord): { name: string; poolId?: string; bindingId?: string } {
    if (!this.clientCache) {
      const names = new Map(this.state.integrations.map(i => [i.id, i.name]));
      this.clientCache = new Map(this.state.bindings.map(b => [b.id, { name: names.get(b.integrationId) ?? "integration", bindingId: b.id, ...(b.poolId ? { poolId: b.poolId } : {}) }]));
    }
    return this.clientCache.get(client.id) ?? { name: client.name };
  }
  pair(body: Record<string, unknown>): object {
    const id = field(body, "id", UUID), name = field(body, "name"), tokenHash = field(body, "tokenHash", HASH);
    const existing = this.state.integrations.find((i) => i.id === id);
    if (existing) {
      if (existing.revoked || !equalHash(existing.tokenHash, tokenHash)) reject(409, "pairing identity already used");
      return { id, routerId: this.routerId };
    }
    if (this.state.integrations.length >= 256) reject(409, "integration limit reached");
    const accountIds: string[] = [];
    this.change((state) => state.integrations.push({ id, name, tokenHash, accountIds, poolIds: [], revision: 1, revoked: false }));
    return { id, routerId: this.routerId };
  }
  authenticate(authorization: string | undefined): Integration {
    const token = authorization?.match(/^Bearer (aar_ctl_[A-Za-z0-9_-]{43})$/)?.[1];
    if (!token) return reject(401, "control credential required");
    const hash = hashGatewayToken(token);
    const found = this.state.integrations.find((i) => !i.revoked && equalHash(i.tokenHash, hash));
    if (found) return found;
    const waiting = this.pendingByHash(hash);
    if (waiting) throw new ControlError(403, "Pairing is waiting for approval in the AAR dashboard", { code: "pairing_pending", userCode: formatCode(waiting.userCode), expiresAt: new Date(waiting.expiresAt).toISOString() });
    return reject(401, "control credential revoked or unknown");
  }
  private prunePending(now = Date.now()): void {
    let removed = false;
    for (const [id, p] of this.pending) if (p.expiresAt <= now) { this.pending.delete(id); removed = true; }
    if (removed) this.onChange?.();
  }
  private pendingByHash(hash: string): PendingPairing | undefined {
    this.prunePending();
    return [...this.pending.values()].find(p => equalHash(p.tokenHash, hash));
  }
  /**
   * A network pairing request. Reaching the public listener is not owner
   * authority, so this records a pending request with a short code that the
   * owner types into the dashboard; it never grants anything by itself.
   */
  requestPairing(body: Record<string, unknown>, address: string | null, verificationUri: string): object {
    const id = field(body, "id", UUID), name = field(body, "name"), tokenHash = field(body, "tokenHash", HASH);
    if (name.length > 80 || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) reject(400, "invalid name");
    const existing = this.state.integrations.find(i => i.id === id);
    if (existing) {
      if (existing.revoked || !equalHash(existing.tokenHash, tokenHash)) reject(409, "pairing identity already used");
      return { id, routerId: this.routerId, state: "active" };
    }
    this.prunePending();
    let request = this.pending.get(id);
    if (request && !equalHash(request.tokenHash, tokenHash)) reject(409, "pairing identity already used");
    if (!request) {
      if (this.pending.size >= MAX_PENDING_PAIRINGS) reject(429, "too many pending pairing requests; try again later");
      if (address && [...this.pending.values()].filter(p => p.address === address).length >= MAX_PENDING_PER_ADDRESS) reject(429, "too many pending pairing requests; try again later");
      const codes = new Set([...this.pending.values()].map(p => p.userCode));
      let userCode: string;
      do userCode = Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]).join(""); while (codes.has(userCode));
      const now = Date.now();
      request = { id, name: name.trim(), tokenHash, userCode, address, createdAt: now, expiresAt: now + PAIRING_TTL_MS };
      this.pending.set(id, request);
      this.events?.write("pairing", { action: "requested", integrationId: id, address });
      this.onChange?.();
    }
    return { id, routerId: this.routerId, state: "pending", userCode: formatCode(request.userCode), verificationUri, expiresAt: new Date(request.expiresAt).toISOString(), interval: 5 };
  }
  /** Pending requests for the owner. Codes are deliberately absent: the owner types the one shown on the device. */
  pendingPairings(): object[] {
    this.prunePending();
    return [...this.pending.values()].map(({ id, name, address, createdAt, expiresAt }) => ({ id, name, address, createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(expiresAt).toISOString() }));
  }
  /** Owner approval by code: pairs the requester and applies the chosen grants in one durable change. */
  approvePairing(body: Record<string, unknown>): object {
    const code = normalizePairingCode(body.userCode) ?? reject(400, "Enter the 8-character code shown on the device");
    this.prunePending();
    const request = [...this.pending.values()].find(p => p.userCode === code) ?? reject(404, "No pending pairing has that code; check the code shown on the device, or pair again if it expired");
    if (body.grantAll !== undefined && typeof body.grantAll !== "boolean") reject(400, "invalid grantAll");
    const grantAll = body.grantAll === true;
    const { poolIds, accountIds } = this.validGrants(body.poolIds ?? [], body.accountIds ?? []);
    if (this.state.integrations.some(i => i.id === request.id)) reject(409, "pairing identity already used");
    if (this.state.integrations.length >= 256) reject(409, "integration limit reached");
    this.change(state => state.integrations.push({ id: request.id, name: request.name, tokenHash: request.tokenHash, accountIds, poolIds, ...(grantAll ? { grantAll: true } : {}), revision: 1, revoked: false }));
    this.pending.delete(request.id);
    this.events?.write("pairing", { action: "approved", integrationId: request.id, address: request.address, ...(grantAll ? { grantAll: true } : {}) });
    return { id: request.id, name: request.name };
  }
  denyPairing(body: Record<string, unknown>): object {
    const id = field(body, "id", UUID);
    if (!this.pending.delete(id)) reject(404, "pairing request not found");
    this.events?.write("pairing", { action: "denied", integrationId: id });
    this.onChange?.();
    return { denied: true };
  }
  account(integration: Integration, id: string) {
    if (!this.visibleIds(integration).has(id)) return reject(403, "account not granted");
    const account = this.store.loadAccounts().find((a) => a.id === id && a.enabled !== false) ?? reject(409, "account unavailable");
    if (!this.store.providerEnabled(account.provider)) throw providerDisabled(account.provider);
    return account;
  }
  /**
   * The accounts an integration is granted. `offered` leaves out those of a
   * provider that is off, for discovery; the plain listing keeps them, so a
   * launch on an existing pin reaches the refusal that names the cause.
   */
  accounts(integration?: Integration, offered = false) {
    const current = integration ? this.current(integration) : undefined;
    const visible = current ? this.visibleIds(current) : undefined;
    return this.store.loadAccounts().filter((a) => (!current || (visible!.has(a.id) && (!offered || this.store.providerEnabled(a.provider))))).map((a) => ({ id: a.id, ...(current && a.nickname ? { displayName: a.nickname } : {}), ...(!current ? { home: a.home, nickname: a.nickname ?? null, credentialStore: a.credentialStore ?? "file", usageCeiling: a.usageCeiling ?? null } : {}), provider: a.provider, enabled: a.enabled !== false, ...(a.provider === "codex" ? { creditUse: a.blockCredits ? "blocked" : "on-request" } : {}), directAccountAccess: !current || current.accountIds.includes(a.id) || (current.grantAll === true && !a.retired), retired: a.retired === true, bindingCount: this.state.bindings.filter(b => b.accountId === a.id && b.state === "committed" && (!current || b.integrationId === current.id)).length, revision: a.revision ?? 0, renewal: accountHelper(a) ? "unverified" : "manual", loginExpiresAt: this.loginExpiry(a.id) ?? null, renewalWarning: this.renewalWarning(a.id) ?? null }));
  }
  prepare(integration: Integration, body: Record<string, unknown>): object {
    const id = field(body, "id", UUID), accountId = field(body, "accountId"), model = field(body, "model"), tokenHash = field(body, "tokenHash", HASH);
    const account = this.account(integration, accountId);
    const serviceTier = requestedServiceTier(body);
    if (body.provider !== account.provider) reject(400, "provider mismatch");
    if (this.state.cancellations?.some(c => c.id === id && c.integrationId === integration.id)) reject(409, "allocation cancelled");
    const existing = this.state.bindings.find((b) => b.id === id);
    if (existing) {
      if (existing.integrationId !== integration.id || existing.accountId !== accountId || existing.model !== model || existing.thinking !== body.thinking || existing.serviceTier !== serviceTier || !equalHash(existing.tokenHash, tokenHash)) reject(409, "allocation conflicts with existing pin");
      if (!this.poolAllows(existing)) reject(409, "pinned account or pool grant removed");
      if (existing.state === "cancelled") reject(409, "allocation cancelled");
      if (existing.state === "prepared" && existing.createdAt + PREPARE_MS <= Date.now()) reject(409, "allocation expired");
      return this.metadata(existing);
    }
    if (!this.directAccountAccess(integration, accountId)) reject(403, "direct account access not granted; allocate through a pool");
    if (this.state.bindings.length >= 100_000) reject(409, "binding limit reached");
    const binding: Binding = { id, integrationId: integration.id, accountId, provider: account.provider, model, tokenHash, state: "prepared", createdAt: Date.now(), ...(serviceTier ? { serviceTier } : {}), ...(body.thinking === undefined ? {} : { thinking: body.thinking as string }) };
    this.change((state) => state.bindings.push(binding));
    this.record("prepare", binding);
    return this.metadata(binding);
  }
  hasBinding(integration: Integration, id: string): boolean { return this.state.bindings.some(b => b.id === id && b.integrationId === integration.id); }
  binding(integration: Integration, id: string): Binding {
    return this.state.bindings.find((b) => b.id === id && b.integrationId === integration.id) ?? reject(404, "binding not found");
  }
  metadata(b: Binding): object {
    // A cancelled binding cannot infer, so it describes no transport.
    const transport = b.state === "cancelled" ? undefined : bindingTransport(b.provider);
    return { ...(transport ? { transport } : {}), id: b.id, accountId: b.accountId, provider: b.provider, model: b.model, state: b.state, policy: b.policy ?? "manual", ...(b.allowCredits ? { allowCredits: true } : {}), ...(b.sessionSize ? { sessionSize: b.sessionSize } : {}), ...(b.poolId ? { poolId: b.poolId, policyVersion: b.policyVersion ?? 1, ...(b.selectionEvidence ? { selectionEvidence: b.selectionEvidence } : {}), reason: b.reason, observedAt: b.observedAt } : {}), routerId: this.routerId };
  }
  transition(integration: Integration, id: string, action: "commit" | "cancel" | "inspect", evidence?: PoolEvidence): object {
    if (action === "cancel" && !this.state.bindings.some(b => b.id === id && b.integrationId === integration.id)) {
      if (!this.state.cancellations?.some(c => c.id === id && c.integrationId === integration.id)) {
        if ((this.state.cancellations?.length ?? 0) >= 100_000) reject(409, "cancellation limit reached");
        this.change(state => { state.cancellations ??= []; state.cancellations.push({ id, integrationId: integration.id }); });
        this.events?.write("binding", { action: "cancel", bindingId: id, integrationId: integration.id, accountId: null, state: "cancelled", unprepared: true });
      }
      return { id, state: "cancelled" };
    }
    const b = this.binding(integration, id);
    if (action !== "cancel") { if (!this.poolAllows(b)) reject(409, "pinned account or pool grant removed"); this.account(integration, b.accountId); }
    if (action === "inspect") return this.metadata(b);
    if (action === "commit" && (b.state === "cancelled" || (b.state === "prepared" && b.createdAt + PREPARE_MS <= Date.now()))) reject(409, "allocation cancelled or expired");
    if (action === "commit" && b.state === "prepared" && b.poolId && (!evidence || eligibility(b.provider, true, b.model, this.capped(b.accountId, evidence).observation, b.policy !== "manual", Date.now(), this.creditPolicy(b.accountId, b.allowCredits === true), COMMIT_GRACE_MS) !== "eligible" || !supportsThinking(evidence.get(b.accountId).models.find(m => m.id === b.model), b.thinking) || !supportsServiceTier(evidence.get(b.accountId).models.find(m => m.id === b.model), b.serviceTier))) reject(409, "pool evidence changed; refresh and start a new session");
    const state = action === "commit" ? "committed" : "cancelled";
    this.change((next) => {
      next.bindings.find((v) => v.id === id)!.state = state;
      if (action === "commit" && b.state === "prepared" && b.poolId && b.policy !== "manual") next.pools!.find(p => p.id === b.poolId)!.cursor = b.accountId;
    });
    if (b.state !== state) this.record(action, { ...b, state }, { previousState: b.state });
    return this.metadata({ ...b, state });
  }
  revokeById(id: string): object { this.change(state => { const i = state.integrations.find(i => i.id === id) ?? reject(404, "integration not found"); i.revoked = true; }); return { revoked: true }; }
  revoke(integration: Integration): object {
    this.change((state) => { state.integrations.find((i) => i.id === integration.id)!.revoked = true; });
    return { revoked: true };
  }
  clients(): GatewayClientRecord[] {
    const integrations = new Map(this.state.integrations.filter((i) => !i.revoked).map((i) => [i.id, i]));
    const enabled = new Set(this.store.loadAccounts().filter((a) => a.enabled !== false).map((a) => a.id));
    return this.state.bindings.filter((b) => b.state === "committed" && this.poolAllows(b) && integrations.has(b.integrationId) && enabled.has(b.accountId)).map((b) => ({ id: b.id, name: b.id, tokenSha256: b.tokenHash, accounts: { [b.provider]: b.accountId }, createdAt: new Date(b.createdAt).toISOString() }));
  }
}

type CatalogFetchResult = { kind: "ok"; value: unknown } | { kind: "unauthorized" };

/** Codex rows carry full model instructions; its catalog passed 1 MiB on 2026-12-22. */
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;

function fetchCatalogJson(url: URL, adapter: (typeof ADAPTERS)[Provider], credential: UpstreamCredential): Promise<CatalogFetchResult> {
  return new Promise<CatalogFetchResult>((resolve, rejectPromise) => {
    const request = (url.protocol === "https:" ? https : http).get(url, { headers: { ...adapter.upstreamHeaders(credential, {}), accept: "application/json" } }, (response) => {
      if (response.statusCode === 401) { response.destroy(); resolve({ kind: "unauthorized" }); return; }
      if (response.statusCode !== 200) { response.destroy(); rejectPromise(new ControlError(502, "account catalog unavailable")); return; }
      let size = 0; const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => { 
        size += chunk.length;
        if (size > MAX_CATALOG_BYTES) { rejectPromise(new ControlError(502, "account catalog too large")); response.destroy(); }
        else chunks.push(chunk);
      });
      response.on("error", () => rejectPromise(new ControlError(502, "catalog read failed")));
      response.on("end", () => { try { resolve({ kind: "ok", value: JSON.parse(Buffer.concat(chunks).toString()) }); } catch { rejectPromise(new ControlError(502, "invalid catalog")); } });
    });
    const timeout = setTimeout(() => request.destroy(new Error("deadline")), 15_000);
    request.on("close", () => clearTimeout(timeout));
    request.on("error", () => rejectPromise(new ControlError(502, "catalog unavailable")));
  });
}

const CODEX_CATALOG_CLIENT_VERSION = "0.177.1";

export async function readCatalog(coordinator: CredentialCoordinator, origin?: string, options: AntigravityProbeOptions = {}): Promise<CatalogModel[]> {
  const provider = coordinator.account.provider, adapter = ADAPTERS[provider];
  if (provider === "antigravity") {
    try { return await coordinator.withProfileProbe((context, signal) => readAntigravityCatalog(context, options, signal)); }
    catch (error) {
      if (error instanceof CredentialUnavailable) throw error;
      reject(502, "account catalog unavailable");
    }
  }
  let credential = await coordinator.credential();
  const url = new URL(provider === "claude" ? "/v1/models" : `/backend-api/codex/models?client_version=${CODEX_CATALOG_CLIENT_VERSION}`, parseUpstreamOrigin(origin ?? adapter.defaultOrigin));
  let attempt = await fetchCatalogJson(url, adapter, credential);
  if (attempt.kind === "unauthorized") {
    // An upstream 401 (for example after an account plan change invalidates an
    // unexpired JWT early) recovers through one coordinated renewal and retry.
    const recovered = await coordinator.recoverFromUnauthorized(credential);
    if (recovered) {
      coordinator.assertEnabled();
      if (!coordinator.isAccountEnabled()) reject(409, "account disabled");
      credential = recovered;
      attempt = await fetchCatalogJson(url, adapter, credential);
      if (attempt.kind === "unauthorized") {
        coordinator.markRejected("upstream rejected the account credential", credential);
        throw new CredentialUnavailable("login_required", "upstream rejected the account credential");
      }
    } else {
      coordinator.assertEnabled();
      if (!coordinator.isAccountEnabled()) reject(409, "account disabled");
      const status = coordinator.status();
      if (status.state === "login_required") {
        throw new CredentialUnavailable("login_required", status.lastError ?? "interactive login required");
      }
      return reject(502, "account catalog unavailable");
    }
  }
  const raw = record(attempt.value), rows = raw.data ?? raw.models;
  if (!Array.isArray(rows)) reject(502, "invalid catalog");
  return (rows as unknown[]).slice(0, 512).flatMap((value) => {
    const row = record(value), id = row.id ?? row.slug;
    if (typeof id !== "string" || !id.length || id.length > 200) return [];
    const name = row.display_name ?? row.name ?? id;
    return [{ id, name: typeof name === "string" ? name.slice(0, 200) : id,
      ...modelCapabilities(provider, row) }];
  });
}

function withoutResets({ limitResets: _resets, ...quota }: QuotaSnapshot): QuotaSnapshot { return quota; }

export async function startControl(store: StateStore, origin: string, coordinators: Map<string, CredentialCoordinator>, quotaOptions: QuotaReadOptions = {}, lifecycle: Pick<OwnerLifecycle, "active" | "stop" | "restart"> = { active: () => 0, stop: () => { throw new ControlError(409, "stop unavailable"); } }, metrics: Metrics = new Metrics(), events?: EventLog) {
  assertPrivatePath(store.dir);
  const socketPath = join(store.dir, "control.sock");
  if (Buffer.byteLength(socketPath) > 100) throw new Error("control socket path too long; choose a shorter state directory");
  // Refuse occupied/stale paths. Never unlink a path we did not create.
  if (existsSync(socketPath)) throw new Error("control socket exists; verify its owner before removing stale state");
  let registry: ControlRegistry;
  let owner: OwnerService;
  let hub: AppHub | undefined;
  let dashboardTelemetry: DashboardTelemetryHub | undefined;
  let appSocket: Awaited<ReturnType<typeof startAppSocket>> | undefined;
  const generations = new Map<string, number>();
  const catalogJobs = new Map<string, Promise<CatalogModel[]>>();
  const quotaJobs = new Map<string, ReturnType<typeof fetchAccountQuotas>>();
  let catalogActive = 0;
  const catalogWaiters: (() => void)[] = [];
  const catalogSlot = async () => {
    if (catalogActive >= 4) await new Promise<void>(resolve => catalogWaiters.push(resolve));
    else catalogActive++;
    return () => { const next = catalogWaiters.shift(); if (next) next(); else catalogActive--; };
  };
  const catalogs = new Map<string, { models: CatalogModel[]; at: number }>();
  const catalog = (id: string, fresh = false) => {
    // While its provider is off the router sends nothing upstream for an account, the owner's reads included.
    const provider = coordinators.get(id)?.account.provider;
    if (provider && !store.providerEnabled(provider)) return Promise.reject(providerDisabled(provider));
    const cached = catalogs.get(id);
    if (!fresh && cached && Date.now() - cached.at < CATALOG_FRESH_MS) return Promise.resolve(cached.models);
    let job = catalogJobs.get(id);
    if (!job) {
      const generation = generations.get(id);
      const coordinator = coordinators.get(id) ?? reject(409, "account unavailable; enroll through owner administration");
      // A read begun before an invalidation or opt-out answers for neither: its models are not the
      // account's now, and its login refusal is about a login since replaced.
      const assertCurrent = () => {
        if (!store.providerEnabled(coordinator.account.provider)) throw providerDisabled(coordinator.account.provider);
        if (generation !== generations.get(id)) reject(409, "account changed during catalog read");
      };
      job = (async () => { const release = await catalogSlot(); try { return await readCatalog(coordinator, store.loadConfig().upstreams?.[coordinator.account.provider], quotaOptions); }
        catch (error) {
          log("catalog.read_failed", { account: id, provider: coordinator.account.provider, error: errorText(error) });
          throw error instanceof CredentialUnavailable ? credentialRefusal(coordinator, error) : error;
        }
        finally { release(); } })().then(
        (models) => { assertCurrent(); catalogs.set(id, { models, at: Date.now() }); return models; },
        (error: unknown) => { assertCurrent(); throw error; }).finally(() => catalogJobs.delete(id));
      catalogJobs.set(id, job);
    }
    return job;
  };
  // The owner's limit-reset setting is read per quota read, so a change applies to the next one.
  const readOptions = (id?: string): QuotaReadOptions => {
    const coordinator = id ? coordinators.get(id) : undefined;
    // Read the provider setting again at the subprocess boundary.
    const provider = coordinator?.account.provider ?? (id ? store.loadAccounts().find(a => a.id === id)?.provider : undefined);
    return {
      ...quotaOptions,
      limitResets: store.loadSettings().limitResets === true,
      ...(coordinator ? { coordinator } : {}),
      ...(provider ? { providerDisabled: () => store.providerEnabled(provider) ? undefined : providerDisabledMessage(provider) } : {}),
    };
  };
  const readQuotas = (account: AccountConfig) => {
    let job = quotaJobs.get(account.id);
    if (!job) {
      job = fetchAccountQuotas(account, store.workDir, readOptions(account.id)).finally(() => quotaJobs.delete(account.id));
      quotaJobs.set(account.id, job);
    }
    return job;
  };
  const evidence = new PoolEvidence(
    id => catalog(id, true),
    id => readAccountQuotas(store.loadAccounts().find(a => a.id === id)!, store.workDir, readOptions(id)),
    id => coordinators.get(id)?.status().lastRenewedAt,
  );
  /** A catalog for a client. One that reached the provider is also pool evidence, at the time it was
   * read, and so is a definitive login refusal. A cached answer leaves the evidence and its time alone.
   * `catalog` answers a read overtaken by an invalidation with neither, so nothing stale is recorded. */
  const clientCatalog = async (id: string, fresh = false): Promise<CatalogModel[]> => {
    const before = catalogs.get(id);
    const models = await catalog(id, fresh).catch((error: unknown) => { if (isLoginRequired(error)) evidence.catalogLoginEnded(id); throw error; });
    const read = catalogs.get(id);
    if (read && read !== before) evidence.setCatalog(id, read.models, read.at);
    return models;
  };
  evidence.onQuota = (id, observation, observed) => {
    metrics.quota(id, observation.quota?.windows ?? []);
    const q = observation.quota;
    events?.write("quota", {
      accountId: id, provider: q?.provider ?? null, source: observed.source, requestId: observed.requestId ?? null, windows: observed.windows,
      ...(q?.planType ? { planType: q.planType } : {}),
      ...(q?.rateLimitTier ? { rateLimitTier: q.rateLimitTier } : {}),
      ...(q?.planCapacityUnits !== undefined ? { planCapacityUnits: q.planCapacityUnits } : {}),
      ...(observed.source === "probe" && q?.ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed: q.ordinaryUsageAllowed } : {}),
      ...(observed.source === "probe" && q?.credits ? { credits: q.credits } : {}),
      ...(observed.meta ? { meta: observed.meta } : {}),
    });
    dashboardTelemetry?.notifyChange();
  };
  let active = 0, publicActive = 0;
  let stopping = false;
  let closing: Promise<void> | undefined;
  const capabilities = ["manual-bindings", "account-catalogs", "account-quotas", "pools-v1", "router-owned-pools-v1", "most-remaining-v1", "weekly-pace-v1", "admission-refresh-v1", "quota-inference-headers-v1", "catalog-cli-models-v1", "service-tiers-v1", "credits-v1", "gateway-token-header-v1", "antigravity-control-v1", "binding-transport-v1", "weekly-pace-warm-v1", "session-size-v1", "codex-websocket-v1", "dashboard-telemetry-v1"];
  /**
   * One handler for both transports. The owner-only socket also carries owner
   * administration and trusted pairing; the public listener (behind a TLS
   * proxy) carries integration operations and code-approved pairing only.
   */
  const handle = (req: http.IncomingMessage, res: http.ServerResponse, site: ControlSite) => {
    const reply = (status: number, body: object) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && (req.url === "/v1/dashboard/stream" || (req.url?.startsWith("/v1/dashboard/stream?") ?? false))) {
      // Tracked separately from active/publicActive so open SSE streams never
      // starve control requests or count as busy for stop/restart.
      if (!dashboardTelemetry) { reply(503, { error: "control operation unavailable" }); req.resume(); return; }
      dashboardTelemetry.handleStream(req, res, site, stopping);
      return;
    }
    if (stopping) { reply(503, { error: "router stopping" }); req.resume(); return; }
    const remote = site.kind === "public";
    if ((remote ? ++publicActive : ++active) > 16) { if (remote) publicActive--; else active--; reply(503, { error: "control busy" }); req.resume(); return; }
    res.once("close", () => { if (remote) publicActive--; else active--; });
    void (async () => {
      // Browsers always send Origin on these requests; control is for servers only.
      if (req.headers.origin || (!remote && req.headers.host !== "localhost")) reject(403, "invalid control origin");
      const path = req.url;
      if (req.method === "GET" && path === "/v1/info") return reply(200, { protocol: 1, routerId: registry.routerId, inferenceOrigin: remote ? site.origin : origin, capabilities: remote ? [...capabilities, "remote-pairing-v1"] : capabilities, supportedPolicies: POOL_POLICIES, policies: POLICY_LIST });
      const isOwner = path?.startsWith("/v1/owner/");
      if (isOwner && remote) reject(404, "unknown control operation");
      if (isOwner) owner.authenticate(req.headers.authorization);
      // The socket's 20 s idle timeout would cut off a limit-reset use mid-flight; the owner allows it its whole budget.
      if (isOwner && path === "/v1/owner/accounts/use-limit-reset") req.socket.setTimeout(LIMIT_RESET_OPERATION_MS + 5_000);
      if (remote && req.method === "GET" && path === "/v1/pair/status") {
        registry.authenticate(req.headers.authorization);
        return reply(200, { state: "active", routerId: registry.routerId });
      }
      let integration = path === "/v1/pair" || isOwner ? undefined : registry.authenticate(req.headers.authorization);
      if (req.method === "GET" && path === "/v1/accounts" && integration) return reply(200, { accounts: registry.accounts(integration) });
      if (req.method !== "POST") reject(404, "unknown control operation");
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of req) { size += chunk.length; if (size > 16_384) reject(413, "request too large"); chunks.push(chunk); }
      if (stopping) reject(503, "router stopping");
      let body: Record<string, unknown>;
      const rawBody = Buffer.concat(chunks).toString();
      try { body = path === "/v1/dashboard" && !rawBody.trim() ? {} : record(JSON.parse(rawBody)); } catch { return reject(400, "invalid JSON request"); }
      if (isOwner) { owner.authenticate(req.headers.authorization); return reply(200, await owner.operation(path!.slice("/v1/owner/".length), body)); }
      if (path === "/v1/pair") {
        if (!remote) return reply(200, registry.pair(body));
        const address = clientAddress(req);
        if (!pairingAttempts.allow(address ?? "unknown")) reject(429, "too many pairing requests; try again later");
        return reply(200, registry.requestPairing(body, address, `${site.origin}/#pair`));
      }
      integration = registry.authenticate(req.headers.authorization);
      if (path === "/v1/pools/save") return reject(403, "pools are managed by the local router owner");
      if (path === "/v1/pools/remove") return reject(403, "pools are managed by the local router owner");
      if (path === "/v1/selection") {
        if (!isProvider(body.provider)) reject(400, "invalid provider");
        const ids = registry.accounts(integration, true).filter(a => a.provider === body.provider && a.enabled).map(a => a.id);
        if (ids.length > 256) reject(409, "too many accounts for discovery");
        const controller = new AbortController();
        const cancel = () => controller.abort(new ControlError(409, "discovery cancelled"));
        const timer = setTimeout(cancel, 12_000);
        res.once("close", cancel);
        try {
          await evidence.discover(ids, controller.signal, id => {
            try { registry.account(registry.authenticate(req.headers.authorization), id); return true; } catch { return false; }
          }, body.provider as Provider);
          return reply(200, registry.overview(registry.authenticate(req.headers.authorization), evidence, {}, body.provider as Provider));
        } finally { clearTimeout(timer); controller.abort(); res.removeListener("close", cancel); }
      }
      if (path === "/v1/overview") return reply(200, registry.overview(integration, evidence, body));
      if (path === "/v1/dashboard") return reply(200, dashboardTelemetry!.snapshot(integration, body));
      if (path === "/v1/overview/refresh") {
        const account = registry.account(integration, field(body, "accountId"));
        await evidence.refresh(account.id);
        // Revocation, and an owner turning the provider off, win over a refresh that was under way.
        registry.account(registry.authenticate(req.headers.authorization), account.id);
        return reply(200, registry.overview(registry.authenticate(req.headers.authorization), evidence, body));
      }
      if (path === "/v1/pools/prepare") {
        if (!registry.hasBinding(integration, field(body, "id", UUID)) && (body.policy === "manual" || (body.policy === undefined && registry.pool(integration, field(body, "poolId", UUID)).policy === "manual"))) {
          const pool = registry.pool(integration, field(body, "poolId", UUID));
          if (!pool.accountIds.includes(field(body, "accountId"))) reject(403, "account not in pool");
          const account = registry.account(integration, field(body, "accountId"));
          await clientCatalog(account.id, true);
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once("close", cancel);
        try { return reply(200, await registry.preparePoolWithRefresh(registry.authenticate(req.headers.authorization), body, evidence, controller.signal)); }
        finally { res.removeListener("close", cancel); }
      }
      if (path === "/v1/disconnect") return reply(200, registry.revoke(integration));
      if (path === "/v1/catalog" || path === "/v1/quotas") {
        const account = registry.account(integration, field(body, "accountId"));
        if (path === "/v1/catalog") {
          const models = await clientCatalog(account.id); registry.account(registry.authenticate(req.headers.authorization), account.id);
          const { cliModels, cliModelsAt } = evidence.get(account.id);
          return reply(200, { models, ...(cliModels ? { cliModels, cliModelsAt } : {}) } satisfies AccountCatalog);
        }
        const snapshot = await readQuotas(account); registry.account(registry.authenticate(req.headers.authorization), account.id); return reply(200, snapshot);
      }
      if (path === "/v1/bindings/prepare") {
        const account = registry.account(integration, field(body, "accountId"));
        const model = field(body, "model");
        if (body.thinking !== undefined && !validThinking(body.thinking)) reject(400, "invalid thinking");
        const accountModel = (await clientCatalog(account.id)).find(m => m.id === model);
        if (!supportsThinking(accountModel, body.thinking as string | undefined)) reject(409, "model or thinking unavailable for account");
        if (!supportsServiceTier(accountModel, requestedServiceTier(body))) reject(409, "service tier unavailable for account");
        // Reauthenticate after asynchronous reads: revocation wins admission races.
        return reply(200, registry.prepare(registry.authenticate(req.headers.authorization), body));
      }
      if (path === "/v1/bindings/commit" || path === "/v1/bindings/cancel" || path === "/v1/bindings/inspect") {
        return reply(200, registry.transition(integration, field(body, "id", UUID), path.slice(path.lastIndexOf("/") + 1) as "commit" | "cancel" | "inspect", evidence));
      }
      reject(404, "unknown control operation");
    })().catch((error: unknown) => { if (!res.destroyed && !res.headersSent) reply(error instanceof ControlError ? error.status : 503, error instanceof ControlError ? { ...error.details, error: error.message } : { error: UNEXPECTED_CONTROL_ERROR }); });
  };
  const pairingAttempts = new AttemptLimiter(10, PAIRING_TTL_MS);
  const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => handle(req, res, { kind: "local" }));
  server.requestTimeout = 15_000; server.headersTimeout = 10_000; server.timeout = 20_000;
  await new Promise<void>((resolve, rejectPromise) => { server.once("error", rejectPromise); server.listen(socketPath, resolve); });
  chmodSync(socketPath, 0o600);
  const identity = lstatSync(socketPath);
  try {
    registry = new ControlRegistry(store);
    registry.loginExpiry = id => coordinators.get(id)?.status().loginExpiresAt;
    registry.renewalWarning = id => {
      const warning = coordinators.get(id)?.status().renewalWarning;
      return warning && { state: warning.state, expiresAt: warning.expiresAt };
    };
    // One store read per account, so login deadlines show before first use.
    void Promise.allSettled([...coordinators.values()].map(c => c.signIn())).then(() => hub?.notifyChange());
    if (events) registry.events = events;
    owner = new OwnerService(store, registry, coordinators, evidence, id => { generations.set(id, (generations.get(id) ?? 0) + 1); catalogs.delete(id); evidence.invalidate(id); hub?.notifyChange(); }, origin,
      { active: lifecycle.active, busy: (excludingCaller = true) => catalogJobs.size + quotaJobs.size + evidence.active() + publicActive + Math.max(0, active + (hub?.inflight() ?? 0) - (excludingCaller ? 1 : 0)),
        stop: lifecycle.stop, ...(lifecycle.restart ? { restart: lifecycle.restart } : {}) });
    owner.extensions.metrics = metrics;
    owner.extensions.readQuotas = readQuotas;
    owner.extensions.useLimitReset = (account, request) => useAccountLimitReset(account, store.workDir, readOptions(account.id), request);
    const liveHub = hub = new AppHub(owner, metrics, () => registry.routerId);
    const liveDashboard = dashboardTelemetry = new DashboardTelemetryHub({ store, registry, evidence, metrics, owner });
    liveHub.onNotifyChange = () => liveDashboard.notifyChange();
    owner.extensions.notifyChange = () => liveHub.notifyChange();
    registry.onChange = () => { liveDashboard.onRegistryChange(); liveHub.notifyChange(); };
    store.onWrite = () => liveHub.notifyChange();
    appSocket = await startAppSocket(join(store.dir, "app.sock"), liveHub);
  } catch (error) { dashboardTelemetry?.close(); hub?.close(); server.close(); if (existsSync(socketPath) && lstatSync(socketPath).ino === identity.ino) unlinkSync(socketPath); throw error; }
  /** The request listener the public listener mounts under /control for one public origin. */
  const publicHandler = (publicOrigin: string) => (req: http.IncomingMessage, res: http.ServerResponse) => handle(req, res, { kind: "public", origin: publicOrigin });
  return { registry, evidence, socketPath, hub, dashboardTelemetry, owner, metrics, publicHandler, close: () => closing ??= (async () => {
    stopping = true;
    owner.quiesce();
    dashboardTelemetry?.close();
    hub?.close();
    await appSocket?.close();
    server.closeAllConnections();
    // Retain socket ownership while children exit, so a replacement cannot
    // start a second official login against the same profile during cleanup.
    await owner.close();
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await stopped;
    if (existsSync(socketPath)) { const current = lstatSync(socketPath); if (current.ino === identity.ino && current.dev === identity.dev) unlinkSync(socketPath); }
  })() };
}

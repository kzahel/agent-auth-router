// Read-only integration dashboard telemetry (`dashboard-telemetry-v1`).
// Serves scoped snapshots over POST /v1/dashboard and live SSE over
// GET /v1/dashboard/stream, keeping zero idle timers or subscribers when no
// dashboard client is connected.

import type http from "node:http";
import type { ControlRegistry, ControlSite, Integration } from "./control.ts";
import { ControlError } from "./control.ts";
import type { SessionSummary } from "./history.ts";
import { isRange, RANGES, type Metrics, type RangeName, type RequestEntry, type ScopeSnapshot } from "./metrics.ts";
import type { OwnerService } from "./owner.ts";
import type { PoolEvidence } from "./pools.ts";
import { backgroundRoute } from "./providers.ts";
import type { QuotaWindow } from "./quotas.ts";
import type { StateStore } from "./state.ts";
import type { Provider } from "./types.ts";

export const MAX_DASHBOARD_STREAMS = 8;
export const MAX_DASHBOARD_STREAMS_PER_INTEGRATION = 2;
const DEFAULT_TICK_MS = 1_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_COALESCE_MS = 250;
const DEFAULT_CLOSE_GRACE_MS = 500;
const MAX_BUFFERED_BYTES = 512 * 1024;
const ACTIVITY_METRICS = ["cacheWrite", "input", "output"] as const;

export interface DashboardLivePayload {
  at: number;
  scopes: Record<string, ScopeSnapshot>;
  quota: Record<string, QuotaWindow[]>;
  quotaAt: Record<string, number>;
  quotaChecking: string[];
}

export interface DashboardCostPayload {
  total: number;
  estimated: number;
  unpriced: number;
}

export interface DashboardSnapshotPayload {
  integrationId: string;
  integrationName: string;
  grantAll: boolean;
  showFableQuota: boolean;
  limitResetsEnabled: boolean;
  range: RangeName;
  overview: object;
  live: DashboardLivePayload;
  requests: (RequestEntry & { isSelf: boolean })[];
  sessions: (SessionSummary & { isSelf: boolean })[];
  activity: ReturnType<Metrics["activity"]> | null;
  cost: DashboardCostPayload | null;
}

export interface DashboardTelemetryOptions {
  maxStreams?: number;
  maxStreamsPerIntegration?: number;
  tickIntervalMs?: number;
  keepaliveIntervalMs?: number;
  coalesceMs?: number;
  closeGraceMs?: number;
}

interface CachedScope {
  visibleAccounts: Set<string>;
  grantedPools: Set<string>;
}

interface DashboardStream {
  integrationId: string;
  grantAll: boolean;
  res: http.ServerResponse;
  lastKeepaliveAt: number;
  closed: boolean;
  cleanup: () => void;
}

export function parseDashboardRange(value: unknown): RangeName {
  if (value === undefined) return "24h";
  if (!isRange(value)) throw new ControlError(400, "invalid range");
  return value;
}

export class DashboardTelemetryHub {
  private readonly store: StateStore;
  private readonly registry: ControlRegistry;
  private readonly evidence: PoolEvidence;
  private readonly metrics: Metrics;
  private readonly owner: Pick<OwnerService, "quotaChecking">;
  private readonly maxStreams: number;
  private readonly maxStreamsPerIntegration: number;
  private readonly tickIntervalMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly coalesceMs: number;
  private readonly closeGraceMs: number;

  private readonly streams = new Set<DashboardStream>();
  private readonly scopeCache = new Map<string, CachedScope>();
  private disabledProvidersCache: Set<Provider> | undefined;
  private tick: NodeJS.Timeout | undefined;
  private unsubscribeMetrics: (() => void) | undefined;
  private changeTimer: NodeJS.Timeout | undefined;
  private lastChangeAt = 0;
  private closed = false;

  constructor(
    deps: {
      store: StateStore;
      registry: ControlRegistry;
      evidence: PoolEvidence;
      metrics: Metrics;
      owner: Pick<OwnerService, "quotaChecking">;
    },
    options: DashboardTelemetryOptions = {},
  ) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.evidence = deps.evidence;
    this.metrics = deps.metrics;
    this.owner = deps.owner;
    this.maxStreams = options.maxStreams ?? MAX_DASHBOARD_STREAMS;
    this.maxStreamsPerIntegration = options.maxStreamsPerIntegration ?? MAX_DASHBOARD_STREAMS_PER_INTEGRATION;
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_MS;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
    this.coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
    this.closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  }

  /** Current active SSE stream count (never counted as router `busy` work). */
  activeStreams(): number { return this.streams.size; }

  /** True when no streams, timers, or metrics listeners are active. */
  idle(): boolean {
    return this.streams.size === 0 && !this.tick && !this.unsubscribeMetrics && !this.changeTimer;
  }

  /** Builds a read-only dashboard snapshot scoped to `integration`. */
  snapshot(integration: Integration, body: Record<string, unknown> = {}): DashboardSnapshotPayload {
    const current = this.registry.activeIntegration(integration.id);
    if (!current) throw new ControlError(401, "integration revoked");
    const range = parseDashboardRange(body.range);
    const grantAll = current.grantAll === true;
    const settings = this.store.loadSettings();
    const visibleAccounts = this.registry.visibleAccountIds(current);
    const grantedPools = grantAll ? this.registry.grantedPoolIds(current) : new Set<string>();
    const disabledProviders = this.registry.disabledProviders();
    const overview = this.registry.overview(current, this.evidence, {});
    const live = this.scopeLive(current, this.metrics.snapshot(), this.owner.quotaChecking(), { visibleAccounts, grantedPools });

    const requests: (RequestEntry & { isSelf: boolean })[] = [];
    for (const entry of this.metrics.recentRequests()) {
      const isSelf = this.registry.bindingOwnedBy(current.id, entry.bindingId);
      if (grantAll) {
        if (visibleAccounts.has(entry.accountId)) requests.push({ ...entry, isSelf });
      } else if (isSelf && this.store.providerEnabled(entry.provider)) {
        requests.push({ ...entry, isSelf: true });
      }
    }

    const since = Date.now() - RANGES[range].count * RANGES[range].bucketMs;
    const rawSessions = grantAll
      ? this.metrics.scopedSessions(since, { accountIds: [...visibleAccounts], excludeProviders: disabledProviders })
      : this.metrics.scopedSessions(since, { bindingIds: this.registry.integrationBindingIds(current.id), excludeProviders: disabledProviders });
    const sessions: (SessionSummary & { isSelf: boolean })[] = rawSessions.map(({ bindingIds, ...summary }) => ({
      ...summary,
      isSelf: !grantAll || bindingIds.some(id => this.registry.bindingOwnedBy(current.id, id)),
    }));

    let activity: ReturnType<Metrics["activity"]> | null = null;
    let cost: DashboardCostPayload | null = null;
    if (grantAll) {
      const rawActivity = this.metrics.activity(range, ACTIVITY_METRICS);
      const filteredAccounts: Record<string, (number | null)[]> = {};
      for (const [accountId, series] of Object.entries(rawActivity.accounts)) {
        if (visibleAccounts.has(accountId)) filteredAccounts[accountId] = series;
      }
      activity = { ...rawActivity, accounts: filteredAccounts };

      const summary = this.metrics.costSummary(since, disabledProviders.length ? { excludeProviders: disabledProviders } : {});
      if (summary) {
        cost = { total: summary.cost, estimated: summary.estimated, unpriced: summary.unpriced };
      }
    }

    return {
      integrationId: current.id,
      integrationName: current.name,
      grantAll,
      showFableQuota: settings.showFableQuota !== false,
      limitResetsEnabled: settings.limitResets === true,
      range,
      overview,
      live,
      requests,
      sessions,
      activity,
      cost,
    };
  }

  /**
   * Handles `GET /v1/dashboard/stream` SSE connections.
   * Authenticates and validates origin/host/range/capacity before writing SSE
   * headers so failures return standard JSON errors.
   */
  handleStream(req: http.IncomingMessage, res: http.ServerResponse, site: ControlSite, stopping: boolean): void {
    const replyError = (status: number, body: object) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
      req.resume();
    };
    if (stopping || this.closed) {
      replyError(503, { error: "router stopping" });
      return;
    }
    if (req.headers.origin || (site.kind === "local" && req.headers.host !== "localhost")) {
      replyError(403, { error: "invalid control origin" });
      return;
    }

    let initial: DashboardSnapshotPayload;
    let integration: Integration;
    try {
      integration = this.registry.authenticate(req.headers.authorization);
      const parsed = new URL(req.url ?? "/v1/dashboard/stream", "http://control.invalid");
      if (parsed.pathname !== "/v1/dashboard/stream") throw new ControlError(404, "unknown control operation");
      const ranges = parsed.searchParams.getAll("range");
      if (ranges.length > 1) throw new ControlError(400, "invalid range");
      const range = parseDashboardRange(ranges.length === 0 ? undefined : ranges[0]);
      if (this.streams.size >= this.maxStreams) throw new ControlError(503, "too many dashboard streams");
      let forIntegration = 0;
      for (const existing of this.streams) if (existing.integrationId === integration.id) forIntegration++;
      if (forIntegration >= this.maxStreamsPerIntegration) throw new ControlError(503, "too many dashboard streams for this integration");
      initial = this.snapshot(integration, { range });
    } catch (error: unknown) {
      if (error instanceof ControlError) replyError(error.status, { ...error.details, error: error.message });
      else replyError(503, { error: "control operation unavailable" });
      return;
    }

    // Disable server request/socket timeouts so long-lived SSE survives
    // control.sock's 15s/20s limits and public.ts's requestTimeout.
    req.setTimeout(0);
    res.setTimeout(0);
    req.socket?.setTimeout(0);
    req.socket?.setNoDelay(true);
    req.resume();

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      connection: "close",
    });

    const stream: DashboardStream = {
      integrationId: integration.id,
      grantAll: initial.grantAll,
      res,
      lastKeepaliveAt: Date.now(),
      closed: false,
      cleanup: () => {},
    };
    const onDisconnect = () => this.dropStream(stream);
    stream.cleanup = () => {
      res.removeListener("close", onDisconnect);
      res.removeListener("error", onDisconnect);
    };
    res.once("close", onDisconnect);
    res.once("error", onDisconnect);

    this.streams.add(stream);
    this.writeEvent(stream, "snapshot", initial);
    this.syncResources();
  }

  /**
   * Called synchronously on `ControlRegistry.onChange`.
   * Immediately terminates any stream whose integration was revoked or whose
   * `grantAll` flag changed, and schedules a coalesced `overview` push for
   * remaining streams.
   */
  onRegistryChange(): void {
    this.invalidateScopeCache();
    if (this.closed || this.streams.size === 0) return;
    for (const stream of [...this.streams]) this.validateStream(stream);
    if (this.streams.size > 0) this.notifyChange();
  }

  /** Schedules a coalesced `overview` push to active streams (no-op when idle). */
  notifyChange(): void {
    this.invalidateScopeCache();
    if (this.closed || this.streams.size === 0 || this.changeTimer) return;
    const delay = Math.max(0, this.coalesceMs - (Date.now() - this.lastChangeAt));
    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined;
      this.lastChangeAt = Date.now();
      this.broadcastOverview();
    }, delay);
    this.changeTimer.unref();
  }

  /** Ends all active streams cleanly and tears down timers and listeners. */
  close(): void {
    this.closed = true;
    for (const stream of [...this.streams]) {
      this.endStreamResponse(stream.res);
      this.dropStream(stream);
    }
    this.syncResources();
  }

  private invalidateScopeCache(): void {
    this.scopeCache.clear();
    this.disabledProvidersCache = undefined;
  }

  private cachedScope(integration: Integration): CachedScope {
    let cached = this.scopeCache.get(integration.id);
    if (!cached) {
      cached = {
        visibleAccounts: this.registry.visibleAccountIds(integration),
        grantedPools: integration.grantAll === true ? this.registry.grantedPoolIds(integration) : new Set<string>(),
      };
      this.scopeCache.set(integration.id, cached);
    }
    return cached;
  }

  private providerEnabledCached(provider: Provider): boolean {
    if (!this.disabledProvidersCache) {
      this.disabledProvidersCache = new Set(this.registry.disabledProviders());
    }
    return !this.disabledProvidersCache.has(provider);
  }

  private scopeLive(
    integration: Integration,
    raw: ReturnType<Metrics["snapshot"]>,
    checking: readonly string[],
    scope = this.cachedScope(integration),
  ): DashboardLivePayload {
    const grantAll = integration.grantAll === true;
    const { visibleAccounts, grantedPools } = scope;
    const scopes: Record<string, ScopeSnapshot> = {};
    if (grantAll) {
      for (const [key, value] of Object.entries(raw.scopes)) {
        if (
          key === "all"
          || (key.startsWith("account:") && visibleAccounts.has(key.slice(8)))
          || (key.startsWith("pool:") && grantedPools.has(key.slice(5)))
        ) {
          scopes[key] = value;
        }
      }
    }
    const quota: Record<string, QuotaWindow[]> = {};
    const quotaAt: Record<string, number> = {};
    for (const [accountId, windows] of Object.entries(raw.quota)) {
      if (visibleAccounts.has(accountId)) quota[accountId] = windows;
    }
    for (const [accountId, at] of Object.entries(raw.quotaAt)) {
      if (visibleAccounts.has(accountId)) quotaAt[accountId] = at;
    }
    const quotaChecking = checking.filter(id => visibleAccounts.has(id));
    return { at: raw.at, scopes, quota, quotaAt, quotaChecking };
  }

  private validateStream(stream: DashboardStream): Integration | undefined {
    const current = this.registry.activeIntegration(stream.integrationId);
    if (!current || (current.grantAll === true) !== stream.grantAll) {
      this.revokeStream(stream);
      return undefined;
    }
    return current;
  }

  /**
   * Ends an SSE response cleanly, destroying immediately if already buffered
   * or arming a short unref'd grace timer so a stalled peer cannot hang
   * shutdown or linger after revocation.
   */
  private endStreamResponse(res: http.ServerResponse, finalFrame?: string): void {
    if (res.destroyed) return;
    const buffered = () => res.writableLength > 0 || (res.socket?.writableLength ?? 0) > 0;
    if (buffered()) {
      res.destroy();
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const clear = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      res.removeListener("close", clear);
      res.removeListener("finish", onFinish);
    };
    const onFinish = () => {
      if (!buffered()) clear();
    };
    res.once("close", clear);
    res.once("finish", onFinish);
    if (!res.writableEnded) {
      try {
        if (finalFrame) res.write(finalFrame);
        res.end();
      } catch {
        clear();
        res.destroy();
        return;
      }
    }
    if (res.destroyed || (res.writableFinished && !buffered())) {
      clear();
      return;
    }
    if (buffered()) {
      clear();
      res.destroy();
      return;
    }
    timer = setTimeout(() => {
      clear();
      if (!res.destroyed) res.destroy();
    }, this.closeGraceMs);
    timer.unref();
  }

  private revokeStream(stream: DashboardStream): void {
    if (stream.closed) return;
    this.endStreamResponse(stream.res, "event: revoked\ndata: {}\n\n");
    this.dropStream(stream);
  }

  private dropStream(stream: DashboardStream): void {
    if (stream.closed) return;
    stream.closed = true;
    stream.cleanup();
    this.streams.delete(stream);
    this.syncResources();
  }

  private writeRaw(stream: DashboardStream, text: string): boolean {
    if (stream.closed || stream.res.writableEnded || stream.res.destroyed) {
      this.dropStream(stream);
      return false;
    }
    if (stream.res.writableLength > MAX_BUFFERED_BYTES) {
      stream.res.destroy();
      this.dropStream(stream);
      return false;
    }
    try {
      stream.res.write(text);
      return true;
    } catch {
      this.dropStream(stream);
      return false;
    }
  }

  private writeEvent(stream: DashboardStream, event: string, data: unknown): boolean {
    return this.writeRaw(stream, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private syncResources(): void {
    if (this.streams.size > 0 && !this.closed) {
      if (!this.tick) {
        this.tick = setInterval(() => this.onTick(), this.tickIntervalMs);
        this.tick.unref();
      }
      if (!this.unsubscribeMetrics) {
        this.unsubscribeMetrics = this.metrics.onEvent(({ entry }) => this.onRequest(entry));
      }
    } else {
      if (this.tick) {
        clearInterval(this.tick);
        this.tick = undefined;
      }
      if (this.unsubscribeMetrics) {
        this.unsubscribeMetrics();
        this.unsubscribeMetrics = undefined;
      }
      if (this.changeTimer) {
        clearTimeout(this.changeTimer);
        this.changeTimer = undefined;
      }
      this.invalidateScopeCache();
    }
  }

  private onTick(): void {
    if (this.streams.size === 0 || this.closed) {
      this.syncResources();
      return;
    }
    const raw = this.metrics.snapshot();
    const checking = this.owner.quotaChecking();
    const now = Date.now();
    for (const stream of [...this.streams]) {
      const current = this.validateStream(stream);
      if (!current) continue;
      if (!this.writeEvent(stream, "live", this.scopeLive(current, raw, checking))) continue;
      if (now - stream.lastKeepaliveAt >= this.keepaliveIntervalMs) {
        stream.lastKeepaliveAt = now;
        this.writeRaw(stream, ": keepalive\n\n");
      }
    }
  }

  private onRequest(entry: RequestEntry): void {
    if (backgroundRoute(entry.provider, entry.route)) return;
    if (this.streams.size === 0 || this.closed) return;
    for (const stream of [...this.streams]) {
      const current = this.validateStream(stream);
      if (!current) continue;
      const isSelf = this.registry.bindingOwnedBy(current.id, entry.bindingId);
      if (current.grantAll === true) {
        if (!this.cachedScope(current).visibleAccounts.has(entry.accountId)) continue;
        this.writeEvent(stream, "request", { ...entry, isSelf });
      } else if (isSelf && this.providerEnabledCached(entry.provider)) {
        this.writeEvent(stream, "request", { ...entry, isSelf: true });
      }
    }
  }

  private broadcastOverview(): void {
    if (this.streams.size === 0 || this.closed) return;
    for (const stream of [...this.streams]) {
      const current = this.validateStream(stream);
      if (!current) continue;
      this.writeEvent(stream, "overview", this.registry.overview(current, this.evidence, {}));
    }
  }
}

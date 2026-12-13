import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import https from "node:https";
import { pipeline, type Duplex } from "node:stream";
import { authorize } from "./gateway-auth.ts";
import { CredentialUnavailable, ProviderTurnedOff, type CredentialCoordinator } from "./coordinator.ts";
import { clientSessionId } from "./events.ts";
import { ANTIGRAVITY_BINDING_SESSION_PREFIX } from "./history.ts";
import { inspectRequestMetadata, MAX_INSPECT_DECODE_BYTES, type RequestMetadata } from "./inspect.ts";
import { errorText, log } from "./log.ts";
import type { RequestHandle, RequestStart } from "./metrics.ts";
import { compressForUpstream, contentEncoding, decodeForInspection, type RequestCompression } from "./compression.ts";
import { tapsUsage, UsageTap } from "./usage.ts";
import { ADAPTERS, isAntigravityInferenceRoute, parseUpstreamOrigin, relayableResponseHeaders, type ProviderAdapter, type Route } from "./providers.ts";
import { DEFAULT_LIMITS, isProvider, providerDisabledMessage, type GatewayClientRecord, type Limits, type Provider, type RouterConfig, type UpstreamCredential } from "./types.ts";
import { handleInferenceUpgrade, type WsConnectionSlot, type WsProxyDeps } from "./ws-proxy.ts";

export interface RouterDeps {
  config: RouterConfig;
  clients: () => readonly GatewayClientRecord[];
  coordinators: ReadonlyMap<string, CredentialCoordinator>;
  /** Fires once upstream headers arrive, before the body is relayed. */
  onProviderResponse?: (accountId: string, status: number, retryAfter?: string, headers?: http.IncomingHttpHeaders, requestId?: string) => void;
  /** HTTP outcomes for explicit Codex cyber access requests, separate from login health. */
  onCyberAccessResponse?: (observation: { accountId: string; model: string; program: string; status: number; requestId: string }) => void;
  /** Passive traffic accounting; never sees request or response content. */
  observer?: { begin(start: RequestStart): RequestHandle };
  /** Display name, pool and binding attribution for an authenticated gateway client. */
  describeClient?: (client: GatewayClientRecord) => { name: string; poolId?: string | undefined; bindingId?: string | undefined };
  /** Request compression the router applies upstream per provider; "off" passes bodies through. */
  requestCompression?: (provider: Provider) => RequestCompression;
  /** False while an experimental provider is off; its route then refuses authenticated requests. Absent means on. */
  providerEnabled?: (provider: Provider) => boolean;
  /**
   * Temporary workaround: retry transient upstream 404 ("Requested entity was not found.")
   * on Antigravity streamGenerateContent. Absent means on.
   */
  retryAntigravityNotFound?: () => boolean;
  /** The pool member for a pool-backed client's request; rejects with a `status`. */
  sessionAccount?: (input: { client: GatewayClientRecord; provider: Provider; poolId: string; sessionId: string | undefined; model: () => string | undefined; requireModel?: boolean; signal?: AbortSignal }) => Promise<string>;
  /** Synchronous lookup of an existing valid session pin for a pool-backed client. */
  pinnedSessionAccount?: (input: { client: GatewayClientRecord; provider: Provider; poolId: string; sessionId: string | undefined }) => string | undefined;
  /** True while `accountId` remains an enabled member of `poolId` for `provider`. */
  poolHasMember?: (poolId: string, provider: Provider, accountId: string) => boolean;
}

export interface RouterServer {
  server: http.Server;
  /** In-flight work: HTTP requests, WebSocket upgrade handshakes and running WebSocket turns. Idle open WebSockets do not count. */
  activeRequests(): number;
  /** Open upgraded WebSocket connections, idle or not. */
  openWebSockets(): number;
  /** Stops admitting upgrades and destroys every tracked upgrade socket at once (forced shutdown). */
  closeUpgrades(): void;
  /**
   * Graceful counterpart of `closeUpgrades`, bounded and idempotent: refuses new
   * upgrades and handshakes still pending with 503 (aborting their upstream dial),
   * starts the Close 1001 Going Away handshake on each idle WebSocket and on a busy
   * one after its running turns end, cuts turns still running after
   * `limits.webSocketDrainTimeoutMs` the same way, and resolves once every upgrade
   * socket has closed. A peer that does not answer the Close within the close
   * grace is destroyed.
   */
  drainUpgrades(): Promise<void>;
  /** The inference request handler, also mounted by the public listener. */
  handleRequest: http.RequestListener;
  /** The inference WebSocket upgrade handler, also mounted by the public listener. */
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  limits: Limits;
}

const MAX_RELAYED_ERROR_BYTES = 64 * 1024;
// Temporary workaround for transient upstream 404 ("Requested entity was not found.")
// on Antigravity streamGenerateContent. Remove once upstream stops returning them.
const ANTIGRAVITY_NOT_FOUND_MAX_RETRIES = 2;
const ANTIGRAVITY_NOT_FOUND_RETRY_DELAYS_MS = [150, 300] as const;

class HttpError extends Error {
  readonly status: number;
  readonly headers: OutgoingHttpHeaders;
  readonly bytesReceived?: number;
  constructor(status: number, message: string, headers: OutgoingHttpHeaders = {}, bytesReceived?: number) {
    super(message);
    this.status = status;
    this.headers = headers;
    if (bytesReceived !== undefined) this.bytesReceived = bytesReceived;
  }
}

/** Errors in each provider's native shape so clients surface them sensibly. */
function errorBody(provider: Provider | undefined, status: number, message: string): string {
  if (provider === "claude") {
    const type =
      status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 404 ? "not_found_error" : status === 413 ? "request_too_large" : "api_error";
    return JSON.stringify({ type: "error", error: { type, message } });
  }
  return JSON.stringify({ error: { message, type: "agent_auth_router_error", code: status } });
}

export function createRouter(deps: RouterDeps): RouterServer {
  const limits: Limits = {
    ...DEFAULT_LIMITS,
    ...deps.config.limits,
    ...(deps.config.limits?.maxTotalBodyBytes === undefined && deps.config.limits?.maxBodyBytes !== undefined
      ? { maxTotalBodyBytes: Math.max(DEFAULT_LIMITS.maxTotalBodyBytes, deps.config.limits.maxBodyBytes) }
      : {}),
  };
  const origins = new Map<Provider, URL>();
  for (const provider of Object.keys(ADAPTERS) as Provider[]) {
    origins.set(provider, parseUpstreamOrigin(deps.config.upstreams?.[provider] ?? ADAPTERS[provider].defaultOrigin));
  }
  let active = 0;
  let openWebSockets = 0;
  let draining = false;
  let bufferedBodyBytes = 0;
  const upgradeSockets = new Set<Duplex>();
  /** Drain hooks of admitted upgrades (pending or bridged), keyed by client socket. */
  const drainHooks = new Map<Duplex, (cutTurns: boolean) => void>();
  const upgradesClosedWaiters = new Set<() => void>();
  /** Set once the drain deadline passes: running turns are then cut with 1001. */
  let drainTurnsCut = false;
  let drainDeadline: NodeJS.Timeout | undefined;

  interface BodyBudget {
    reserve(bytes: number): void;
    reserveUpTo(maxBytes: number): number;
    release(bytes: number): void;
    adjust(newTotal: number): void;
    releaseAll(): void;
  }
  const createRequestBudget = (): BodyBudget => {
    let held = 0;
    return {
      reserve(bytes: number): void {
        if (bytes <= 0) return;
        if (bufferedBodyBytes + bytes > limits.maxTotalBodyBytes) {
          throw new HttpError(503, "router is at its aggregate upload buffer limit", { "retry-after": "1" });
        }
        bufferedBodyBytes += bytes;
        held += bytes;
      },
      reserveUpTo(maxBytes: number): number {
        if (maxBytes <= 0) return 0;
        const available = Math.max(0, limits.maxTotalBodyBytes - bufferedBodyBytes);
        const take = Math.min(maxBytes, available);
        if (take > 0) {
          bufferedBodyBytes += take;
          held += take;
        }
        return take;
      },
      release(bytes: number): void {
        if (bytes <= 0) return;
        const drop = Math.min(bytes, held);
        bufferedBodyBytes -= drop;
        held -= drop;
      },
      adjust(newTotal: number): void {
        const clamped = Math.max(0, newTotal);
        const delta = clamped - held;
        if (delta > 0 && bufferedBodyBytes + delta > limits.maxTotalBodyBytes) {
          throw new HttpError(503, "router is at its aggregate upload buffer limit", { "retry-after": "1" });
        }
        bufferedBodyBytes += delta;
        held = clamped;
      },
      releaseAll(): void {
        if (held > 0) {
          bufferedBodyBytes -= held;
          held = 0;
        }
      },
    };
  };

  const handleRequest: http.RequestListener = (req, res) => {
    const requestId = randomUUID();
    const started = Date.now();
    const meta: Record<string, string | number | undefined> = { requestId, method: req.method };
    const tracking: { handle?: RequestHandle } = {};

    const fail = (error: unknown) => {
      const provider = isProvider(meta.provider) ? meta.provider : undefined;
      const httpError =
        error instanceof HttpError
          ? error
          : error instanceof ProviderTurnedOff
            ? new HttpError(403, error.message)
          : error instanceof CredentialUnavailable
            ? new HttpError(
                503,
                `upstream account unavailable: ${error.message}`,
                error.retryAfterMs ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) } : {},
              )
            : new HttpError(502, "upstream request failed");
      if (!(error instanceof HttpError || error instanceof CredentialUnavailable)) meta.error = errorText(error);
      meta.status = httpError.status;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(httpError.status, { "content-type": "application/json", ...httpError.headers });
      res.end(errorBody(provider, httpError.status, httpError.message));
    };

    active++;
    res.on("close", () => {
      active--;
      meta.durationMs = Date.now() - started;
      meta.status ??= res.statusCode;
      if (!res.writableFinished) meta.outcome = "client_closed";
      log("request", meta);
      tracking.handle?.end(Number(meta.status), typeof meta.outcome === "string" ? meta.outcome : undefined);
    });

    if (active > limits.maxActiveRequests) {
      fail(new HttpError(503, "router is at its active request limit", { "retry-after": "1" }));
      return;
    }

    handle(req, res, meta, tracking).catch(fail);
  };
  const server = http.createServer({ maxHeaderSize: limits.maxHeaderBytes }, handleRequest);

  server.headersTimeout = Math.min(limits.clientRequestTimeoutMs, 60_000);
  server.requestTimeout = limits.clientRequestTimeoutMs;

  const admitUpgrade = (socket: Duplex): ReturnType<WsProxyDeps["admitUpgrade"]> => {
    if (draining) return { ok: false, message: "router is shutting down" };
    if (active >= limits.maxActiveRequests) return { ok: false, message: "router is at its active request limit" };
    if (openWebSockets >= limits.maxWebSocketConnections) return { ok: false, message: "router is at its WebSocket connection limit" };
    active++;
    openWebSockets++;
    let handshaking = true, turnUnits = 0, open = true;
    const handshakeDone = () => { if (handshaking) { handshaking = false; active--; } };
    const release = () => {
      handshakeDone();
      active -= turnUnits;
      turnUnits = 0;
      if (open) { open = false; openWebSockets--; }
      drainHooks.delete(socket);
    };
    // A socket that closes without the proxy noticing still gives its units back.
    socket.once("close", release);
    const slot: WsConnectionSlot = {
      handshakeDone,
      draining: () => draining,
      onDrain: (hook) => {
        if (!open) return;
        drainHooks.set(socket, hook);
        if (draining) hook(drainTurnsCut);
      },
      // Each running turn shares the active request limit with HTTP requests, so
      // busy WebSockets cannot starve HTTP; the proxy closes with 1013 when refused.
      turnStarted: () => {
        if (!open || active >= limits.maxActiveRequests) return false;
        turnUnits++;
        active++;
        return true;
      },
      turnEnded: () => { if (turnUnits > 0) { turnUnits--; active--; } },
      release,
    };
    return { ok: true, slot };
  };
  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    upgradeSockets.add(socket);
    socket.once("close", () => {
      upgradeSockets.delete(socket);
      drainHooks.delete(socket);
      if (upgradeSockets.size === 0) for (const waiter of [...upgradesClosedWaiters]) waiter();
    });
    handleInferenceUpgrade({
      limits,
      origins,
      clients: deps.clients,
      coordinators: deps.coordinators,
      onProviderResponse: deps.onProviderResponse,
      onCyberAccessResponse: deps.onCyberAccessResponse,
      observer: deps.observer,
      describeClient: deps.describeClient,
      providerEnabled: deps.providerEnabled,
      sessionAccount: deps.sessionAccount,
      poolHasMember: deps.poolHasMember,
      errorBody,
      admitUpgrade: () => admitUpgrade(socket),
    }, req, socket, head);
  };
  server.on("upgrade", handleUpgrade);
  const closeUpgrades = () => {
    draining = true;
    for (const socket of upgradeSockets) socket.destroy();
  };
  const drainUpgrades = (): Promise<void> => {
    draining = true;
    // Pending handshakes are refused with 503 at once; idle connections close now and
    // busy ones after their running turns, or when the drain deadline cuts those.
    for (const hook of [...drainHooks.values()]) hook(drainTurnsCut);
    if (!drainDeadline && !drainTurnsCut) {
      drainDeadline = setTimeout(() => {
        drainTurnsCut = true;
        for (const hook of [...drainHooks.values()]) hook(true);
      }, limits.webSocketDrainTimeoutMs);
      drainDeadline.unref();
    }
    if (upgradeSockets.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => { upgradesClosedWaiters.delete(done); resolve(); };
      upgradesClosedWaiters.add(done);
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse, meta: Record<string, string | number | undefined>, tracking: { handle?: RequestHandle }) {
    const budget = createRequestBudget();
    try {
      const rawUrl = req.url ?? "";
      if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) throw new HttpError(400, "only origin-form request targets are accepted");
      let url: URL;
      try { url = new URL(rawUrl, "http://router.invalid"); } catch { throw new HttpError(400, "invalid request target"); }
      const [, prefix, ...rest] = url.pathname.split("/");
      if (!isProvider(prefix)) {
        meta.rejectedRoute = url.pathname;
        meta.reason = "unknown_provider";
        throw new HttpError(404, "unknown route");
      }
      const provider = prefix;
      meta.provider = provider;
      const adapter = ADAPTERS[provider];
      const subpath = "/" + rest.join("/");
      const route = adapter.routes.find((candidate) => candidate.path === subpath && candidate.method === req.method);
      if (!route) {
        const pathKnown = adapter.routes.some((candidate) => candidate.path === subpath);
        meta.rejectedRoute = subpath;
        meta.reason = pathKnown ? "method_not_allowed" : "unknown_route";
        throw new HttpError(pathKnown ? 405 : 404, pathKnown ? "method not allowed" : "unknown route");
      }
      meta.route = route.path;

      // Authenticate before any upstream or credential work.
      const decision = authorize(deps.clients(), req.headers, provider);
      if (!decision.ok) throw new HttpError(decision.status, decision.message);
      meta.client = decision.client.name;
      // Checked again before each step that would use the account, so the owner's
      // change stops a request still being read. A stream already relayed drains.
      const assertEnabled = () => { if (deps.providerEnabled?.(provider) === false) throw new HttpError(403, providerDisabledMessage(provider)); };
      assertEnabled();
      interface InspectedBody extends RequestMetadata {
        sessionId?: string;
      }
      let body: Buffer | undefined;
      // A client-compressed body is forwarded as sent; lightweight metadata is
      // extracted from a budget-bounded decoded copy and the copy is dropped immediately.
      const clientEncoding = contentEncoding(req.headers);
      const decodeMax = Math.min(limits.maxBodyBytes, MAX_INSPECT_DECODE_BYTES);
      let inspectedMeta: InspectedBody | undefined;
      const readRequest = async () => {
        if (body !== undefined) return body;
        body = await readBody(req, limits.maxBodyBytes, budget);
        return body;
      };
      const inspectBody = async (): Promise<InspectedBody> => {
        if (inspectedMeta !== undefined) return inspectedMeta;
        const read = await readRequest();
        if (!clientEncoding) {
          const parsed = inspectRequestMetadata(read);
          const sessionId = clientSessionId(provider, req.headers, read);
          inspectedMeta = { ...parsed, ...(sessionId ? { sessionId } : {}) };
          return inspectedMeta;
        }
        const decodeBudget = budget.reserveUpTo(decodeMax);
        if (decodeBudget <= 0) {
          const sessionId = clientSessionId(provider, req.headers, Buffer.alloc(0));
          inspectedMeta = sessionId ? { sessionId } : {};
          return inspectedMeta;
        }
        try {
          const decoded = await decodeForInspection(read, clientEncoding, decodeBudget);
          const source = decoded ?? Buffer.alloc(0);
          const parsed = inspectRequestMetadata(source);
          const sessionId = clientSessionId(provider, req.headers, source);
          inspectedMeta = { ...parsed, ...(sessionId ? { sessionId } : {}) };
          return inspectedMeta;
        } finally {
          budget.release(decodeBudget);
        }
      };
      const recordOversized = (knownAccountId: string | undefined, error: HttpError) => {
        if (!knownAccountId || !deps.observer || tracking.handle) return;
        const coord = deps.coordinators.get(knownAccountId);
        if (!coord || coord.account.provider !== provider) return;
        try {
          const described = deps.describeClient?.(decision.client) ?? { name: decision.client.name };
          tracking.handle = deps.observer.begin({
            provider, route: route.path, accountId: knownAccountId, client: described.name,
            poolId: described.poolId ?? decision.poolId, bindingId: described.bindingId,
            requestId: String(meta.requestId), sessionId: clientSessionId(provider, req.headers, Buffer.alloc(0)), tapped: false,
          });
          if (error.bytesReceived && error.bytesReceived > 0) tracking.handle.bytesUp(error.bytesReceived);
        } catch (obsError) { log("metrics.error", { error: errorText(obsError) }); }
      };

      let accountId: string;
      if (decision.poolId === undefined) accountId = decision.accountId;
      else {
        const poolId = decision.poolId;
        let inspectedBody: InspectedBody;
        try {
          inspectedBody = await inspectBody();
        } catch (error) {
          if (error instanceof HttpError && error.status === 413) {
            const headerSessionId = clientSessionId(provider, req.headers, Buffer.alloc(0));
            const pinnedAccount = deps.pinnedSessionAccount?.({ client: decision.client, provider, poolId, sessionId: headerSessionId });
            recordOversized(pinnedAccount, error);
          }
          throw error;
        }
        meta.poolId = poolId;
        assertEnabled();
        if (!deps.sessionAccount) throw new HttpError(503, "gateway pools are unavailable");
        accountId = await deps.sessionAccount({ client: decision.client, provider, poolId, sessionId: inspectedBody.sessionId, model: () => inspectedBody.model })
          .catch((error: unknown) => { assertEnabled(); throw new HttpError(statusOf(error) === 403 ? 403 : 503, error instanceof Error ? error.message : "pool selection failed"); });
      }
      meta.account = accountId;
      const coordinator = deps.coordinators.get(accountId);
      if (!coordinator || coordinator.account.provider !== provider || coordinator.account.enabled === false) {
        throw new HttpError(503, "assigned upstream account is not available");
      }

      try {
        body = await readRequest();
      } catch (error) {
        if (error instanceof HttpError && error.status === 413) recordOversized(accountId, error);
        throw error;
      }
      const antigravityInference = provider === "antigravity" && isAntigravityInferenceRoute(route.path);
      const codexResponses = provider === "codex" && route.path === "/responses";
      const codexInference = provider === "codex" && tapsUsage(provider, route.path);
      const needsBodyInspection =
        codexResponses ||
        (deps.observer !== undefined && (codexInference || antigravityInference || (provider === "claude" && !req.headers["x-claude-code-session-id"])));
      const inspectedBody = needsBodyInspection ? await inspectBody() : inspectedMeta;
      const cyberAccess = codexResponses ? inspectedBody?.cyberAccess : undefined;
      const bodyLength = body.length;
      const modelForObserver = antigravityInference || codexInference ? inspectedBody?.model : undefined;
      const sessionIdForObserver = antigravityInference
        ? undefined
        : (inspectedBody?.sessionId ?? clientSessionId(provider, req.headers, Buffer.alloc(0)));
      const outgoing = await compressForUpstream(body, deps.requestCompression?.(provider) ?? "off", clientEncoding);
      // Release the original uncompressed buffer before upstream I/O so peak memory tracks only `outgoing`.
      body = undefined;
      budget.adjust(outgoing.body.length);
      if (res.destroyed) return;

      let clientClosed = false;
      res.once("close", () => {
        clientClosed = !res.writableFinished;
      });
      const clientGone = () => clientClosed;
      if (deps.observer) {
        const described = deps.describeClient?.(decision.client) ?? { name: decision.client.name };
        try {
          const sessionId = antigravityInference && described.bindingId
            ? ANTIGRAVITY_BINDING_SESSION_PREFIX + described.bindingId
            : sessionIdForObserver;
          tracking.handle = deps.observer.begin({ provider, route: route.path, accountId, client: described.name, poolId: described.poolId ?? decision.poolId, bindingId: described.bindingId,
            requestId: String(meta.requestId), sessionId, tapped: tapsUsage(provider, route.path) });
          if (modelForObserver) tracking.handle.model(modelForObserver);
          tracking.handle.bytesUp(bodyLength);
        } catch (error) { log("metrics.error", { error: errorText(error) }); }
      }
      const observed = tracking.handle;

      assertEnabled();
      let credential = await coordinator.credential();
      assertEnabled();
      const retryNotFound = antigravityInference && deps.retryAntigravityNotFound?.() !== false;
      let recoveredAuth = false;
      let recoveredFromUnauthorized = false;
      let notFoundRetries = 0;
      let freshConnection = false;
      let attempt: Attempt;
      while (true) {
        attempt = await forward(adapter, route, origins.get(provider)!, credential, req, url.search, outgoing, res, meta, observed, cyberAccess, {
          bufferNotFound: retryNotFound && notFoundRetries < ANTIGRAVITY_NOT_FOUND_MAX_RETRIES,
          freshConnection,
        });
        if (attempt.kind === "unauthorized" && !recoveredAuth) {
          recoveredAuth = true;
          // Rejected before generation: one coordinated recovery, one retry.
          const recovered = clientGone() ? undefined : await coordinator.recoverFromUnauthorized(credential);
          if (recovered && clientGone()) return;
          if (recovered) {
            assertEnabled();
            meta.retried = 1;
            credential = recovered;
            recoveredFromUnauthorized = true;
            continue;
          }
          break;
        }
        if (attempt.kind === "not_found" && notFoundRetries < ANTIGRAVITY_NOT_FOUND_MAX_RETRIES) {
          const transient = !clientGone() && await isTransientAntigravityNotFound(attempt.headers, attempt.body);
          if (!transient) break;
          const delayMs = ANTIGRAVITY_NOT_FOUND_RETRY_DELAYS_MS[notFoundRetries] ?? 300;
          if (delayMs > 0) await delayUntilClientClose(delayMs, res);
          if (clientGone()) return;
          assertEnabled();
          notFoundRetries++;
          meta.notFoundRetries = notFoundRetries;
          freshConnection = true;
          continue;
        }
        break;
      }
      if (attempt.kind === "unauthorized") {
        if (!clientGone()) {
          // Preserve a transient renewal failure ("unavailable") rather than
          // falsely escalating it to login_required.
          if (recoveredFromUnauthorized || coordinator.status().state !== "unavailable") {
            coordinator.markRejected("upstream rejected the account credential", credential);
          }
          if (typeof meta.account === "string") {
            deps.onProviderResponse?.(meta.account, 401, typeof attempt.headers["retry-after"] === "string" ? attempt.headers["retry-after"] : undefined, attempt.headers, String(meta.requestId));
          }
        }
        meta.upstreamStatus = 401;
        const headers = relayableResponseHeaders(attempt.headers);
        delete headers["content-length"];
        res.writeHead(401, headers);
        observed?.bytesDown(attempt.body.length);
        res.end(attempt.body);
      } else if (attempt.kind === "not_found") {
        if (!clientGone()) {
          if (typeof meta.account === "string") {
            deps.onProviderResponse?.(meta.account, 404, typeof attempt.headers["retry-after"] === "string" ? attempt.headers["retry-after"] : undefined, attempt.headers, String(meta.requestId));
          }
          meta.upstreamStatus = 404;
          const headers = relayableResponseHeaders(attempt.headers);
          delete headers["content-length"];
          res.writeHead(404, headers);
          observed?.bytesDown(attempt.body.length);
          res.end(attempt.body);
        }
      }
    } finally {
      budget.releaseAll();
    }
  }

  function readBody(req: IncomingMessage, max: number, budget: BodyBudget): Promise<Buffer> {
    const rawLen = req.headers["content-length"];
    const declared = rawLen !== undefined ? Number(rawLen) : 0;
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      return Promise.reject(new HttpError(413, "request body too large", {}, 0));
    }
    const preReserved = Number.isFinite(declared) && declared > 0 ? declared : 0;
    if (preReserved > 0) {
      try {
        budget.reserve(preReserved);
      } catch (error) {
        req.resume();
        return Promise.reject(error);
      }
    }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let reserved = preReserved;
      const cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.off("close", onClose);
      };
      const abort = (error: unknown) => {
        chunks.length = 0;
        cleanup();
        budget.releaseAll();
        req.resume();
        reject(error);
      };
      const onData = (chunk: Buffer) => {
        size += chunk.length;
        if (size > max) {
          abort(new HttpError(413, "request body too large", {}, size));
          return;
        }
        if (size > reserved) {
          const delta = size - reserved;
          try {
            budget.reserve(delta);
            reserved = size;
          } catch (error) {
            abort(error);
            return;
          }
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        cleanup();
        const out = Buffer.concat(chunks);
        chunks.length = 0;
        budget.adjust(out.length);
        resolve(out);
      };
      const onError = (error: Error) => {
        chunks.length = 0;
        cleanup();
        budget.releaseAll();
        reject(error);
      };
      const onClose = () => {
        if (!req.complete) {
          chunks.length = 0;
          cleanup();
          budget.releaseAll();
          reject(new HttpError(499, "client closed request"));
        }
      };
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("close", onClose);
    });
  }

  type Attempt =
    | { kind: "relayed" }
    | { kind: "abandoned" }
    | { kind: "unauthorized"; headers: http.IncomingHttpHeaders; body: Buffer }
    | { kind: "not_found"; headers: http.IncomingHttpHeaders; body: Buffer };

  function forward(
    adapter: ProviderAdapter,
    route: Route,
    origin: URL,
    credential: UpstreamCredential,
    req: IncomingMessage,
    query: string,
    outgoing: { body: Buffer; encoding?: string },
    res: ServerResponse,
    meta: Record<string, string | number | undefined>,
    observed?: RequestHandle,
    cyberAccess?: { model: string; program: string },
    options?: { bufferNotFound?: boolean; freshConnection?: boolean },
  ): Promise<Attempt> {
    if (res.destroyed) return Promise.resolve({ kind: "abandoned" });
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && adapter.forwardHeader(name)) headers[name] = value;
    }
    Object.assign(headers, adapter.upstreamHeaders(credential, req.headers));
    const body = outgoing.body;
    if (outgoing.encoding) headers["content-encoding"] = outgoing.encoding;
    headers["content-length"] = String(body.length);
    observed?.bytesSent(body.length);
    const transport = origin.protocol === "https:" ? https : http;

    return new Promise<Attempt>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(headerTimer);
        fn();
      };
      const upstream = transport.request({
        protocol: origin.protocol,
        hostname: origin.hostname.replace(/^\[|\]$/g, ""),
        port: origin.port || undefined,
        method: route.method,
        path: route.upstreamPath + query,
        headers,
        ...(options?.freshConnection ? { agent: false } : {}),
        // Fixed origin, no redirect following: Node's client never follows.
      });
      const headerTimer = setTimeout(() => {
        upstream.destroy(new Error("upstream response headers timed out"));
      }, limits.upstreamHeadersTimeoutMs);

      // Client cancellation tears down upstream work.
      const onClientClose = () => {
        if (!res.writableFinished) upstream.destroy(new Error("client closed"));
      };
      res.on("close", onClientClose);

      upstream.on("error", (error) => done(() => reject(error)));
      upstream.on("response", (upstreamRes) => {
        clearTimeout(headerTimer);
        upstream.setTimeout(limits.streamIdleTimeoutMs, () => upstream.destroy(new Error("upstream stream idle timeout")));
        const status = upstreamRes.statusCode ?? 502;
        if (cyberAccess && typeof meta.account === "string") {
          deps.onCyberAccessResponse?.({ accountId: meta.account, ...cyberAccess, status, requestId: String(meta.requestId) });
        }
        const bufferNotFound = status === 404 && options?.bufferNotFound === true;
        if (status !== 401 && !bufferNotFound && typeof meta.account === "string") {
          deps.onProviderResponse?.(meta.account, status, typeof upstreamRes.headers["retry-after"] === "string" ? upstreamRes.headers["retry-after"] : undefined, upstreamRes.headers, String(meta.requestId));
        }
        if (res.destroyed) {
          upstreamRes.destroy();
          done(() => resolve({ kind: "abandoned" }));
          return;
        }

        if (status === 401) {
          collectBounded(upstreamRes, MAX_RELAYED_ERROR_BYTES).then(
            (errorBody) => done(() => {
              res.off("close", onClientClose);
              resolve({ kind: "unauthorized", headers: upstreamRes.headers, body: errorBody });
            }),
            (error) => done(() => {
              if (!res.destroyed && typeof meta.account === "string") {
                deps.onProviderResponse?.(meta.account, 401, typeof upstreamRes.headers["retry-after"] === "string" ? upstreamRes.headers["retry-after"] : undefined, upstreamRes.headers, String(meta.requestId));
              }
              reject(error);
            }),
          );
          return;
        }
        if (bufferNotFound) {
          collectBounded(upstreamRes, MAX_RELAYED_ERROR_BYTES).then(
            (errorBody) => done(() => {
              res.off("close", onClientClose);
              resolve({ kind: "not_found", headers: upstreamRes.headers, body: errorBody });
            }),
            (error) => done(() => {
              if (!res.destroyed && typeof meta.account === "string") {
                deps.onProviderResponse?.(meta.account, 404, typeof upstreamRes.headers["retry-after"] === "string" ? upstreamRes.headers["retry-after"] : undefined, upstreamRes.headers, String(meta.requestId));
              }
              reject(error);
            }),
          );
          return;
        }
        if (status >= 300 && status < 400) {
          done(() => reject(new HttpError(502, "upstream redirect refused")));
          upstreamRes.destroy();
          upstream.destroy();
          return;
        }

        done(() => {
          meta.upstreamStatus = status;
          res.writeHead(status, relayableResponseHeaders(upstreamRes.headers));
          res.flushHeaders();
          pipeline(upstreamRes, res, (error) => {
            if (error && !res.destroyed) res.destroy();
          });
          // Attached after pipeline in the same tick: a passive copy that
          // neither drops chunks nor resumes a stream paused by backpressure.
          if (observed) observe(upstreamRes, observed, adapter.provider, route.path, status);
          resolve({ kind: "relayed" });
        });
      });
      upstream.end(body);
    });
  }

  return { server, activeRequests: () => active, openWebSockets: () => openWebSockets, closeUpgrades, drainUpgrades, handleRequest, handleUpgrade, limits };
}

function observe(upstreamRes: IncomingMessage, observed: RequestHandle, provider: Provider, route: string, status: number): void {
  let tap: UsageTap | undefined;
  if (status >= 200 && status < 300 && tapsUsage(provider, route)) {
    // Content-Type is a singleton. Node's normalized headers hide duplicates
    // by keeping the first one, so use the distinct values for detection.
    const types = upstreamRes.headersDistinct["content-type"];
    const created: UsageTap = new UsageTap(provider, types?.length === 1 ? types[0] : undefined, {
      model: (model) => observed.model(model),
      attributes: (values) => observed.attributes(values),
      delta: (change) => observed.usage(change, created.accumulator.estimated, created.accumulator.final),
    });
    tap = created;
  }
  const safely = (fn: () => void) => {
    try { fn(); } catch (error) { tap = undefined; log("metrics.error", { error: errorText(error) }); }
  };
  upstreamRes.on("data", (chunk: Buffer) => safely(() => { observed.bytesDown(chunk.length); tap?.push(chunk); }));
  upstreamRes.on("end", () => safely(() => tap?.end()));
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function collectBounded(stream: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on("data", (chunk: Buffer) => {
      if (size < max) chunks.push(chunk.subarray(0, max - size));
      size += chunk.length;
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

async function isTransientAntigravityNotFound(headers: http.IncomingHttpHeaders, body: Buffer): Promise<boolean> {
  const encoding = contentEncoding(headers);
  const decoded = encoding ? await decodeForInspection(body, encoding, MAX_RELAYED_ERROR_BYTES) : body;
  if (!decoded) return false;
  try {
    const parsed = JSON.parse(decoded.toString("utf8")) as unknown;
    const entry = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : undefined) : parsed;
    const err = entry && typeof entry === "object" ? (entry as { error?: unknown }).error : undefined;
    if (!err || typeof err !== "object") return false;
    const { code, status, message } = err as { code?: unknown; status?: unknown; message?: unknown };
    return status === "NOT_FOUND" && message === "Requested entity was not found." && (code === undefined || code === 404);
  } catch {
    return false;
  }
}

function delayUntilClientClose(ms: number, res: ServerResponse): Promise<void> {
  if (res.destroyed || res.closed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      res.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    res.once("close", finish);
  });
}

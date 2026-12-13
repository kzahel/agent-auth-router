// Provider adapters: allowlisted routes, the fixed upstream origin, and
// request header policy. Paths, headers and the Claude OAuth beta flag are
// source observations for the CLI versions in docs/prototype.md; real-client
// compatibility is not yet verified.

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import type { BindingTransport } from "./contract.ts";
import type { Provider, UpstreamCredential } from "./types.ts";

export interface Route {
  method: "GET" | "POST";
  /** Path below the provider prefix, matched exactly (query excluded). */
  path: string;
  upstreamPath: string;
  /** True when GET WebSocket upgrades are proxied on this route. */
  websocket?: boolean;
}

export interface ProviderAdapter {
  provider: Provider;
  defaultOrigin: string;
  routes: readonly Route[];
  forwardHeader(name: string): boolean;
  upstreamHeaders(credential: UpstreamCredential, incoming: IncomingHttpHeaders): OutgoingHttpHeaders;
}

const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";

const claude: ProviderAdapter = {
  provider: "claude",
  defaultOrigin: "https://api.anthropic.com",
  routes: [
    { method: "POST", path: "/v1/messages", upstreamPath: "/v1/messages" },
    { method: "POST", path: "/v1/messages/count_tokens", upstreamPath: "/v1/messages/count_tokens" },
    { method: "GET", path: "/v1/models", upstreamPath: "/v1/models" },
  ],
  forwardHeader: (name) =>
    ["content-type", "content-encoding", "accept", "user-agent", "x-app"].includes(name) ||
    name.startsWith("anthropic-") ||
    name.startsWith("x-stainless-") ||
    name.startsWith("x-claude-code-"),
  upstreamHeaders(credential, incoming) {
    const betas = String(incoming["anthropic-beta"] ?? "")
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean);
    if (!betas.includes(CLAUDE_OAUTH_BETA)) betas.push(CLAUDE_OAUTH_BETA);
    return {
      authorization: `Bearer ${credential.accessToken}`,
      "anthropic-beta": betas.join(","),
      "anthropic-version": incoming["anthropic-version"] ?? "2023-06-01",
    };
  },
};

const codex: ProviderAdapter = {
  provider: "codex",
  defaultOrigin: "https://chatgpt.com",
  routes: [
    { method: "POST", path: "/responses", upstreamPath: "/backend-api/codex/responses", websocket: true },
    { method: "POST", path: "/responses/compact", upstreamPath: "/backend-api/codex/responses/compact" },
    { method: "GET", path: "/models", upstreamPath: "/backend-api/codex/models" },
  ],
  forwardHeader: (name) =>
    ["content-type", "content-encoding", "accept", "user-agent", "originator", "version", "session_id", "session-id", "thread-id", "conversation_id", "x-client-request-id", "openai-beta"].includes(
      name,
    ) || name.startsWith("x-codex-"),
  upstreamHeaders(credential) {
    const headers: OutgoingHttpHeaders = { authorization: `Bearer ${credential.accessToken}` };
    if (credential.accountId) headers["chatgpt-account-id"] = credential.accountId;
    return headers;
  },
};

export const ANTIGRAVITY_INFERENCE_ROUTE = "/v1internal:streamGenerateContent";
export const ANTIGRAVITY_INFERENCE_ROUTES: readonly string[] = [
  ANTIGRAVITY_INFERENCE_ROUTE,
  "/v1internal:generateContent",
];

export function isAntigravityInferenceRoute(route: string): boolean {
  return ANTIGRAVITY_INFERENCE_ROUTES.includes(route);
}

/**
 * Antigravity setup and support RPCs are proxied and counted. The dashboard's
 * recent-requests list shows only inference for Antigravity, since calls such
 * as `listExperiments` recur for as long as `agy` runs.
 */
export function backgroundRoute(provider: Provider, route: string): boolean {
  return provider === "antigravity" && !isAntigravityInferenceRoute(route);
}
export const BACKGROUND_ROUTE_SQL = `(provider = 'antigravity' AND route NOT IN (${ANTIGRAVITY_INFERENCE_ROUTES.map(path => `'${path}'`).join(", ")}))`;

const antigravity: ProviderAdapter = {
  provider: "antigravity",
  defaultOrigin: "https://daily-cloudcode-pa.googleapis.com",
  routes: [
    "loadCodeAssist",
    "fetchAdminControls",
    "fetchAvailableModels",
    "fetchUserInfo",
    "listExperiments",
    "retrieveUserQuotaSummary",
    "countTokens",
    "fetchFromTrawlerCache",
    "checkUrlAntivirus",
    "checkUrlDenylist",
    "searchSnippets",
    "lookupMedia",
    "retrieveUserQuota",
    "getCodeAssistGlobalUserSetting",
    "listModelConfigs",
    "fetchCodeCustomizationState",
  ].map((rpc) => `/v1internal:${rpc}`).concat(ANTIGRAVITY_INFERENCE_ROUTES)
    .map((path) => ({ method: "POST", path, upstreamPath: path })),
  forwardHeader: (name) => ["content-type", "content-encoding", "accept", "user-agent", "x-goog-api-client"].includes(name),
  upstreamHeaders: (credential) => ({ authorization: `Bearer ${credential.accessToken}` }),
};

export const ADAPTERS: Record<Provider, ProviderAdapter> = { claude, codex, antigravity };

/**
 * How a request on each provider's route may present the binding token.
 * Antigravity's route takes a bearer like the others, but `agy` cannot be
 * handed the token: it also sends its stored login to Google. An integration
 * fronts that route with a loopback listener that holds the token.
 */
const TRANSPORT_AUTH: Record<Provider, BindingTransport["authMethods"]> = {
  claude: ["bearer", "aar-gateway-header"],
  codex: ["bearer"],
  antigravity: ["bearer"],
};

/** The transport a binding for this provider advertises, built from its registered routes. */
export function bindingTransport(provider: Provider): BindingTransport {
  const basePath = `/${provider}`;
  const catalog = ADAPTERS[provider].routes.find((route) => route.method === "GET" && route.path.endsWith("/models"));
  const websocket = ADAPTERS[provider].routes.some((route) => route.websocket === true);
  return {
    kind: "http-gateway-v1",
    basePath,
    authMethods: [...TRANSPORT_AUTH[provider]],
    ...(catalog ? { modelCatalogPath: basePath + catalog.path } : {}),
    ...(websocket ? { supportsWebsockets: true } : {}),
  };
}

/** Response headers never relayed to clients. */
const RESPONSE_HEADER_DENYLIST = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authenticate",
  "proxy-connection",
  "set-cookie",
  "location",
  "alt-svc",
  "trailer",
  "te",
]);

export function relayableResponseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || RESPONSE_HEADER_DENYLIST.has(name)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Validates an upstream origin override. Only https, or plain http to a
 * loopback address (local mock upstreams), and only a bare origin.
 */
export function parseUpstreamOrigin(value: string): URL {
  const url = new URL(value);
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("upstream override must be a bare origin");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("upstream override must use https unless it is loopback");
  }
  return url;
}

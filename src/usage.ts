// Passive usage extraction from relayed provider responses. The tap sees a
// copy of bytes already flowing to the client; it never alters, delays or
// buffers the relayed stream. Only numbers and the model name leave this
// module: prompt and response content is discarded as it is parsed.

import { StringDecoder } from "node:string_decoder";
import { inspectCodexResponseModel, inspectOversizedError, inspectTopLevelType, validModel } from "./inspect.ts";
import { ANTIGRAVITY_INFERENCE_ROUTE } from "./providers.ts";
import type { Provider } from "./types.ts";

export interface UsageFigures {
  /** Input not served from cache. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** Output, including reasoning where the provider counts it as output. */
  output: number;
  /** Reasoning output; a subset of output. */
  reasoning: number;
  /** One-hour cache writes; a subset of cacheWrite, the rest are five-minute writes. */
  cacheWrite1h: number;
  /** Server-side web searches the provider bills per request. */
  webSearches: number;
}

export const USAGE_FIELDS = ["input", "cacheRead", "cacheWrite", "output", "reasoning", "cacheWrite1h", "webSearches"] as const;
export const zeroUsage = (): UsageFigures => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, cacheWrite1h: 0, webSearches: 0 });

/**
 * Per-request pricing context reported beside the counts. `cacheSplit` is
 * true once the provider broke cache writes into five-minute and one-hour.
 */
export interface UsageAttributes {
  cacheSplit?: boolean;
  /** Anthropic `usage.speed`: "fast" or "standard". */
  speed?: string;
  /** Anthropic `usage.inference_geo`, e.g. "global" or "us". */
  inferenceGeo?: string;
  /** OpenAI `service_tier`, e.g. "default", "priority", "flex". */
  serviceTier?: string;
}

/** Coarse live estimate for streamed output; replaced by provider figures. */
export const CHARS_PER_TOKEN = 4;
/** Largest event parsed whole; larger events keep a bounded head and tail. */
export const MAX_EVENT_CHARS = 1024 * 1024;
const TAIL_CHARS = 64 * 1024;
const HEAD_CHARS = 8 * 1024;

export interface UsageSink {
  model(model: string): void;
  /** Pricing context; fields arrive as the provider reports them. */
  attributes?(values: UsageAttributes): void;
  /** Change since the previous call; output may be negative when a provider figure corrects the estimate. */
  delta(change: UsageFigures): void;
}

/**
 * Per-request accounting. Provider-reported figures are authoritative. While
 * a response streams, output follows a characters-per-token estimate; the
 * final provider figure then replaces it, so completed totals are exact.
 */
export class UsageAccumulator {
  readonly reported = zeroUsage();
  readonly recorded = zeroUsage();
  estimateChars = 0;
  /** True once the provider reported its final output count. */
  final = false;
  report(values: Partial<UsageFigures>, final: boolean): UsageFigures {
    for (const field of USAGE_FIELDS) {
      const value = values[field];
      if (value !== undefined && Number.isFinite(value) && value >= 0) this.reported[field] = Math.round(value);
    }
    if (final) this.final = true;
    return this.settle();
  }
  text(chars: number): UsageFigures {
    if (this.final) return zeroUsage();
    this.estimateChars += chars;
    return this.settle();
  }
  get estimatedOutput(): number { return Math.round(this.estimateChars / CHARS_PER_TOKEN); }
  /** True when output includes an estimate that no provider figure replaced. */
  get estimated(): boolean { return !this.final && this.recorded.output > this.reported.output; }
  private settle(): UsageFigures {
    const target = { ...this.reported, output: this.final ? this.reported.output : Math.max(this.reported.output, this.estimatedOutput) };
    const change = zeroUsage();
    for (const field of USAGE_FIELDS) {
      change[field] = target[field] - this.recorded[field];
      this.recorded[field] = target[field];
    }
    return change;
  }
}

const isZero = (u: UsageFigures) => USAGE_FIELDS.every(f => u[f] === 0);
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const obj = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;

/**
 * Claude reports input excluding cache; cache reads and writes are separate.
 * `message_start` also splits cache writes by duration; `message_delta`
 * repeats the totals without the split, so an absent split keeps the last one.
 */
export function claudeUsage(raw: unknown): Partial<UsageFigures> | undefined {
  const usage = obj(raw);
  if (!usage) return undefined;
  const values: Partial<UsageFigures> = {};
  const input = num(usage.input_tokens), read = num(usage.cache_read_input_tokens), write = num(usage.cache_creation_input_tokens), output = num(usage.output_tokens);
  const hour = num(obj(usage.cache_creation)?.ephemeral_1h_input_tokens), searches = num(obj(usage.server_tool_use)?.web_search_requests);
  if (input !== undefined) values.input = input;
  if (read !== undefined) values.cacheRead = read;
  if (write !== undefined) values.cacheWrite = write;
  if (output !== undefined) values.output = output;
  if (hour !== undefined) values.cacheWrite1h = hour;
  if (searches !== undefined) values.webSearches = searches;
  return values;
}

const label = (value: unknown): string | undefined => {
  const text = str(value);
  return text && /^[A-Za-z0-9_.-]{1,32}$/.test(text) ? text : undefined;
};

export function claudeAttributes(raw: unknown): UsageAttributes | undefined {
  const usage = obj(raw);
  if (!usage) return undefined;
  const values: UsageAttributes = {};
  if (obj(usage.cache_creation)) values.cacheSplit = true;
  const speed = label(usage.speed), geo = label(usage.inference_geo);
  if (speed) values.speed = speed;
  if (geo) values.inferenceGeo = geo;
  return values;
}

export function codexAttributes(raw: unknown): UsageAttributes | undefined {
  const tier = label(obj(raw)?.service_tier);
  return tier ? { serviceTier: tier } : undefined;
}

/** Responses API input includes cached tokens, and output includes reasoning. */
export function codexUsage(raw: unknown): Partial<UsageFigures> | undefined {
  const usage = obj(raw);
  if (!usage) return undefined;
  const values: Partial<UsageFigures> = {};
  const input = num(usage.input_tokens), cached = num(obj(usage.input_tokens_details)?.cached_tokens) ?? 0;
  const output = num(usage.output_tokens), reasoning = num(obj(usage.output_tokens_details)?.reasoning_tokens);
  if (input !== undefined) { values.input = Math.max(0, input - cached); values.cacheRead = Math.min(cached, input); }
  if (output !== undefined) values.output = output;
  if (reasoning !== undefined) values.reasoning = reasoning;
  return values;
}

/** Google reports cached input within prompt tokens and thoughts separately from candidates. */
function antigravityUsage(raw: unknown): Partial<UsageFigures> | undefined {
  const usage = obj(raw);
  if (!usage) return undefined;
  const values: Partial<UsageFigures> = {};
  const prompt = num(usage.promptTokenCount), cacheRead = num(usage.cachedContentTokenCount) ?? 0;
  const candidates = num(usage.candidatesTokenCount), thoughts = num(usage.thoughtsTokenCount);
  if (prompt !== undefined) {
    values.input = Math.max(0, prompt - cacheRead);
    values.cacheRead = Math.min(cacheRead, prompt);
  }
  if (candidates !== undefined || thoughts !== undefined) values.output = (candidates ?? 0) + (thoughts ?? 0);
  if (thoughts !== undefined) values.reasoning = thoughts;
  return Object.keys(values).length ? values : undefined;
}

/**
 * Finds the last `"usage": { … }` object in a bounded tail of an oversized
 * event. Codex's final event carries the whole response object, and its usage
 * sits at the end, so the tail is enough without buffering the output.
 */
export function usageFromTail(text: string, key: "usage" | "usageMetadata" = "usage"): unknown {
  const marker = JSON.stringify(key);
  for (let at = text.lastIndexOf(marker); at >= 0; at = at > 0 ? text.lastIndexOf(marker, at - 1) : -1) {
    const open = text.indexOf("{", at + marker.length);
    if (open < 0 || !/^\s*:\s*$/.test(text.slice(at + marker.length, open))) continue;
    let depth = 0, inString = false;
    for (let i = open; i < text.length; i++) {
      const c = text[i];
      if (inString) { if (c === "\\") i++; else if (c === '"') inString = false; continue; }
      if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try { return JSON.parse(text.slice(open, i + 1)); } catch { break; }
      }
    }
  }
  return undefined;
}

/** Routes whose responses carry inference usage. */
export function tapsUsage(provider: Provider, route: string): boolean {
  if (provider === "antigravity") return route === ANTIGRAVITY_INFERENCE_ROUTE;
  return provider === "claude" ? route === "/v1/messages" : route === "/responses" || route === "/responses/compact";
}

/**
 * Incremental SSE/JSON reader. Splits events across arbitrary chunk
 * boundaries, parses only what usage needs and bounds memory per event.
 */
export class UsageTap {
  private readonly provider: Provider;
  private readonly sink: UsageSink;
  readonly accumulator = new UsageAccumulator();
  private readonly decoder = new StringDecoder("utf8");
  /** `true` = SSE, `false` = JSON, `undefined` = auto-detect from first non-whitespace/non-BOM char. */
  private sse: boolean | undefined;
  private atStart = true;
  private skipLineFeed = false;
  private line = "";
  private data = "";
  private dataChars = 0;
  private head = "";
  private tail = "";
  private overflow = false;
  private dataLines = 0;
  private done = false;
  private lastEventType: string | undefined;
  /** HTTP-equivalent error status parsed from the most recent `error` / `response.failed` event, when present. */
  lastEventStatus: number | undefined;
  /** Retry-After seconds parsed from the most recent `error` / `response.failed` event, when present. */
  lastEventRetryAfter: string | undefined;
  constructor(provider: Provider, contentType: string | undefined, sink: UsageSink) {
    this.provider = provider;
    this.sink = sink;
    const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType === "text/event-stream") this.sse = true;
    else if (mediaType === "application/json" || /^application\/[!#$%&'*+.^_`|~0-9a-z-]+\+json$/.test(mediaType ?? "")) this.sse = false;
  }
  push(chunk: Buffer): void {
    if (this.done) return;
    this.feed(this.decoder.write(chunk));
  }
  end(): void {
    if (this.done) return;
    this.finishEvent();
    this.done = true;
  }
  /**
   * Dispatches one completed JSON message (such as a single WebSocket text
   * frame) without closing the accumulator, returning the parsed event `type`
   * when present.
   */
  flushEvent(): string | undefined {
    if (this.done) return undefined;
    this.lastEventType = undefined;
    this.lastEventStatus = undefined;
    this.lastEventRetryAfter = undefined;
    this.finishEvent();
    return this.lastEventType;
  }
  private finishEvent(): void {
    this.feed(this.decoder.end());
    if (this.sse === true && (this.line || this.lineIsData !== undefined)) this.feedLine("", true);
    this.dispatch();
  }
  private feed(text: string): void {
    if (!text) return;
    if (this.atStart) {
      this.atStart = false;
      if (text[0] === "\ufeff") text = text.slice(1);
    }
    if (this.sse === undefined) {
      let i = 0;
      while (i < text.length) {
        const char = text[i];
        // Skip leading JSON whitespace without buffering. In SSE, indentation
        // makes the whole line an unknown field; preserve that across chunks.
        if (char === " " || char === "\t") this.lineIsData = false;
        else if (char === "\r" || char === "\n") this.lineIsData = undefined;
        else break;
        i++;
      }
      if (i >= text.length) return;
      const first = text[i];
      // An unlabeled markup error page can contain literal SSE examples.
      if (first === "<") { this.done = true; return; }
      this.sse = first !== "{" && first !== "[";
      text = text.slice(i);
    }
    if (!this.sse) { this.append(text); return; }
    if (!text) return;
    let start = this.skipLineFeed && text[0] === "\n" ? 1 : 0;
    this.skipLineFeed = false;
    const breaks = /\r\n?|\n/g;
    breaks.lastIndex = start;
    for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
      const i = match.index;
      this.feedLine(text.slice(start, i), true);
      start = breaks.lastIndex;
      this.skipLineFeed = start === text.length && match[0] === "\r";
    }
    if (start < text.length) this.feedLine(text.slice(start), false);
  }
  /** Lines can be huge; only the data field accumulates, under the event bound. */
  private lineIsData: boolean | undefined;
  private feedLine(part: string, complete: boolean): void {
    if (this.lineIsData === undefined) {
      // Keep only enough to identify the field and its optional space, even
      // when the chunk ends immediately after the colon.
      const take = Math.min(part.length, 6 - this.line.length);
      this.line += part.slice(0, take);
      if (this.line.length < 6 && !complete) return;
      const prefix = this.line;
      this.line = "";
      if (!prefix) { this.dispatch(); return; }
      this.lineIsData = prefix === "data" || prefix.startsWith("data:");
      if (this.lineIsData) {
        if (this.dataLines++) this.append("\n");
        this.append(prefix.slice(prefix[5] === " " ? 6 : 5));
        this.append(part.slice(take));
      }
    } else if (this.lineIsData) this.append(part);
    if (complete) this.lineIsData = undefined;
  }
  private append(text: string): void {
    if (!text) return;
    this.dataChars += text.length;
    if (!this.overflow && this.dataChars > MAX_EVENT_CHARS) {
      this.overflow = true;
      this.head = this.data.length >= HEAD_CHARS
        ? this.data.slice(0, HEAD_CHARS)
        : this.data + text.slice(0, HEAD_CHARS - this.data.length);
      this.tail = (this.data.slice(-TAIL_CHARS) + text).slice(-TAIL_CHARS);
      this.data = "";
      return;
    }
    if (this.overflow) this.tail = (this.tail + text).slice(-TAIL_CHARS);
    else this.data += text;
  }
  private dispatch(): void {
    const overflow = this.overflow, data = this.data, head = this.head, tail = this.tail;
    this.data = this.head = this.tail = "";
    this.dataChars = this.dataLines = 0;
    this.overflow = false;
    if (!overflow && !data) return;
    try {
      if (overflow) this.oversized(head, tail);
      else this.event(JSON.parse(data));
    } catch { /* Unknown or malformed events are ignored. */ }
  }
  private emit(change: UsageFigures): void { if (!isZero(change)) this.sink.delta(change); }
  private attributes(values: UsageAttributes | undefined): void {
    if (values && Object.keys(values).length) this.sink.attributes?.(values);
  }
  private report(values: Partial<UsageFigures> | undefined, final: boolean): void {
    if (!values) return;
    const newlyFinal = final && !this.accumulator.final;
    const change = this.accumulator.report(values, final);
    if (newlyFinal || !isZero(change)) this.sink.delta(change);
  }
  private model(value: unknown): void {
    const model = validModel(value);
    if (model) this.sink.model(model);
  }
  private oversized(head: string, tail: string): void {
    if (!head.trimStart().startsWith("{") || !tail.trimEnd().endsWith("}")) return;
    if (this.provider === "antigravity") {
      const usage = antigravityUsage(usageFromTail(tail, "usageMetadata"));
      this.report(usage, usage?.output !== undefined);
      return;
    }
    const type = inspectTopLevelType(head, tail);
    this.lastEventType = type;
    if (type === "error" || type === "response.failed") {
      const err = inspectOversizedError(head, tail);
      if (err.status !== undefined) this.lastEventStatus = err.status;
      if (err.retryAfter !== undefined) this.lastEventRetryAfter = err.retryAfter;
    }
    const usage = usageFromTail(tail);
    if (this.provider === "claude") {
      this.attributes(claudeAttributes(usage));
      this.report(claudeUsage(usage), type === "message_delta" || type === "message");
    } else {
      const wrapped = type === "response.created" || type === "response.in_progress" || (type !== undefined && FINAL_CODEX.has(type));
      if (wrapped || !type || type === "response") this.model(inspectCodexResponseModel(head, tail, wrapped));
      this.report(codexUsage(usage), type !== undefined && type.startsWith("response.") ? FINAL_CODEX.has(type) : true);
    }
  }
  private event(value: unknown): void {
    const event = obj(value);
    if (!event) return;
    if (this.provider === "antigravity") {
      const response = obj(event.response) ?? event;
      this.model(response.modelVersion);
      const usage = antigravityUsage(response.usageMetadata);
      this.report(usage, usage?.output !== undefined);
      return;
    }
    const type = str(event.type);
    this.lastEventType = type;
    if (type === "error" || type === "response.failed") {
      const errObj = obj(event.error) ?? obj(obj(event.response)?.error);
      const statusRaw = num(event.status) ?? num(errObj?.status) ?? num(obj(event.response)?.status_code);
      const code = str(errObj?.code) ?? str(errObj?.type) ?? str(event.code);
      if (statusRaw !== undefined && statusRaw >= 400 && statusRaw < 600) {
        this.lastEventStatus = Math.trunc(statusRaw);
      } else if (code && /rate_limit|too_many_requests|usage_limit/i.test(code)) {
        this.lastEventStatus = 429;
      }
      const retryRaw = event.retry_after ?? errObj?.retry_after;
      if (typeof retryRaw === "number" && Number.isFinite(retryRaw) && retryRaw > 0) {
        this.lastEventRetryAfter = String(Math.ceil(retryRaw));
      } else if (typeof retryRaw === "string" && /^\d+$/.test(retryRaw.trim())) {
        this.lastEventRetryAfter = retryRaw.trim();
      }
    }
    if (this.provider === "claude") {
      if (type === "message_start") {
        const message = obj(event.message);
        this.model(message?.model);
        // message_start's output count is a placeholder, not the final figure.
        this.attributes(claudeAttributes(message?.usage));
        this.report(claudeUsage(message?.usage), false);
      } else if (type === "content_block_delta") {
        const delta = obj(event.delta);
        const text = str(delta?.text) ?? str(delta?.thinking) ?? str(delta?.partial_json);
        if (text) this.emit(this.accumulator.text(text.length));
      } else if (type === "message_delta") { this.attributes(claudeAttributes(event.usage)); this.report(claudeUsage(event.usage), true); }
      else if (type === "message" || (!type && event.usage)) { this.model(event.model); this.attributes(claudeAttributes(event.usage)); this.report(claudeUsage(event.usage), true); }
      return;
    }
    if (type === "response.created" || type === "response.in_progress") this.model(obj(event.response)?.model);
    else if (type && FINAL_CODEX.has(type)) { const response = obj(event.response); this.model(response?.model); this.attributes(codexAttributes(response)); this.report(codexUsage(response?.usage), true); }
    else if (type && type.endsWith(".delta")) { const delta = str(event.delta); if (delta) this.emit(this.accumulator.text(delta.length)); }
    else if (!type || type === "response") {
      // Non-streaming JSON: a response object, possibly wrapped.
      const response = obj(event.response) ?? event;
      this.model(response.model);
      this.attributes(codexAttributes(response));
      this.report(codexUsage(response.usage), true);
    }
  }
}

const FINAL_CODEX = new Set(["response.completed", "response.failed", "response.incomplete"]);

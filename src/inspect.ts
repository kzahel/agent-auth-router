// Bounded, allocation-light metadata extraction from request bodies and Codex
// metadata headers. Only allowlisted fields (model, cyber access program,
// session id) leave this module; prompt and image content is skipped in place
// without converting multi-megabyte bodies into strings or parsed object graphs.

import type { IncomingHttpHeaders } from "node:http";

/** Bodies up to this size use standard JSON.parse; larger bodies scan top-level keys on the Buffer. */
export const FULL_JSON_INSPECT_MAX_BYTES = 256 * 1024;
/** Upper bound on decoded bytes when inspecting a client-compressed request body. */
export const MAX_INSPECT_DECODE_BYTES = 64 * 1024 * 1024;

const MAX_HEADER_JSON_BYTES = 8 * 1024;
const MAX_KEY_RAW_BYTES = 128;
const MAX_TYPE_VALUE_BYTES = 512;
const MAX_MODEL_VALUE_BYTES = 2048;
const MAX_ACCESS_PROGRAMS_BYTES = 4096;
const VALID_CYBER_PROGRAMS = new Set(["standard", "daybreak_blue", "daybreak_red"]);
const SESSION_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export interface RequestMetadata {
  model?: string;
  cyberAccess?: { model: string; program: string };
}

export function validModel(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/\p{Cc}/u.test(value) ? value : undefined;
}

function validCyberProgram(value: unknown): string | undefined {
  return typeof value === "string" && VALID_CYBER_PROGRAMS.has(value) ? value : undefined;
}

function validEventType(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
}

/** Extracts allowlisted top-level metadata (`model`, `access_programs.cyber`) from a JSON request body. */
export function inspectRequestMetadata(body: Buffer): RequestMetadata {
  if (body.length === 0) return {};
  if (body.length <= FULL_JSON_INSPECT_MAX_BYTES) {
    try {
      const value = JSON.parse(body.toString("utf8")) as { model?: unknown; access_programs?: { cyber?: unknown } } | null;
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      const model = validModel(value.model);
      const program = validCyberProgram(value.access_programs?.cyber);
      return { ...(model ? { model } : {}), ...(model && program ? { cyberAccess: { model, program } } : {}) };
    } catch { return {}; }
  }
  const found = scanTopLevelForward(body);
  return {
    ...(found.model ? { model: found.model } : {}),
    ...(found.model && found.program ? { cyberAccess: { model: found.model, program: found.program } } : {}),
  };
}

/**
 * Extracts top-level `type`, `model`, and `access_programs.cyber` from a bounded
 * head+tail pair (used for streaming WebSocket frames and oversized events whose
 * middle may hold megabytes of base64 or output text). Never matches nested keys.
 */
export function inspectFramedMetadata(head: string, tail: string): RequestMetadata & { type?: string } {
  const full = tail ? undefined : head;
  if (full !== undefined) {
    try {
      const value = JSON.parse(full) as { type?: unknown; model?: unknown; access_programs?: { cyber?: unknown } } | null;
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      const type = validEventType(value.type);
      const model = validModel(value.model);
      const program = validCyberProgram(value.access_programs?.cyber);
      return {
        ...(type ? { type } : {}),
        ...(model ? { model } : {}),
        ...(model && program ? { cyberAccess: { model, program } } : {}),
      };
    } catch { /* fall through to top-level head/tail scan */ }
  }
  const fromHead = head ? scanTopLevelForward(Buffer.from(head, "utf8")) : {};
  const fromTail = tail ? scanTopLevelBackward(Buffer.from(tail, "utf8")) : {};
  // Tail entries appear later in the JSON object, so they fill in or supersede head entries (including null/invalid clears).
  const type = fromTail.hasType ? fromTail.type : fromHead.type;
  const model = fromTail.hasModel ? fromTail.model : fromHead.model;
  const program = fromTail.hasProgram ? fromTail.program : fromHead.program;
  return {
    ...(type ? { type } : {}),
    ...(model ? { model } : {}),
    ...(model && program ? { cyberAccess: { model, program } } : {}),
  };
}

/** Extracts top-level `"type"` from a truncated prefix (head) or suffix (tail) of a JSON object. */
export function inspectTopLevelType(head: string, tail = ""): string | undefined {
  const fromTail = tail ? scanTopLevelBackward(Buffer.from(tail, "utf8")) : undefined;
  if (fromTail?.hasType) return fromTail.type;
  return head ? scanTopLevelForward(Buffer.from(head, "utf8")).type : undefined;
}

/** Reads the model from visible response fields without searching generated output. */
export function inspectCodexResponseModel(head: string, tail: string, wrappedOnly: boolean): string | undefined {
  const prefix = Buffer.from(head, "utf8"), suffix = Buffer.from(tail, "utf8");
  const topHead: ScannedFields = {}, topTail: ScannedFields = {};
  let wrapped: ScannedFields | undefined;
  const readWrapped = (buf: Buffer, start: number, end = buf.length) => {
    wrapped = buf[start] === 0x7b ? scanTopLevelForward(buf.subarray(start, end)) : undefined;
  };
  walkObjectForward(prefix, 0, (key, start, end) => {
    if (key === "model") recordField(topHead, key, prefix, start, end, true);
    else if (key === "response") readWrapped(prefix, start, end);
  }, (key, start) => {
    if (key === "response") readWrapped(prefix, start);
  });
  let seenResponse = false;
  walkObjectBackward(suffix, suffix.length - 1, (key, start, end) => {
    if (key === "model") recordField(topTail, key, suffix, start, end, false);
    else if (key === "response" && !seenResponse) {
      seenResponse = true;
      readWrapped(suffix, start, end);
    }
  });
  if (wrapped || wrappedOnly) return wrapped?.model;
  return topTail.hasModel ? topTail.model : topHead.model;
}

export interface EventErrorMetadata {
  status?: number;
  retryAfter?: string;
}

/**
 * Extracts HTTP-equivalent `status` and `retryAfter` strictly from top-level
 * event fields, `"error"`, or `"response"` / `"response.error"` in a bounded
 * head+tail pair of an oversized event. Never matches nested payload decoys.
 */
export function inspectOversizedError(head: string, tail: string): EventErrorMetadata {
  const headBuf = head ? Buffer.from(head, "utf8") : Buffer.alloc(0);
  const tailBuf = tail ? Buffer.from(tail, "utf8") : Buffer.alloc(0);
  const headTop = scanEventErrorForward(headBuf);
  const tailTop = scanEventErrorBackward(tailBuf, headTop.truncatedTopKey, headTop.truncatedResponseKey);

  const statusRaw = tailTop.hasStatus ? tailTop.status : headTop.status;
  const topCode = tailTop.hasCode ? tailTop.code : headTop.code;
  const topRetry = tailTop.hasRetryAfter ? tailTop.retryAfter : headTop.retryAfter;

  const mergedError = tailTop.hasError
    ? tailTop.error
    : tailTop.truncatedError
      ? mergeErrorFields(headTop.error, tailTop.truncatedError)
      : headTop.error;

  const mergedResponse = tailTop.hasResponse
    ? tailTop.response
    : tailTop.truncatedResponse
      ? mergeResponseFields(headTop.response, tailTop.truncatedResponse)
      : headTop.response;

  const errObj = mergedError ?? mergedResponse?.error;
  const effectiveStatus = statusRaw ?? errObj?.status ?? mergedResponse?.statusCode;
  const code = errObj?.code ?? errObj?.type ?? topCode;
  let status: number | undefined;
  if (effectiveStatus !== undefined && effectiveStatus >= 400 && effectiveStatus < 600) {
    status = Math.trunc(effectiveStatus);
  } else if (code && /rate_limit|too_many_requests|usage_limit/i.test(code)) {
    status = 429;
  }
  const retryAfter = topRetry ?? errObj?.retryAfter;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

function parseTurnMetadataHeader(headers: IncomingHttpHeaders): Record<string, unknown> | undefined {
  const raw = headers["x-codex-turn-metadata"];
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_HEADER_JSON_BYTES) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch { return undefined; }
}

export function turnMetadataModel(headers: IncomingHttpHeaders): string | undefined {
  return validModel(parseTurnMetadataHeader(headers)?.model);
}

export function turnMetadataSessionId(headers: IncomingHttpHeaders): string | undefined {
  const sid = parseTurnMetadataHeader(headers)?.session_id;
  return typeof sid === "string" && SESSION_ID.test(sid) ? sid : undefined;
}

// --- Zero-allocation top-level JSON Buffer scanner ---

function skipWs(buf: Buffer, pos: number): number {
  while (pos < buf.length) {
    const b = buf[pos]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) pos++;
    else break;
  }
  return pos;
}

/** Starting at an opening `"` (`0x22`), returns the index immediately after its closing `"`, or -1. */
function skipString(buf: Buffer, start: number): number {
  let pos = start + 1;
  while (pos < buf.length) {
    const quote = buf.indexOf(0x22, pos);
    if (quote < 0) return -1;
    let slashes = 0;
    for (let i = quote - 1; i > start && buf[i] === 0x5c; i--) slashes++;
    if ((slashes & 1) === 0) return quote + 1;
    pos = quote + 1;
  }
  return -1;
}

/** Starting at any JSON value, returns the index immediately after the value, or -1 if malformed. */
function skipValue(buf: Buffer, start: number): number {
  const pos = skipWs(buf, start);
  if (pos >= buf.length) return -1;
  const first = buf[pos]!;
  if (first === 0x22) return skipString(buf, pos);
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let i = pos;
    while (i < buf.length) {
      const b = buf[i]!;
      if (b === 0x22) {
        const end = skipString(buf, i);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (b === 0x7b || b === 0x5b) depth++;
      else if (b === 0x7d || b === 0x5d) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  // Primitive (number, true, false, null): stop at delimiter or whitespace.
  let i = pos;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0x2c || b === 0x7d || b === 0x5d || b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) break;
    i++;
  }
  return i > pos ? i : -1;
}

function skipWsBackward(buf: Buffer, pos: number): number {
  while (pos >= 0) {
    const b = buf[pos]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) pos--;
    else break;
  }
  return pos;
}

/** Starting at a closing `"` (`0x22`), returns the index of its matching opening `"`, or -1. */
function skipStringBackward(buf: Buffer, closeQuote: number): number {
  let pos = closeQuote - 1;
  while (pos >= 0) {
    if (buf[pos] === 0x22) {
      let slashes = 0;
      for (let i = pos - 1; i >= 0 && buf[i] === 0x5c; i--) slashes++;
      if ((slashes & 1) === 0) return pos;
    }
    pos--;
  }
  return -1;
}

/** Starting at the last byte of any JSON value, returns the index of its first byte, or -1. */
function skipValueBackward(buf: Buffer, end: number): number {
  if (end < 0) return -1;
  const last = buf[end]!;
  if (last === 0x22) return skipStringBackward(buf, end);
  if (last === 0x7d || last === 0x5d) {
    const stack: number[] = [];
    let i = end;
    while (i >= 0) {
      const b = buf[i]!;
      if (b === 0x22) {
        const start = skipStringBackward(buf, i);
        if (start < 0) return -1;
        i = start - 1;
        continue;
      }
      if (b === 0x7d) stack.push(0x7b);
      else if (b === 0x5d) stack.push(0x5b);
      else if (b === 0x7b || b === 0x5b) {
        if (stack.pop() !== b) return -1;
        if (stack.length === 0) return i;
      }
      i--;
    }
    return -1;
  }
  let i = end;
  while (i >= 0) {
    const b = buf[i]!;
    if (b === 0x3a || b === 0x2c || b === 0x7b || b === 0x5b || b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) break;
    i--;
  }
  return i < end ? i + 1 : -1;
}

/** Decodes a JSON object key `[start, end)` (including quotes), handling escapes and UTF-8. */
function decodeTopLevelKey(buf: Buffer, start: number, end: number): string {
  const innerLen = end - start - 2;
  if (innerLen <= 0 || innerLen > MAX_KEY_RAW_BYTES) return "";
  let needsParse = false;
  for (let i = start + 1; i < end - 1; i++) {
    const b = buf[i]!;
    if (b === 0x5c || b >= 0x80) { needsParse = true; break; }
  }
  if (!needsParse) return buf.subarray(start + 1, end - 1).toString("utf8");
  try {
    const parsed = JSON.parse(buf.subarray(start, end).toString("utf8"));
    return typeof parsed === "string" ? parsed : "";
  } catch { return ""; }
}

interface ScannedFields {
  type?: string | undefined;
  model?: string | undefined;
  program?: string | undefined;
  hasType?: boolean;
  hasModel?: boolean;
  hasProgram?: boolean;
}

function recordField(target: ScannedFields, key: string, buf: Buffer, valStart: number, valEnd: number, overwrite: boolean): void {
  const valLen = valEnd - valStart;
  if (key === "type") {
    if (!overwrite && target.hasType) return;
    target.hasType = true;
    target.type = undefined;
    if (valLen <= MAX_TYPE_VALUE_BYTES) {
      try {
        target.type = validEventType(JSON.parse(buf.subarray(valStart, valEnd).toString("utf8")));
      } catch { /* invalid value clears earlier value */ }
    }
  } else if (key === "model") {
    if (!overwrite && target.hasModel) return;
    target.hasModel = true;
    target.model = undefined;
    if (valLen <= MAX_MODEL_VALUE_BYTES) {
      try {
        target.model = validModel(JSON.parse(buf.subarray(valStart, valEnd).toString("utf8")));
      } catch { /* invalid value clears earlier value */ }
    }
  } else if (key === "access_programs") {
    if (!overwrite && target.hasProgram) return;
    target.hasProgram = true;
    target.program = undefined;
    if (valLen <= MAX_ACCESS_PROGRAMS_BYTES) {
      try {
        const parsed = JSON.parse(buf.subarray(valStart, valEnd).toString("utf8")) as { cyber?: unknown } | null;
        target.program = validCyberProgram(parsed?.cyber);
      } catch { /* invalid value clears earlier value */ }
    }
  }
}

function walkObjectForward(
  buf: Buffer,
  openPos: number,
  onComplete: (key: string, valStart: number, valEnd: number) => void,
  onTruncated?: (key: string, valStart: number) => void,
): void {
  let pos = skipWs(buf, openPos);
  if (pos >= buf.length || buf[pos] !== 0x7b) return;
  pos++;
  while (pos < buf.length) {
    pos = skipWs(buf, pos);
    if (pos >= buf.length || buf[pos] === 0x7d) break;
    if (buf[pos] !== 0x22) break;
    const keyEnd = skipString(buf, pos);
    if (keyEnd < 0) break;
    const key = decodeTopLevelKey(buf, pos, keyEnd);
    pos = skipWs(buf, keyEnd);
    if (pos >= buf.length || buf[pos] !== 0x3a) break;
    const valStart = skipWs(buf, pos + 1);
    if (valStart >= buf.length) break;
    const valEnd = skipValue(buf, valStart);
    if (valEnd < 0) {
      onTruncated?.(key, valStart);
      break;
    }
    onComplete(key, valStart, valEnd);
    pos = skipWs(buf, valEnd);
    if (pos >= buf.length) break;
    if (buf[pos] === 0x2c) { pos++; continue; }
    break;
  }
}

function walkObjectBackward(
  buf: Buffer,
  closePos: number,
  onComplete: (key: string, valStart: number, valEnd: number) => void,
  onTruncated?: (valEndBytePos: number) => void,
): void {
  let pos = skipWsBackward(buf, closePos);
  if (pos < 0 || buf[pos] !== 0x7d) return;
  pos--;
  while (pos >= 0) {
    pos = skipWsBackward(buf, pos);
    if (pos < 0 || buf[pos] === 0x7b) break;
    const valEnd = pos + 1;
    const valStart = skipValueBackward(buf, pos);
    if (valStart < 0) {
      onTruncated?.(pos);
      break;
    }
    const colonPos = skipWsBackward(buf, valStart - 1);
    if (colonPos < 0 || buf[colonPos] !== 0x3a) break;
    const keyClose = skipWsBackward(buf, colonPos - 1);
    if (keyClose < 0 || buf[keyClose] !== 0x22) break;
    const keyStart = skipStringBackward(buf, keyClose);
    if (keyStart < 0) break;
    const sepPos = skipWsBackward(buf, keyStart - 1);
    if (sepPos < 0 || (buf[sepPos] !== 0x2c && buf[sepPos] !== 0x7b)) break;

    const key = decodeTopLevelKey(buf, keyStart, keyClose + 1);
    onComplete(key, valStart, valEnd);

    if (buf[sepPos] === 0x2c) { pos = sepPos - 1; continue; }
    break;
  }
}

function scanTopLevelForward(buf: Buffer): ScannedFields {
  const out: ScannedFields = {};
  walkObjectForward(buf, 0, (key, valStart, valEnd) => {
    if (key === "type" || key === "model" || key === "access_programs") {
      recordField(out, key, buf, valStart, valEnd, true);
    }
  });
  return out;
}

function scanTopLevelBackward(buf: Buffer): ScannedFields {
  const out: ScannedFields = {};
  walkObjectBackward(buf, buf.length - 1, (key, valStart, valEnd) => {
    if (key === "type" || key === "model" || key === "access_programs") {
      recordField(out, key, buf, valStart, valEnd, false);
    }
  });
  return out;
}

// --- Structured oversized error/response.failed top-level scanner ---

interface ErrorObjFields {
  status?: number | undefined;
  code?: string | undefined;
  type?: string | undefined;
  retryAfter?: string | undefined;
  hasStatus?: boolean;
  hasCode?: boolean;
  hasType?: boolean;
  hasRetryAfter?: boolean;
}

interface ResponseObjFields {
  statusCode?: number | undefined;
  error?: ErrorObjFields | undefined;
  truncatedError?: ErrorObjFields | undefined;
  hasStatusCode?: boolean;
  hasError?: boolean;
  truncatedResponseKey?: "error" | undefined;
}

interface TopEventErrorFields {
  status?: number | undefined;
  code?: string | undefined;
  retryAfter?: string | undefined;
  error?: ErrorObjFields | undefined;
  response?: ResponseObjFields | undefined;
  truncatedError?: ErrorObjFields | undefined;
  truncatedResponse?: ResponseObjFields | undefined;
  hasStatus?: boolean;
  hasCode?: boolean;
  hasRetryAfter?: boolean;
  hasError?: boolean;
  hasResponse?: boolean;
  truncatedTopKey?: "error" | "response" | undefined;
  truncatedResponseKey?: "error" | undefined;
}

function parseFiniteNonNegativeNumber(buf: Buffer, valStart: number, valEnd: number): number | undefined {
  if (valEnd - valStart > 64) return undefined;
  try {
    const v = JSON.parse(buf.subarray(valStart, valEnd).toString("utf8"));
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  } catch { return undefined; }
}

function parseShortString(buf: Buffer, valStart: number, valEnd: number): string | undefined {
  if (valEnd - valStart > MAX_TYPE_VALUE_BYTES) return undefined;
  try {
    const v = JSON.parse(buf.subarray(valStart, valEnd).toString("utf8"));
    return typeof v === "string" ? v : undefined;
  } catch { return undefined; }
}

function parseRetryAfterValue(buf: Buffer, valStart: number, valEnd: number): string | undefined {
  if (valEnd - valStart > 64) return undefined;
  try {
    const v = JSON.parse(buf.subarray(valStart, valEnd).toString("utf8"));
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return String(Math.ceil(v));
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return v.trim();
  } catch { /* ignore */ }
  return undefined;
}

function recordErrorObjField(target: ErrorObjFields, key: string, buf: Buffer, valStart: number, valEnd: number, overwrite: boolean): void {
  if (key === "status") {
    if (!overwrite && target.hasStatus) return;
    target.hasStatus = true;
    target.status = parseFiniteNonNegativeNumber(buf, valStart, valEnd);
  } else if (key === "code") {
    if (!overwrite && target.hasCode) return;
    target.hasCode = true;
    target.code = parseShortString(buf, valStart, valEnd);
  } else if (key === "type") {
    if (!overwrite && target.hasType) return;
    target.hasType = true;
    target.type = parseShortString(buf, valStart, valEnd);
  } else if (key === "retry_after") {
    if (!overwrite && target.hasRetryAfter) return;
    target.hasRetryAfter = true;
    target.retryAfter = parseRetryAfterValue(buf, valStart, valEnd);
  }
}

function scanErrorObjForward(buf: Buffer, openPos: number): ErrorObjFields {
  const out: ErrorObjFields = {};
  walkObjectForward(buf, openPos, (key, valStart, valEnd) => {
    recordErrorObjField(out, key, buf, valStart, valEnd, true);
  });
  return out;
}

function scanErrorObjBackward(buf: Buffer, closePos: number): ErrorObjFields {
  const out: ErrorObjFields = {};
  walkObjectBackward(buf, closePos, (key, valStart, valEnd) => {
    recordErrorObjField(out, key, buf, valStart, valEnd, false);
  });
  return out;
}

function mergeErrorFields(head: ErrorObjFields | undefined, tail: ErrorObjFields | undefined): ErrorObjFields {
  const h = head ?? {};
  const t = tail ?? {};
  return {
    status: t.hasStatus ? t.status : h.status,
    code: t.hasCode ? t.code : h.code,
    type: t.hasType ? t.type : h.type,
    retryAfter: t.hasRetryAfter ? t.retryAfter : h.retryAfter,
    hasStatus: Boolean(h.hasStatus || t.hasStatus),
    hasCode: Boolean(h.hasCode || t.hasCode),
    hasType: Boolean(h.hasType || t.hasType),
    hasRetryAfter: Boolean(h.hasRetryAfter || t.hasRetryAfter),
  };
}

function scanResponseObjForward(buf: Buffer, openPos: number): ResponseObjFields {
  const out: ResponseObjFields = {};
  walkObjectForward(
    buf,
    openPos,
    (key, valStart, valEnd) => {
      if (key === "status_code") {
        out.hasStatusCode = true;
        out.statusCode = parseFiniteNonNegativeNumber(buf, valStart, valEnd);
      } else if (key === "error") {
        out.hasError = true;
        out.error = buf[valStart] === 0x7b ? scanErrorObjForward(buf.subarray(0, valEnd), valStart) : undefined;
      }
    },
    (key, valStart) => {
      if (key === "error" && buf[valStart] === 0x7b) {
        out.hasError = true;
        out.truncatedResponseKey = "error";
        out.error = scanErrorObjForward(buf, valStart);
      }
    },
  );
  return out;
}

function scanResponseObjBackward(buf: Buffer, closePos: number, expectTruncatedError: boolean): ResponseObjFields {
  const out: ResponseObjFields = {};
  walkObjectBackward(
    buf,
    closePos,
    (key, valStart, valEnd) => {
      if (key === "status_code") {
        if (out.hasStatusCode) return;
        out.hasStatusCode = true;
        out.statusCode = parseFiniteNonNegativeNumber(buf, valStart, valEnd);
      } else if (key === "error") {
        if (out.hasError) return;
        out.hasError = true;
        out.error = buf[valStart] === 0x7b ? scanErrorObjForward(buf.subarray(0, valEnd), valStart) : undefined;
      }
    },
    (valEndBytePos) => {
      if (expectTruncatedError && !out.hasError && buf[valEndBytePos] === 0x7d) {
        out.truncatedError = scanErrorObjBackward(buf, valEndBytePos);
      }
    },
  );
  return out;
}

function mergeResponseFields(head: ResponseObjFields | undefined, tail: ResponseObjFields | undefined): ResponseObjFields {
  const h = head ?? {};
  const t = tail ?? {};
  return {
    statusCode: t.hasStatusCode ? t.statusCode : h.statusCode,
    error: t.hasError ? t.error : t.truncatedError ? mergeErrorFields(h.error, t.truncatedError) : h.error,
    hasStatusCode: Boolean(h.hasStatusCode || t.hasStatusCode),
    hasError: Boolean(h.hasError || t.hasError || t.truncatedError),
  };
}

function scanEventErrorForward(buf: Buffer): TopEventErrorFields {
  const out: TopEventErrorFields = {};
  walkObjectForward(
    buf,
    0,
    (key, valStart, valEnd) => {
      if (key === "status") {
        out.hasStatus = true;
        out.status = parseFiniteNonNegativeNumber(buf, valStart, valEnd);
      } else if (key === "code") {
        out.hasCode = true;
        out.code = parseShortString(buf, valStart, valEnd);
      } else if (key === "retry_after") {
        out.hasRetryAfter = true;
        out.retryAfter = parseRetryAfterValue(buf, valStart, valEnd);
      } else if (key === "error") {
        out.hasError = true;
        out.error = buf[valStart] === 0x7b ? scanErrorObjForward(buf.subarray(0, valEnd), valStart) : undefined;
      } else if (key === "response") {
        out.hasResponse = true;
        out.response = buf[valStart] === 0x7b ? scanResponseObjForward(buf.subarray(0, valEnd), valStart) : undefined;
      }
    },
    (key, valStart) => {
      if (key === "error" && buf[valStart] === 0x7b) {
        out.truncatedTopKey = "error";
        out.hasError = true;
        out.error = scanErrorObjForward(buf, valStart);
      } else if (key === "response" && buf[valStart] === 0x7b) {
        out.truncatedTopKey = "response";
        out.hasResponse = true;
        const resp = scanResponseObjForward(buf, valStart);
        out.response = resp;
        out.truncatedResponseKey = resp.truncatedResponseKey;
      }
    },
  );
  return out;
}

function scanEventErrorBackward(
  buf: Buffer,
  truncatedTopKey: "error" | "response" | undefined,
  truncatedResponseKey: "error" | undefined,
): TopEventErrorFields {
  const out: TopEventErrorFields = {};
  walkObjectBackward(
    buf,
    buf.length - 1,
    (key, valStart, valEnd) => {
      if (key === "status") {
        if (out.hasStatus) return;
        out.hasStatus = true;
        out.status = parseFiniteNonNegativeNumber(buf, valStart, valEnd);
      } else if (key === "code") {
        if (out.hasCode) return;
        out.hasCode = true;
        out.code = parseShortString(buf, valStart, valEnd);
      } else if (key === "retry_after") {
        if (out.hasRetryAfter) return;
        out.hasRetryAfter = true;
        out.retryAfter = parseRetryAfterValue(buf, valStart, valEnd);
      } else if (key === "error") {
        if (out.hasError) return;
        out.hasError = true;
        out.error = buf[valStart] === 0x7b ? scanErrorObjForward(buf.subarray(0, valEnd), valStart) : undefined;
      } else if (key === "response") {
        if (out.hasResponse) return;
        out.hasResponse = true;
        out.response = buf[valStart] === 0x7b ? scanResponseObjForward(buf.subarray(0, valEnd), valStart) : undefined;
      }
    },
    (valEndBytePos) => {
      if (truncatedTopKey === "error" && !out.hasError && buf[valEndBytePos] === 0x7d) {
        out.truncatedError = scanErrorObjBackward(buf, valEndBytePos);
      } else if (truncatedTopKey === "response" && !out.hasResponse && buf[valEndBytePos] === 0x7d) {
        out.truncatedResponse = scanResponseObjBackward(buf, valEndBytePos, truncatedResponseKey === "error");
      }
    },
  );
  return out;
}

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
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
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
  // Tail entries appear later in the JSON object, so they fill in or supersede head entries.
  const type = fromTail.type ?? fromHead.type;
  const model = fromTail.model ?? fromHead.model;
  const program = fromTail.program ?? fromHead.program;
  return {
    ...(type ? { type } : {}),
    ...(model ? { model } : {}),
    ...(model && program ? { cyberAccess: { model, program } } : {}),
  };
}

/** Extracts top-level `"type"` from a truncated prefix (head) or suffix (tail) of a JSON object. */
export function inspectTopLevelType(head: string, tail = ""): string | undefined {
  const fromTail = tail ? scanTopLevelBackward(Buffer.from(tail, "utf8")).type : undefined;
  if (fromTail) return fromTail;
  return head ? scanTopLevelForward(Buffer.from(head, "utf8")).type : undefined;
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
  type?: string;
  model?: string;
  program?: string;
}

function recordField(target: ScannedFields, key: string, buf: Buffer, valStart: number, valEnd: number, overwrite: boolean): void {
  const valLen = valEnd - valStart;
  if (key === "type" && valLen <= MAX_TYPE_VALUE_BYTES) {
    if (!overwrite && target.type !== undefined) return;
    try {
      const parsed = validEventType(JSON.parse(buf.subarray(valStart, valEnd).toString("utf8")));
      if (parsed !== undefined) target.type = parsed;
    } catch { /* ignore */ }
  } else if (key === "model" && valLen <= MAX_MODEL_VALUE_BYTES) {
    if (!overwrite && target.model !== undefined) return;
    try {
      const parsed = validModel(JSON.parse(buf.subarray(valStart, valEnd).toString("utf8")));
      if (parsed !== undefined) target.model = parsed;
    } catch { /* ignore */ }
  } else if (key === "access_programs" && valLen <= MAX_ACCESS_PROGRAMS_BYTES) {
    if (!overwrite && target.program !== undefined) return;
    try {
      const parsed = JSON.parse(buf.subarray(valStart, valEnd).toString("utf8")) as { cyber?: unknown } | null;
      const program = validCyberProgram(parsed?.cyber);
      if (program !== undefined) target.program = program;
    } catch { /* ignore */ }
  }
}

function scanTopLevelForward(buf: Buffer): ScannedFields {
  const out: ScannedFields = {};
  let pos = skipWs(buf, 0);
  if (pos >= buf.length || buf[pos] !== 0x7b) return out;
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
    const valEnd = skipValue(buf, valStart);
    if (valEnd < 0) break;

    if (key === "type" || key === "model" || key === "access_programs") {
      recordField(out, key, buf, valStart, valEnd, true);
    }

    pos = skipWs(buf, valEnd);
    if (pos >= buf.length) break;
    if (buf[pos] === 0x2c) { pos++; continue; }
    break;
  }
  return out;
}

function scanTopLevelBackward(buf: Buffer): ScannedFields {
  const out: ScannedFields = {};
  let pos = skipWsBackward(buf, buf.length - 1);
  if (pos < 0 || buf[pos] !== 0x7d) return out;
  pos--;
  while (pos >= 0) {
    pos = skipWsBackward(buf, pos);
    if (pos < 0 || buf[pos] === 0x7b) break;
    const valEnd = pos + 1;
    const valStart = skipValueBackward(buf, pos);
    if (valStart < 0) break;
    const colonPos = skipWsBackward(buf, valStart - 1);
    if (colonPos < 0 || buf[colonPos] !== 0x3a) break;
    const keyClose = skipWsBackward(buf, colonPos - 1);
    if (keyClose < 0 || buf[keyClose] !== 0x22) break;
    const keyStart = skipStringBackward(buf, keyClose);
    if (keyStart < 0) break;
    const sepPos = skipWsBackward(buf, keyStart - 1);
    if (sepPos < 0 || (buf[sepPos] !== 0x2c && buf[sepPos] !== 0x7b)) break;

    const key = decodeTopLevelKey(buf, keyStart, keyClose + 1);
    if (key === "type" || key === "model" || key === "access_programs") {
      recordField(out, key, buf, valStart, valEnd, false);
    }

    if (buf[sepPos] === 0x2c) { pos = sepPos - 1; continue; }
    break;
  }
  return out;
}

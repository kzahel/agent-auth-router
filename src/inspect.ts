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
const MAX_MODEL_VALUE_BYTES = 512;
const MAX_ACCESS_PROGRAMS_BYTES = 2048;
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
  return scanTopLevelBuffer(body);
}

/**
 * Extracts `model` and `access_programs.cyber` from a bounded head+tail pair
 * (used for streaming WebSocket frames whose middle may hold megabytes of base64).
 */
export function inspectFramedMetadata(head: string, tail: string): RequestMetadata & { type?: string } {
  const full = tail ? undefined : head;
  if (full !== undefined) {
    try {
      const value = JSON.parse(full) as { type?: unknown; model?: unknown; access_programs?: { cyber?: unknown } } | null;
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      const type = typeof value.type === "string" && value.type.length <= 64 ? value.type : undefined;
      const model = validModel(value.model);
      const program = validCyberProgram(value.access_programs?.cyber);
      return {
        ...(type ? { type } : {}),
        ...(model ? { model } : {}),
        ...(model && program ? { cyberAccess: { model, program } } : {}),
      };
    } catch { /* fall through to bounded scan */ }
  }
  const type = head.match(/"type"\s*:\s*"([a-zA-Z0-9_.-]{1,64})"/)?.[1];
  const modelRaw = head.match(/"model"\s*:\s*"([^"\\\x00-\x1f\x7f]{1,200})"/)?.[1]
    ?? tail.match(/"model"\s*:\s*"([^"\\\x00-\x1f\x7f]{1,200})"/)?.[1];
  const model = validModel(modelRaw);
  const cyberRaw = (tail || head).match(/"access_programs"\s*:\s*\{[^{}]{0,512}"cyber"\s*:\s*"([a-z_]{1,32})"/)?.[1]
    ?? head.match(/"access_programs"\s*:\s*\{[^{}]{0,512}"cyber"\s*:\s*"([a-z_]{1,32})"/)?.[1];
  const program = validCyberProgram(cyberRaw);
  return {
    ...(type ? { type } : {}),
    ...(model ? { model } : {}),
    ...(model && program ? { cyberAccess: { model, program } } : {}),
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

function scanTopLevelBuffer(buf: Buffer): RequestMetadata {
  let pos = skipWs(buf, 0);
  if (pos >= buf.length || buf[pos] !== 0x7b) return {};
  pos++;
  let model: string | undefined;
  let program: string | undefined;
  while (pos < buf.length) {
    pos = skipWs(buf, pos);
    if (pos >= buf.length || buf[pos] === 0x7d) break;
    if (buf[pos] !== 0x22) break;
    const keyEnd = skipString(buf, pos);
    if (keyEnd < 0) break;
    const keyLen = keyEnd - pos - 2;
    const key = keyLen <= 32 ? buf.subarray(pos + 1, keyEnd - 1).toString("latin1") : "";
    pos = skipWs(buf, keyEnd);
    if (pos >= buf.length || buf[pos] !== 0x3a) break;
    const valStart = skipWs(buf, pos + 1);
    const valEnd = skipValue(buf, valStart);
    if (valEnd < 0) break;

    if (key === "model" && valEnd - valStart <= MAX_MODEL_VALUE_BYTES) {
      try { model = validModel(JSON.parse(buf.subarray(valStart, valEnd).toString("utf8"))); } catch { /* ignore */ }
    } else if (key === "access_programs" && valEnd - valStart <= MAX_ACCESS_PROGRAMS_BYTES) {
      try {
        const parsed = JSON.parse(buf.subarray(valStart, valEnd).toString("utf8")) as { cyber?: unknown } | null;
        program = validCyberProgram(parsed?.cyber);
      } catch { /* ignore */ }
    }

    pos = skipWs(buf, valEnd);
    if (pos >= buf.length) break;
    if (buf[pos] === 0x2c) { pos++; continue; }
    break;
  }
  return {
    ...(model ? { model } : {}),
    ...(model && program ? { cyberAccess: { model, program } } : {}),
  };
}

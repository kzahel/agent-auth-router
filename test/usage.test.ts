import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_EVENT_CHARS, USAGE_FIELDS, UsageTap, usageFromTail, zeroUsage, type UsageAttributes, type UsageFigures } from "../src/usage.ts";
import type { Provider } from "../src/types.ts";

function run(provider: Provider, contentType: string | undefined, chunks: (string | Buffer)[]) {
  const totals = zeroUsage(), deltas: UsageFigures[] = [], models: string[] = [], attributes: UsageAttributes = {};
  const tap = new UsageTap(provider, contentType, {
    model: (model) => models.push(model),
    attributes: (values) => Object.assign(attributes, values),
    delta: (change) => { deltas.push(change); for (const f of USAGE_FIELDS) totals[f] += change[f]; },
  });
  for (const chunk of chunks) tap.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  tap.end();
  return { totals, deltas, models, tap, attributes };
}

const sse = (events: object[], newline = "\n") =>
  events.map((e) => `event: ${(e as { type: string }).type}${newline}data: ${JSON.stringify(e)}${newline}${newline}`).join("");

const claudeEvents = [
  { type: "message_start", message: { model: "claude-x", usage: { input_tokens: 12, cache_creation_input_tokens: 30, cache_read_input_tokens: 900, output_tokens: 1 } } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "a".repeat(400) } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "b".repeat(40) } },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 77 } },
  { type: "message_stop" },
];

describe("usage tap", () => {
  test("Claude streams: provider figures win over the estimate at any chunk boundary", () => {
    const text = sse(claudeEvents);
    const whole = run("claude", "text/event-stream", [text]);
    assert.deepEqual(whole.totals, { input: 12, cacheRead: 900, cacheWrite: 30, output: 77, reasoning: 0, cacheWrite1h: 0, webSearches: 0 });
    assert.deepEqual(whole.models, ["claude-x"]);
    assert.equal(whole.tap.accumulator.final, true);
    assert.equal(whole.tap.accumulator.estimated, false);
    // Output rose with the estimate (440 chars / 4) before the final figure corrected it down.
    assert.equal(whole.deltas[1]!.output, 99);
    assert.equal(whole.deltas.at(-1)!.output, 77 - 110);
    // Every two-way split, and byte-at-a-time, gives the same totals, including inside UTF-8 sequences.
    const bytes = Buffer.from(sse([{ ...claudeEvents[0]!, message: { model: "claude-é", usage: { input_tokens: 5 } } }, claudeEvents[3]!]));
    for (let at = 1; at < bytes.length; at += 7) {
      const split = run("claude", "text/event-stream", [bytes.subarray(0, at), bytes.subarray(at)]);
      assert.deepEqual(split.totals, { input: 5, cacheRead: 0, cacheWrite: 0, output: 77, reasoning: 0, cacheWrite1h: 0, webSearches: 0 }, `split at ${at}`);
      assert.deepEqual(split.models, ["claude-é"]);
    }
    const single = run("claude", "text/event-stream", [...bytes].map((b) => Buffer.from([b])));
    assert.equal(single.totals.output, 77);
    assert.equal(run("claude", "text/event-stream; charset=utf-8", [sse(claudeEvents, "\r\n")]).totals.output, 77, "CRLF framing");
  });

  test("an interrupted stream keeps known input and an estimated output", () => {
    const partial = run("claude", "text/event-stream", [sse(claudeEvents.slice(0, 2))]);
    assert.equal(partial.totals.input, 12);
    assert.equal(partial.totals.output, 100);
    assert.equal(partial.tap.accumulator.final, false);
    assert.equal(partial.tap.accumulator.estimated, true);
  });

  test("Codex streams: cached input and reasoning are split out of the totals", () => {
    const events = [
      { type: "response.created", response: { model: "gpt-x" } },
      { type: "response.output_text.delta", delta: "x".repeat(80) },
      { type: "response.completed", response: { model: "gpt-x", usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 20 } } } },
    ];
    const result = run("codex", "text/event-stream", [sse(events)]);
    assert.deepEqual(result.totals, { input: 200, cacheRead: 800, cacheWrite: 0, output: 50, reasoning: 20, cacheWrite1h: 0, webSearches: 0 });
    assert.deepEqual(result.models, ["gpt-x", "gpt-x"]);
  });

  test("Antigravity streams: counts are cumulative and the wrapped model version is recorded", () => {
    const text = sse([
      { response: { modelVersion: "gemini-example", usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100 } } },
      { response: { usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 5, thoughtsTokenCount: 2 } } },
      { response: { usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 7, thoughtsTokenCount: 3 } } },
    ], "\r\n");
    const chunks = text.match(/[\s\S]{1,7}/g)!;
    const result = run("antigravity", "text/event-stream", chunks);
    assert.deepEqual(result.models, ["gemini-example"]);
    assert.deepEqual(result.totals, { ...zeroUsage(), input: 20, cacheRead: 100, output: 10, reasoning: 3 });
    assert.equal(result.tap.accumulator.final, true);
  });

  test("Antigravity JSON records model and usage from wrapped and unwrapped responses", () => {
    const response = {
      modelVersion: "gemini-example",
      usageMetadata: { promptTokenCount: 30, cachedContentTokenCount: 12, candidatesTokenCount: 7, thoughtsTokenCount: 4 },
    };
    for (const body of [response, { response }]) {
      const chunks = JSON.stringify(body, null, 2).match(/[\s\S]{1,7}/g)!;
      const result = run("antigravity", "application/json; charset=utf-8", chunks);
      assert.deepEqual(result.models, ["gemini-example"]);
      assert.deepEqual(result.totals, { ...zeroUsage(), input: 18, cacheRead: 12, output: 11, reasoning: 4 });
      assert.equal(result.tap.accumulator.final, true);
    }
  });

  test("Claude pricing context: the cache-write split, speed, inference geography and web searches", () => {
    // message_start carries the split; message_delta repeats cumulative totals without it.
    const events = [
      { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 4, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 }, output_tokens: 1, speed: "fast", inference_geo: "us", service_tier: "standard" } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { cache_creation_input_tokens: 300, output_tokens: 40, server_tool_use: { web_search_requests: 2 } } },
    ];
    const result = run("claude", "text/event-stream", [sse(events)]);
    assert.deepEqual(result.totals, { input: 4, cacheRead: 9000, cacheWrite: 300, output: 40, reasoning: 0, cacheWrite1h: 200, webSearches: 2 });
    assert.deepEqual(result.attributes, { cacheSplit: true, speed: "fast", inferenceGeo: "us" });
    const unsplit = run("claude", "text/event-stream", [sse(claudeEvents)]);
    assert.deepEqual(unsplit.attributes, {}, "no split reported, so none is assumed");
    const odd = run("claude", "text/event-stream", [sse([{ type: "message_start", message: { usage: { speed: "x".repeat(40), inference_geo: "u s\n" } } }])]);
    assert.deepEqual(odd.attributes, {}, "only short plain labels are kept");
    const codex = run("codex", "text/event-stream", [sse([{ type: "response.completed", response: { model: "gpt-5.5", service_tier: "priority", usage: { input_tokens: 10, output_tokens: 2 } } }])]);
    assert.deepEqual(codex.attributes, { serviceTier: "priority" });
  });

  test("oversized events keep only a bounded tail and still find the final usage", () => {
    const huge = "y".repeat(MAX_EVENT_CHARS + 10);
    const event = { type: "response.completed", response: { output: [{ content: huge }], usage: { input_tokens: 10, output_tokens: 3 } } };
    const text = sse([event]);
    const chunks: string[] = [];
    for (let at = 0; at < text.length; at += 65_536) chunks.push(text.slice(at, at + 65_536));
    const result = run("codex", "text/event-stream", chunks);
    assert.deepEqual(result.totals, { input: 10, cacheRead: 0, cacheWrite: 0, output: 3, reasoning: 0, cacheWrite1h: 0, webSearches: 0 });
    assert.deepEqual(usageFromTail('{"a":"\\"usage\\": {","usage": {"output_tokens": 4, "x": "}"}}'), { output_tokens: 4, x: "}" });
  });

  test("flushEvent finds top-level type beyond 512 chars, ignores nested type decoys, and extracts in-band 429 status", () => {
    const tap = new UsageTap("codex", "application/json", { model: () => {}, delta: () => {} });
    // Case 1: top-level "type" appears past 512 chars in an oversized event (> MAX_EVENT_CHARS).
    const payload1 = JSON.stringify({
      padding: "p".repeat(1024),
      type: "response.completed",
      response: { output: [{ type: "message", content: "z".repeat(MAX_EVENT_CHARS + 100) }], usage: { input_tokens: 5, output_tokens: 2 } },
    });
    tap.push(Buffer.from(payload1, "utf8"));
    assert.equal(tap.flushEvent(), "response.completed");
    assert.equal(tap.accumulator.final, true);

    // Case 2: nested "type":"message" appears early, real top-level "type":"response.completed" is in the tail after >1 MiB.
    const tap2 = new UsageTap("codex", "application/json", { model: () => {}, delta: () => {} });
    const payload2 = JSON.stringify({
      response: { output: [{ type: "message", content: "z".repeat(MAX_EVENT_CHARS + 100) }], usage: { input_tokens: 8, output_tokens: 4 } },
      type: "response.completed",
    });
    tap2.push(Buffer.from(payload2, "utf8"));
    assert.equal(tap2.flushEvent(), "response.completed");
    assert.equal(tap2.accumulator.final, true);

    // Case 3: in-band error / response.failed with 429 + retry_after.
    const tap3 = new UsageTap("codex", "application/json", { model: () => {}, delta: () => {} });
    tap3.push(Buffer.from(JSON.stringify({ type: "error", status: 429, retry_after: 15, error: { code: "rate_limit_exceeded" } })));
    assert.equal(tap3.flushEvent(), "error");
    assert.equal(tap3.lastEventStatus, 429);
    assert.equal(tap3.lastEventRetryAfter, "15");

    tap3.push(Buffer.from(JSON.stringify({ type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "slow down" } } })));
    assert.equal(tap3.flushEvent(), "response.failed");
    assert.equal(tap3.lastEventStatus, 429);
  });

  test("oversized error events ignore nested status: 429 decoys and extract genuine top-level error/response.error fields", () => {
    // 403 error with nested "status": 429 and "retry_after": 60 in payload must NOT misclassify as 429.
    const tap403 = new UsageTap("codex", "application/json", { model: () => {}, delta: () => {} });
    const payload403 = JSON.stringify({
      type: "error",
      status: 403,
      error: { code: "permission_denied", message: `nested {"status": 429, "code": "rate_limit", "retry_after": 60} ${"x".repeat(MAX_EVENT_CHARS + 128)}` },
      nested: { status: 429, code: "rate_limit_exceeded", retry_after: 99 },
    });
    tap403.push(Buffer.from(payload403, "utf8"));
    assert.equal(tap403.flushEvent(), "error");
    assert.equal(tap403.lastEventStatus, 403);
    assert.equal(tap403.lastEventRetryAfter, undefined);

    // Oversized response.failed with status_code: 403 and nested 429 decoy inside response.output.
    const tapFailed403 = new UsageTap("codex", "application/json", { model: () => {}, delta: () => {} });
    const payloadFailed403 = JSON.stringify({
      type: "response.failed",
      response: {
        status_code: 403,
        output: [{ status: 429, text: "y".repeat(MAX_EVENT_CHARS + 128), retry_after: 45 }],
        error: { code: "forbidden" },
      },
    });
    tapFailed403.push(Buffer.from(payloadFailed403, "utf8"));
    assert.equal(tapFailed403.flushEvent(), "response.failed");
    assert.equal(tapFailed403.lastEventStatus, 403);
    assert.equal(tapFailed403.lastEventRetryAfter, undefined);

    // Genuine oversized response.failed with rate_limit_exceeded and retry_after inside response.error in tail.
    const tap429 = new UsageTap("codex", "application/json", { model: () => {}, delta: () => {} });
    const payload429 = JSON.stringify({
      type: "response.failed",
      response: {
        output: [{ text: "z".repeat(MAX_EVENT_CHARS + 128) }],
        error: { code: "rate_limit_exceeded", retry_after: 25 },
      },
    });
    tap429.push(Buffer.from(payload429, "utf8"));
    assert.equal(tap429.flushEvent(), "response.failed");
    assert.equal(tap429.lastEventStatus, 429);
    assert.equal(tap429.lastEventRetryAfter, "25");
  });

  test("UsageTap.flushEvent is chunk-boundary independent for overflowing events (1-chunk vs 2-chunk)", () => {
    const evalChunks = (payload: Buffer, splitAt?: number) => {
      const totals = zeroUsage();
      const tap = new UsageTap("codex", "application/json", {
        model: () => {},
        delta: (change) => { for (const f of USAGE_FIELDS) totals[f] += change[f]; },
      });
      if (splitAt === undefined) {
        tap.push(payload);
      } else {
        tap.push(payload.subarray(0, splitAt));
        tap.push(payload.subarray(splitAt));
      }
      const eventType = tap.flushEvent();
      return { eventType, totals, final: tap.accumulator.final, status: tap.lastEventStatus, retryAfter: tap.lastEventRetryAfter };
    };

    // Case 1: top-level type in head (< 8 KiB) + usage in tail.
    const pHead = Buffer.from(JSON.stringify({
      padding: "p".repeat(1024),
      type: "response.completed",
      response: { output: [{ content: "a".repeat(MAX_EVENT_CHARS + 500) }], usage: { input_tokens: 15, output_tokens: 6 } },
    }), "utf8");
    const head1 = evalChunks(pHead);
    assert.equal(head1.eventType, "response.completed");
    assert.equal(head1.totals.input, 15);
    assert.equal(head1.totals.output, 6);
    for (const split of [4096, 8192, 512 * 1024, MAX_EVENT_CHARS - 100]) {
      assert.deepEqual(evalChunks(pHead, split), head1, `head-type split at ${split}`);
    }

    // Case 2: top-level type between 8 KiB and 512 KiB (outside retained head & tail).
    // 1-chunk and 2-chunk must yield the EXACT same result (previously 2-chunk inspected 512 KiB while 1-chunk inspected 8 KiB).
    const pMid = Buffer.from(JSON.stringify({
      padding: "m".repeat(16 * 1024),
      type: "response.completed",
      response: { output: [{ content: "b".repeat(MAX_EVENT_CHARS + 500) }], usage: { input_tokens: 21, output_tokens: 9 } },
    }), "utf8");
    const mid1 = evalChunks(pMid);
    assert.equal(mid1.eventType, undefined);
    assert.equal(mid1.totals.input, 21);
    assert.equal(mid1.totals.output, 9);
    for (const split of [4096, 32 * 1024, 512 * 1024]) {
      assert.deepEqual(evalChunks(pMid, split), mid1, `mid-type split at ${split}`);
    }

    // Case 3: top-level type in tail + usage in tail.
    const pTail = Buffer.from(JSON.stringify({
      response: { output: [{ content: "c".repeat(MAX_EVENT_CHARS + 500) }], usage: { input_tokens: 33, output_tokens: 11 } },
      type: "response.completed",
    }), "utf8");
    const tail1 = evalChunks(pTail);
    assert.equal(tail1.eventType, "response.completed");
    assert.equal(tail1.totals.input, 33);
    assert.equal(tail1.totals.output, 11);
    for (const split of [4096, 512 * 1024, pTail.length - 100]) {
      assert.deepEqual(evalChunks(pTail, split), tail1, `tail-type split at ${split}`);
    }
  });

  test("non-streaming JSON, malformed and unknown events", () => {
    const json = run("claude", "application/json", [JSON.stringify({ type: "message", model: "claude-y", usage: { input_tokens: 3, output_tokens: 9 } })]);
    assert.deepEqual(json.totals, { input: 3, cacheRead: 0, cacheWrite: 0, output: 9, reasoning: 0, cacheWrite1h: 0, webSearches: 0 });
    const compact = run("codex", "application/json", [JSON.stringify({ output: [], usage: { input_tokens: 40, output_tokens: 6 } })]);
    assert.equal(compact.totals.input, 40);
    const noisy = run("claude", "text/event-stream", [": ping\n\nevent: x\ndata: {not json\n\ndata: [DONE]\n\n", sse([{ type: "unknown_type", usage: { input_tokens: 999 } }]), sse(claudeEvents.slice(3))]);
    assert.deepEqual(noisy.totals, { input: 0, cacheRead: 0, cacheWrite: 0, output: 77, reasoning: 0, cacheWrite1h: 0, webSearches: 0 });
    const negative = run("claude", "text/event-stream", [sse([{ type: "message_delta", usage: { output_tokens: -5, input_tokens: "7" } }])]);
    assert.deepEqual(negative.totals, zeroUsage(), "only finite, non-negative numbers count");
  });

  test("Codex SSE auto-detects when content-type is missing or ambiguous across chunk boundaries, CRLF and BOM", () => {
    const events = [
      { type: "response.created", response: { model: "gpt-5.5-codex" } },
      { type: "response.output_text.delta", delta: "x".repeat(80) },
      {
        type: "response.completed",
        response: {
          model: "gpt-5.5-codex",
          service_tier: "priority",
          usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 20 } },
        },
      },
    ];
    const expected = { input: 200, cacheRead: 800, cacheWrite: 0, output: 50, reasoning: 20, cacheWrite1h: 0, webSearches: 0 };

    // Whole payload with undefined, empty, and ambiguous content-type.
    for (const ct of [undefined, "", "text/plain", "application/octet-stream", "application/json-seq"]) {
      const whole = run("codex", ct, [sse(events)]);
      assert.deepEqual(whole.totals, expected, `contentType=${String(ct)}`);
      assert.deepEqual(whole.models, ["gpt-5.5-codex", "gpt-5.5-codex"]);
      assert.deepEqual(whole.attributes, { serviceTier: "priority" });
      assert.equal(whole.tap.accumulator.final, true);
    }

    // Leading whitespace + UTF-8 BOM + CRLF framing, whole, split at arbitrary boundaries, and byte-at-a-time.
    const framed = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("  \t\r\n" + sse(events, "\r\n"), "utf8")]);
    const crlfWhole = run("codex", undefined, [framed]);
    assert.deepEqual(crlfWhole.totals, expected);
    assert.deepEqual(crlfWhole.models, ["gpt-5.5-codex", "gpt-5.5-codex"]);
    assert.deepEqual(crlfWhole.attributes, { serviceTier: "priority" });

    for (let at = 1; at < framed.length; at += 13) {
      const split = run("codex", undefined, [framed.subarray(0, at), framed.subarray(at)]);
      assert.deepEqual(split.totals, expected, `split at ${at}`);
      assert.deepEqual(split.models, ["gpt-5.5-codex", "gpt-5.5-codex"]);
      assert.deepEqual(split.attributes, { serviceTier: "priority" });
    }

    const byteByByte = run("codex", undefined, [...framed].map((b) => Buffer.from([b])));
    assert.deepEqual(byteByByte.totals, expected);
    assert.deepEqual(byteByByte.models, ["gpt-5.5-codex", "gpt-5.5-codex"]);
    assert.deepEqual(byteByByte.attributes, { serviceTier: "priority" });

    // SSE starting with a comment or bare data: line (no event: line).
    const dataOnly = run("codex", undefined, [": keepalive\r\n", `data: ${JSON.stringify(events[2])}\r\n\r\n`]);
    assert.deepEqual(dataOnly.totals, expected);
    assert.deepEqual(dataOnly.models, ["gpt-5.5-codex"]);
  });

  test("SSE preserves field names and recognizes CR, LF and split CRLF", () => {
    const ignored = JSON.stringify({ model: "ignored", usage: { input_tokens: 900 } });
    const payload = JSON.stringify({ model: "reported", usage: { input_tokens: 3, output_tokens: 2 } });
    const bytes = Buffer.from(`\ufeff\r\n \tdata: ${ignored}\r\r\ndata:\n\rdata: ${payload}\r\r`);
    for (const ct of [undefined, "TEXT/Event-Stream; charset=UTF-8"]) {
      const whole = run("codex", ct, [bytes]);
      const split = run("codex", ct, [...bytes].map((byte) => Buffer.from([byte])));
      for (const result of [whole, split]) {
        assert.deepEqual(result.models, ["reported"]);
        assert.deepEqual(result.totals, { ...zeroUsage(), input: 3, output: 2 });
      }
      assert.deepEqual(run("codex", ct, [" ", `data: ${ignored}\n\n`]).models, []);
    }
  });

  test("explicit media types retain precedence and allow an initial UTF-8 BOM", () => {
    const payload = JSON.stringify({ model: "reported", usage: { input_tokens: 3 } });
    const json = Buffer.from(`\ufeff${payload}`);
    for (const ct of [" Application/JSON ", "application/vnd.example+json; charset=utf-8"]) {
      assert.deepEqual(run("codex", ct, [json.subarray(0, 2), json.subarray(2)]).models, ["reported"]);
      assert.deepEqual(run("codex", ct, [`data: ${payload}\n\n`]).models, []);
    }
    assert.deepEqual(run("codex", "text/event-stream", [json]).models, []);
    assert.deepEqual(run("codex", "text/event-stream-extra", [json]).models, ["reported"]);
  });

  test("end and flush finalize a partial data line without replaying it", () => {
    const payload = JSON.stringify({ type: "response.failed", response: { model: "reported", status_code: 429 } });
    const models: string[] = [];
    const tap = new UsageTap("codex", undefined, { model: (model) => models.push(model), delta: () => {} });
    tap.push(Buffer.from("data:"));
    tap.push(Buffer.from(` ${payload}`));
    assert.equal(tap.flushEvent(), "response.failed");
    assert.equal(tap.lastEventStatus, 429);
    assert.equal(tap.flushEvent(), undefined);
    assert.equal(tap.lastEventStatus, undefined);
    tap.push(Buffer.from(`data: ${payload}`));
    tap.end();
    tap.end();
    tap.push(Buffer.from(`data: ${payload}\n\n`));
    assert.equal(tap.flushEvent(), undefined);
    assert.deepEqual(models, ["reported", "reported"]);
    assert.deepEqual(run("codex", undefined, [Buffer.from([0xef, 0xbb])]).models, []);
  });

  test("headerless HTML and oversized non-object bodies do not report usage", () => {
    const decoy = '"usage":{"input_tokens":999,"output_tokens":4}';
    const long = "x".repeat(MAX_EVENT_CHARS + 100);
    for (const body of [
      `<!doctype html><html><pre>${long}\r\ndata: {${decoy}}\r\n\r\n</pre></html>`,
      `error: ${long}\r\n  data: {${decoy}}\r\n\r\n`,
      `[${long} {${decoy}}]`,
    ]) {
      const result = run("codex", undefined, [body.slice(0, 5), body.slice(5)]);
      assert.deepEqual(result.totals, zeroUsage());
      assert.deepEqual(result.models, []);
      assert.equal(result.tap.accumulator.final, false);
    }
  });

  test("headerless SSE applies the event limit consistently across framing splits", () => {
    const makePayload = (length: number) => JSON.stringify({
      type: "response.completed",
      response: { model: "reported", service_tier: "priority", output: [{ model: "decoy", text: "x".repeat(length) }], usage: { input_tokens: 3, output_tokens: 2 } },
    });
    const exact = makePayload(MAX_EVENT_CHARS - makePayload(0).length);
    const oversized = makePayload(MAX_EVENT_CHARS);
    for (const payload of [exact, oversized]) {
      for (const chunks of [
        [`data: ${payload}\r\n\r\n`],
        ["data:", ` ${payload.slice(0, 32)}`, payload.slice(32), "\r", "\n\r", "\n"],
      ]) {
        const result = run("codex", undefined, chunks);
        assert.deepEqual(result.totals, { ...zeroUsage(), input: 3, output: 2 });
        assert.deepEqual(result.models, ["reported"]);
        assert.equal(result.tap.accumulator.final, true);
        if (payload === exact) assert.equal(result.attributes.serviceTier, "priority");
      }
    }
  });

  test("non-streaming JSON auto-detects when content-type is missing, with leading whitespace and split chunks", () => {
    const codexPayload = JSON.stringify({ model: "gpt-5.5-codex", output: [], usage: { input_tokens: 40, output_tokens: 6 } });
    const withWs = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("  \r\n\t " + codexPayload, "utf8")]);
    const whole = run("codex", undefined, [withWs]);
    assert.deepEqual(whole.totals, { ...zeroUsage(), input: 40, output: 6 });
    assert.deepEqual(whole.models, ["gpt-5.5-codex"]);
    assert.equal(whole.tap.accumulator.final, true);

    // Split inside leading whitespace/BOM and inside JSON body.
    const split = run("codex", undefined, [withWs.subarray(0, 2), withWs.subarray(2, 6), withWs.subarray(6, 20), withWs.subarray(20)]);
    assert.deepEqual(split.totals, { ...zeroUsage(), input: 40, output: 6 });
    assert.deepEqual(split.models, ["gpt-5.5-codex"]);

    // Structured JSON content-type (+json suffix) stays in JSON mode.
    const claudePayload = JSON.stringify({ type: "message", model: "claude-y", usage: { input_tokens: 3, output_tokens: 9 } });
    const plusJson = run("claude", "application/vnd.anthropic+json; charset=utf-8", [claudePayload]);
    assert.deepEqual(plusJson.totals, { ...zeroUsage(), input: 3, output: 9 });
    assert.deepEqual(plusJson.models, ["claude-y"]);
  });

  test("pathological leading whitespace does not accumulate unboundedly and unsettled end/flushEvent are safe", () => {
    const wsChunk = Buffer.from(" \t\r\n".repeat(16 * 1024), "utf8"); // 64 KiB
    const chunks = Array.from({ length: 32 }, () => wsChunk); // 2 MiB (> MAX_EVENT_CHARS)

    // If leading whitespace were buffered into `data`, > MAX_EVENT_CHARS would trigger overflow and drop `model`.
    const jsonAfterWs = run("claude", undefined, [
      ...chunks,
      JSON.stringify({ type: "message", model: "claude-ws-ok", usage: { input_tokens: 7, output_tokens: 11 } }),
    ]);
    assert.deepEqual(jsonAfterWs.totals, { ...zeroUsage(), input: 7, output: 11 });
    assert.deepEqual(jsonAfterWs.models, ["claude-ws-ok"]);
    assert.equal(jsonAfterWs.tap.accumulator.final, true);

    const sseAfterWs = run("codex", undefined, [
      ...chunks,
      sse([{ type: "response.completed", response: { model: "gpt-5.5-codex", usage: { input_tokens: 12, output_tokens: 4 } } }]),
    ]);
    assert.deepEqual(sseAfterWs.totals, { ...zeroUsage(), input: 12, output: 4 });
    assert.deepEqual(sseAfterWs.models, ["gpt-5.5-codex"]);

    // Empty and whitespace-only streams settle cleanly on end() and flushEvent().
    const empty = run("codex", undefined, []);
    assert.deepEqual(empty.totals, zeroUsage());
    assert.equal(empty.tap.accumulator.final, false);

    const wsOnly = run("codex", undefined, chunks.slice(0, 4));
    assert.deepEqual(wsOnly.totals, zeroUsage());
    assert.equal(wsOnly.tap.accumulator.final, false);

    const tapFlush = new UsageTap("codex", undefined, { model: () => {}, delta: () => {} });
    tapFlush.push(Buffer.from("   \r\n\t"));
    assert.equal(tapFlush.flushEvent(), undefined);
    tapFlush.push(Buffer.from(JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 2 } } })));
    assert.equal(tapFlush.flushEvent(), "response.completed");
    assert.equal(tapFlush.accumulator.final, true);
  });

  test("Claude and Antigravity SSE auto-detect when content-type is missing", () => {
    const claude = run("claude", undefined, [sse(claudeEvents, "\r\n")]);
    assert.deepEqual(claude.totals, { input: 12, cacheRead: 900, cacheWrite: 30, output: 77, reasoning: 0, cacheWrite1h: 0, webSearches: 0 });
    assert.deepEqual(claude.models, ["claude-x"]);
    assert.equal(claude.tap.accumulator.final, true);
    assert.equal(claude.tap.accumulator.estimated, false);

    const agyText = sse([
      { response: { modelVersion: "gemini-example", usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100 } } },
      { response: { usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 7, thoughtsTokenCount: 3 } } },
    ], "\r\n");
    const agy = run("antigravity", undefined, agyText.match(/[\s\S]{1,7}/g)!);
    assert.deepEqual(agy.models, ["gemini-example"]);
    assert.deepEqual(agy.totals, { ...zeroUsage(), input: 20, cacheRead: 100, output: 10, reasoning: 3 });
    assert.equal(agy.tap.accumulator.final, true);
  });
});

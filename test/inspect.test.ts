import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clientSessionId } from "../src/events.ts";
import { FULL_JSON_INSPECT_MAX_BYTES, inspectFramedMetadata, inspectOversizedError, inspectRequestMetadata, inspectTopLevelType, turnMetadataModel, turnMetadataSessionId } from "../src/inspect.ts";

describe("bounded request metadata inspection", () => {
  test("extracts model and cyber access from small JSON bodies", () => {
    const body = Buffer.from(JSON.stringify({ model: "gpt-6.2-sol", access_programs: { cyber: "daybreak_blue" }, input: [] }), "utf8");
    assert.ok(body.length <= FULL_JSON_INSPECT_MAX_BYTES);
    assert.deepEqual(inspectRequestMetadata(body), {
      model: "gpt-6.2-sol",
      cyberAccess: { model: "gpt-6.2-sol", program: "daybreak_blue" },
    });
    assert.deepEqual(inspectRequestMetadata(Buffer.from('{"model":"bad\nmodel"}')), {});
    assert.deepEqual(inspectRequestMetadata(Buffer.from('{"model":"m","access_programs":{"cyber":"unknown"}}')), { model: "m" });
    assert.deepEqual(inspectRequestMetadata(Buffer.from("not json")), {});
  });

  test("scans large JSON buffers without full string allocation and ignores nested decoys", () => {
    const decoyText = 'quoted \\"model\\":\\"decoy\\" and {"model":"nested","access_programs":{"cyber":"daybreak_red"}}';
    const largeBlob = "A".repeat(FULL_JSON_INSPECT_MAX_BYTES + 200_000);
    // Real keys placed AFTER a >450 KiB nested input array containing decoys and escaped quotes.
    const body = Buffer.from(JSON.stringify({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: decoyText }] },
        { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${largeBlob}` }] },
      ],
      tools: [{ name: "t", description: 'has \\\\" escaped backslash before quote' }],
      model: "gpt-6.2-sol",
      access_programs: { cyber: "standard" },
    }), "utf8");
    assert.ok(body.length > FULL_JSON_INSPECT_MAX_BYTES);
    assert.deepEqual(inspectRequestMetadata(body), {
      model: "gpt-6.2-sol",
      cyberAccess: { model: "gpt-6.2-sol", program: "standard" },
    });

    // Only decoys present -> nothing leaks out of nested messages.
    const decoyOnly = Buffer.from(JSON.stringify({
      input: [{ text: decoyText }, { blob: largeBlob }],
    }), "utf8");
    assert.deepEqual(inspectRequestMetadata(decoyOnly), {});
  });

  test("extracts framed metadata from complete and head/tail split payloads without matching nested decoys", () => {
    assert.deepEqual(
      inspectFramedMetadata(JSON.stringify({ type: "response.create", model: "gpt-5.3-codex", access_programs: { cyber: "daybreak_red" } }), ""),
      { type: "response.create", model: "gpt-5.3-codex", cyberAccess: { model: "gpt-5.3-codex", program: "daybreak_red" } },
    );
    assert.deepEqual(
      inspectFramedMetadata('{"type":"response.create","model":"gpt-6.2-sol","input":[{"image":"AAAA', 'ZZZZ"}],"access_programs":{"cyber":"daybreak_blue"}}'),
      { type: "response.create", model: "gpt-6.2-sol", cyberAccess: { model: "gpt-6.2-sol", program: "daybreak_blue" } },
    );
    // Nested decoy "model" and "type" in head inside truncated input must NEVER win over real top-level fields in tail.
    assert.deepEqual(
      inspectFramedMetadata(
        '{"input":[{"type":"message","model":"decoy-nested","access_programs":{"cyber":"daybreak_red"},"blob":"AAAA',
        'ZZZZ"}],"type":"response.create","model":"gpt-6.2-sol","access_programs":{"cyber":"daybreak_blue"}}',
      ),
      { type: "response.create", model: "gpt-6.2-sol", cyberAccess: { model: "gpt-6.2-sol", program: "daybreak_blue" } },
    );
    // When only nested decoys exist inside a truncated field, nothing leaks out.
    assert.deepEqual(
      inspectFramedMetadata(
        '{"input":[{"type":"message","model":"decoy-nested","blob":"AAAA',
        'ZZZZ"}]}',
      ),
      {},
    );
  });

  test("handles escaped top-level keys and multibyte UTF-8 values > 512 bytes in large buffers", () => {
    const pad = "P".repeat(FULL_JSON_INSPECT_MAX_BYTES + 4096);
    // 180 3-byte UTF-8 chars = 540 bytes (> 512 bytes) while length === 180 (<= 200 UTF-16 code units).
    const multibyteModel = "\u4e2d".repeat(180);
    assert.ok(Buffer.byteLength(multibyteModel, "utf8") > 512);
    const raw = `{"a\\"b\\\\c":"${pad}","\\u006dodel":${JSON.stringify(multibyteModel)},"acc\\u0065ss_programs":{"cyber":"daybreak_blue"}}`;
    const buf = Buffer.from(raw, "utf8");
    assert.ok(buf.length > FULL_JSON_INSPECT_MAX_BYTES);
    assert.deepEqual(inspectRequestMetadata(buf), {
      model: multibyteModel,
      cyberAccess: { model: multibyteModel, program: "daybreak_blue" },
    });
    // Also verify escaped keys in head/tail framed scan.
    assert.deepEqual(
      inspectFramedMetadata('{"input":["AAAA', `ZZZZ"],"\\u006dodel":${JSON.stringify(multibyteModel)},"\\u0074ype":"response.create"}`),
      { type: "response.create", model: multibyteModel },
    );
  });

  test("extracts Codex session id and model from headers including hyphenated session-id and x-codex-turn-metadata", () => {
    const sid = "01a266a4-7908-7412-9b11-7c5558f73d0f";
    assert.equal(clientSessionId("codex", { session_id: sid }, Buffer.alloc(0)), sid);
    assert.equal(clientSessionId("codex", { "session-id": sid }, Buffer.alloc(0)), sid);
    const metaHeader = JSON.stringify({ session_id: sid, model: "gpt-6.2-sol" });
    assert.equal(clientSessionId("codex", { "x-codex-turn-metadata": metaHeader }, Buffer.alloc(0)), sid);
    assert.equal(turnMetadataSessionId({ "x-codex-turn-metadata": metaHeader }), sid);
    assert.equal(turnMetadataModel({ "x-codex-turn-metadata": metaHeader }), "gpt-6.2-sol");
    // Oversized or malformed turn metadata headers are ignored cleanly.
    assert.equal(turnMetadataModel({ "x-codex-turn-metadata": "x".repeat(9000) }), undefined);
    assert.equal(turnMetadataModel({ "x-codex-turn-metadata": "not-json" }), undefined);
  });

  test("duplicate top-level keys follow last-key-wins semantics including null and non-matching types", () => {
    const pad = "X".repeat(FULL_JSON_INSPECT_MAX_BYTES + 4096);
    // Small JSON (JSON.parse path) and large JSON (Buffer scanner path) must agree on duplicate keys.
    const smallNullModel = Buffer.from('{"model":"a","model":null}', "utf8");
    const largeNullModel = Buffer.from(`{"pad":"${pad}","model":"a","model":null}`, "utf8");
    assert.ok(smallNullModel.length <= FULL_JSON_INSPECT_MAX_BYTES);
    assert.ok(largeNullModel.length > FULL_JSON_INSPECT_MAX_BYTES);
    assert.equal(inspectRequestMetadata(smallNullModel).model, undefined);
    assert.equal(inspectRequestMetadata(largeNullModel).model, undefined);

    const largeWrongType = Buffer.from(`{"model":"a","pad":"${pad}","model":123}`, "utf8");
    assert.equal(inspectRequestMetadata(largeWrongType).model, undefined);

    const largeClearedProgram = Buffer.from(
      `{"model":"gpt-6.2-sol","access_programs":{"cyber":"daybreak_blue"},"pad":"${pad}","access_programs":null}`,
      "utf8",
    );
    assert.deepEqual(inspectRequestMetadata(largeClearedProgram), { model: "gpt-6.2-sol" });

    const largeOverwrittenModel = Buffer.from(`{"model":"old","pad":"${pad}","model":"new-model"}`, "utf8");
    assert.deepEqual(inspectRequestMetadata(largeOverwrittenModel), { model: "new-model" });

    // Framed head+tail: later null/invalid keys in tail clear earlier valid keys in head.
    assert.deepEqual(
      inspectFramedMetadata(
        '{"type":"response.create","model":"a","access_programs":{"cyber":"daybreak_blue"},"input":["AAAA',
        'ZZZZ"],"model":null,"type":123,"access_programs":null}',
      ),
      {},
    );
    assert.equal(
      inspectTopLevelType('{"type":"response.completed","pad":"AAAA', 'ZZZZ","type":null}'),
      undefined,
    );
    // Reverse scan inside tail itself also respects last-key-wins when later duplicate is null.
    assert.deepEqual(
      inspectFramedMetadata('{"input":["AAAA', 'ZZZZ"],"model":"a","model":null}'),
      {},
    );
  });

  test("inspectOversizedError reads only top-level error/response.error fields and ignores nested 429 decoys", () => {
    // 403 error containing nested "status": 429 and rate_limit string inside message/details must NOT become 429.
    assert.deepEqual(
      inspectOversizedError(
        '{"type":"error","status":403,"error":{"code":"forbidden","message":"upstream said {\\"status\\":429,\\"code\\":\\"rate_limit\\",\\"retry_after\\":60} AAAA',
        'ZZZZ"},"debug":{"status":429,"retry_after":99}}',
      ),
      { status: 403 },
    );
    // response.failed with status_code 403 and nested decoy inside output array.
    assert.deepEqual(
      inspectOversizedError(
        '{"type":"response.failed","response":{"status_code":403,"output":[{"text":"AAAA',
        'ZZZZ","status":429,"retry_after":15}],"error":{"code":"permission_denied"}}}',
      ),
      { status: 403 },
    );
    // Genuine oversized response.failed with rate_limit_exceeded and retry_after inside response.error in tail.
    assert.deepEqual(
      inspectOversizedError(
        '{"type":"response.failed","response":{"output":[{"text":"AAAA',
        'ZZZZ"}],"error":{"code":"rate_limit_exceeded","retry_after":30}}}',
      ),
      { status: 429, retryAfter: "30" },
    );
  });
});

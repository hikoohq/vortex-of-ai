import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  DETAIL_CODES, detailErrorRef, ERROR_REGISTRY, ERROR_RPC_CODES, errorRef, findErrorEntry, fromJsonRpcError, JSON_RPC_ERRORS, notFound,
  registerErrorRefs, toJsonRpcError, unavailable, type ErrorRegistryEntry,
} from "@hikoo-core/ai-law-contracts";

test("RPC carries only allowlisted system codes from ordinary errors", () => {
  const privateText = "fixture-secret-token at /fixture/private/workspace";
  const refused = Object.assign(new Error(privateText), { code: "ECONNREFUSED" });
  const missing = Object.assign(new Error(privateText), { code: "ENOENT" });
  for (const [error, expected] of [
    [refused, "ECONNREFUSED"],
    [new Error(privateText, { cause: new Error(privateText, { cause: missing }) }), "ENOENT"],
    [new Error(privateText, { cause: new Error(privateText, { cause: new Error(privateText, { cause: missing }) }) }), undefined],
    [Object.assign(new Error(privateText), { code: privateText }), undefined],
    [privateText, undefined],
  ] as const) {
    const wire = toJsonRpcError(error);
    assert.equal(wire.code, JSON_RPC_ERRORS.INTERNAL_ERROR);
    assert.doesNotMatch(JSON.stringify(wire), /fixture-secret-token|\/fixture\/private|stack/);
    assert.equal(fromJsonRpcError(wire).details?.sysCode, expected);
  }
});

test("RPC still round-trips a structured Vortex error", () => {
  const error = unavailable("Service is unavailable.", { code: "FIXTURE", retryAfterMs: 500 });
  assert.deepEqual(fromJsonRpcError(toJsonRpcError(error)).toJSON(), error.toJSON());
});

test("RPC receivers preserve a wire detail reference without knowing the plugin code", () => {
  const details = { code: "FIXTURE_UNREGISTERED", retryAfterMs: 500 };
  const data = { vortexCode: "UNAVAILABLE" as const, details, ref: "XY-1234" };
  const decode = (fields: { ref?: string; details?: Record<string, unknown> | string }) =>
    fromJsonRpcError({ code: ERROR_RPC_CODES.UNAVAILABLE, message: "Unavailable.", data: { ...data, ...fields } });
  assert.deepEqual(decode({}).details, { ...details, ref: data.ref });
  assert.deepEqual(decode({ details: undefined }).details, { ref: data.ref });
  assert.equal(decode({ details: "original details" }).details, "original details");
  assert.equal(detailErrorRef(decode({ details: { ...details, ref: "XY-2345" } })), "XY-2345");
  assert.equal(decode({ ref: "bad reference" }).details, details);
  assert.equal(decode({ ref: findErrorEntry("UNAVAILABLE")?.ref }).details, details);
  assert.equal(Object.hasOwn(details, "ref"), false);
});

test("reference registration is atomic and never overwrites an existing entry", () => {
  const entry = { code: "FIXTURE_REGISTERED", ref: "XY-9876", categories: ["UNAVAILABLE"], retryable: false } as const;
  const other = { ...entry, code: "FIXTURE_OTHER" };
  const core = findErrorEntry("WORKSPACE_NOT_FOUND")!;
  assert.ok(core.categories.includes("FAILED_PRECONDITION"));
  const bad: ErrorRegistryEntry[] = [
    other,
    { ...entry, ref: "XY-9877" },
    { ...other, ref: core.ref },
    { ...other, code: core.code },
    { ...other, ref: "bad reference" },
    { ...other, categories: ["NOT_A_CATEGORY"] } as unknown as ErrorRegistryEntry,
    { ...other, code: " " },
  ];
  for (const item of bad) {
    assert.throws(() => registerErrorRefs([entry, item]));
    assert.equal(findErrorEntry(entry.code), undefined);
  }
  registerErrorRefs([entry, entry]);
  registerErrorRefs([{ ...entry, retryable: true }, { ...core, retryable: !core.retryable }]);
  assert.equal(findErrorEntry(entry.code), entry);
  assert.equal(findErrorEntry(core.code), core);
  assert.throws(() => registerErrorRefs([other]));
  assert.equal(errorRef(unavailable("Unavailable.", { code: entry.code })), entry.ref);
});

test("RPC encodes references registered through a separate ESM copy", async () => {
  const contracts = import.meta.resolve("@hikoo-core/ai-law-contracts");
  const copy = await import(new URL("./error-registry.js?copy=plugin", contracts).href) as
    typeof import("@hikoo-core/ai-law-contracts");
  assert.notEqual(copy.registerErrorRefs, registerErrorRefs);

  const code = "FIXTURE_ESM_COPY", ref = "XY-8765";
  copy.registerErrorRefs([{ code, ref, categories: ["UNAVAILABLE"], retryable: false }]);
  const wire = toJsonRpcError(unavailable("Unavailable.", { code }));
  assert.equal(typeof wire.data === "object" && wire.data.ref, ref);
});

test("the error registry gives every category and detail code one stable reference", () => {
  const refs = ERROR_REGISTRY.map((entry) => entry.ref);
  assert.equal(new Set(ERROR_REGISTRY.map((entry) => entry.code)).size, ERROR_REGISTRY.length);
  assert.ok(refs.every((ref) => /^[A-Z]{2}-\d{4}$/.test(ref)));
  assert.equal(new Set(refs.map((ref) => ref.slice(0, -1))).size, refs.length, "one reference per serial");
  for (const code of [...Object.keys(ERROR_RPC_CODES), ...Object.values(DETAIL_CODES)]) assert.ok(findErrorEntry(code), code);
  assert.equal(new Set(Object.values(ERROR_RPC_CODES)).size, Object.keys(ERROR_RPC_CODES).length);
});

test("RPC errors carry the symbolic code and reference, and missing resources are not missing methods", () => {
  const wire = toJsonRpcError(notFound("No such record.", { code: DETAIL_CODES.RECORD_NOT_FOUND }));
  assert.equal(wire.code, ERROR_RPC_CODES.NOT_FOUND);
  assert.notEqual(wire.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND);
  assert.deepEqual(wire.data, { vortexCode: "NOT_FOUND", code: "RECORD_NOT_FOUND", ref: findErrorEntry("RECORD_NOT_FOUND")?.ref,
    details: { code: "RECORD_NOT_FOUND" } });
  const restored = fromJsonRpcError(wire);
  assert.deepEqual(restored.details, { code: "RECORD_NOT_FOUND" });
  assert.equal(detailErrorRef(restored), findErrorEntry("RECORD_NOT_FOUND")?.ref);
  assert.equal(detailErrorRef(fromJsonRpcError({
    ...wire, data: { vortexCode: "NOT_FOUND", details: restored.details, ref: "XY-2345" },
  })), "XY-2345");
  assert.equal(fromJsonRpcError({ code: wire.code, message: "No such record." }).code, "NOT_FOUND");
  assert.equal(errorRef({ code: "BUSY", details: { code: "PLUGIN_ONLY", ref: "XY-1234" } }), "XY-1234");
  assert.equal(detailErrorRef({ code: "BUSY" }), undefined);
});

import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gatewayBaseUrl, reserveGatewayProfile } from "./gateway-profile.js";

test("gateway version normalization keeps group IDs including v1", () => {
  const origin = "http://127.0.0.1:18321";
  for (const root of ["", "/g/team", "/g/v1"]) for (const suffix of ["", "/", "/v1", "/v1/"]) {
    assert.equal(gatewayBaseUrl(origin + root + suffix, false), origin + root);
    assert.equal(gatewayBaseUrl(origin + root + suffix, true), origin + root + "/v1");
  }
  assert.equal(gatewayBaseUrl(origin + "/g/v1/v1/?feature=on", false), origin + "/g/v1?feature=on");
});

test("gateway profiles reject a competing child until the owner releases them", async t => {
  const root = await mkdtemp(join(tmpdir(), "gateway-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const release = await reserveGatewayProfile(root);
  await assert.rejects(reserveGatewayProfile(root), { details: { code: "GATEWAY_PROFILE_IN_USE" } });
  release();
  const second = await reserveGatewayProfile(root);
  release();
  await assert.rejects(reserveGatewayProfile(root), { details: { code: "GATEWAY_PROFILE_IN_USE" } });
  second();
});

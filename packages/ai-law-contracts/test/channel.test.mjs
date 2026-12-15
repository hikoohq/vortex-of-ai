import assert from "node:assert/strict";
import test from "node:test";
import {
  CHANNEL_ATTACHMENT_KINDS,
  DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES,
  MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE,
  MAX_CHANNEL_MESSAGE_MEDIA_BYTES,
} from "../dist/index.js";

test("channel media kinds and byte budgets are available to channel providers", () => {
  assert.deepEqual(new Set(CHANNEL_ATTACHMENT_KINDS), new Set(["image", "audio", "file"]));
  assert.equal(DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE, 10);
  assert.equal(MAX_CHANNEL_MESSAGE_MEDIA_BYTES, 25 * 1024 * 1024);
  assert.ok(4 * Math.ceil(MAX_CHANNEL_MESSAGE_MEDIA_BYTES / 3) < 64 * 1024 * 1024);
});

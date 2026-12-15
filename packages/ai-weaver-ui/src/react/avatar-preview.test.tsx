import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AvatarValuePreview,
  describeAvatarValue,
  shouldRenderAvatarPreview,
} from "./avatar-badge.js";

const SAMPLE_JPEG_DATA_URI = `data:image/jpeg;base64,${Buffer.alloc(1500, 0xab).toString("base64")}`;
const SAMPLE_SVG_DATA_URI = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";

describe("AvatarValuePreview and avatar diff helpers", () => {
  it("identifies avatar fields and inline data images cleanly", () => {
    assert.equal(shouldRenderAvatarPreview(SAMPLE_JPEG_DATA_URI, "avatar"), true);
    assert.equal(shouldRenderAvatarPreview(SAMPLE_JPEG_DATA_URI, "/avatar"), true);
    assert.equal(shouldRenderAvatarPreview(SAMPLE_JPEG_DATA_URI, "otherField"), true);
    assert.equal(shouldRenderAvatarPreview("avatar://dragon.webp", "avatar"), true);
    assert.equal(shouldRenderAvatarPreview("https://example.com/dragon.png", "/avatar"), true);
    assert.equal(shouldRenderAvatarPreview(SAMPLE_SVG_DATA_URI, "avatar"), true);
    assert.equal(shouldRenderAvatarPreview("", "avatar"), false);
    assert.equal(shouldRenderAvatarPreview(undefined, "avatar"), false);
    assert.equal(shouldRenderAvatarPreview("http://insecure.example/a.png", "avatar"), false);
    assert.equal(shouldRenderAvatarPreview("https://example.com/docs", "url"), false);
  });

  it("produces human-readable captions instead of dumping raw base64", () => {
    assert.equal(describeAvatarValue(SAMPLE_JPEG_DATA_URI, false), "内嵌图片（JPEG · 1.5 KB）");
    assert.equal(describeAvatarValue(SAMPLE_JPEG_DATA_URI, true), "Embedded image (JPEG · 1.5 KB)");
    assert.equal(describeAvatarValue("avatar://dragon.webp", false), "本机头像（dragon.webp）");
    assert.match(describeAvatarValue(SAMPLE_SVG_DATA_URI, false), /格式不受支持或超出 64 KB 限制/);
    assert.doesNotMatch(describeAvatarValue(SAMPLE_JPEG_DATA_URI, false), /base64,/);
  });

  it("renders an image thumbnail for valid data URI and safe fallback for unsupported data URI", () => {
    const validHtml = renderToStaticMarkup(
      <AvatarValuePreview value={SAMPLE_JPEG_DATA_URI} name="大龙女" />,
    );
    assert.ok(validHtml.includes(`<img src="${SAMPLE_JPEG_DATA_URI}"`), "expected <img> with data URI src");
    assert.ok(validHtml.includes("内嵌图片（JPEG · 1.5 KB）"));
    assert.ok(validHtml.includes("点击图片放大"));

    const svgHtml = renderToStaticMarkup(
      <AvatarValuePreview value={SAMPLE_SVG_DATA_URI} name="大龙女" />,
    );
    assert.ok(!svgHtml.includes("<img "), "svg data URI must not render <img>");
    assert.ok(!svgHtml.includes("PHN2Zz4"), "must not dump raw svg base64 text");
    assert.ok(svgHtml.includes("格式不受支持或超出 64 KB 限制"));
  });
});

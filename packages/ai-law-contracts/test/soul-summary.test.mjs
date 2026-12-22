import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeSecretarySoul } from "@hikoo-core/ai-law-contracts";

test("SOUL supplies a Markdown title, persona and guidelines before MEMORY fills remaining slots", () => {
  const soul = `<!-- private metadata -->
## **星辰秘书** ##

做一位简洁的 [研发秘书](https://example.test)。
保留原始记录。

~~~md
- 示例资料
~~~

1. 及时交接
2. [x] 核对 \`回执\`
`;
  assert.deepEqual(summarizeSecretarySoul(soul, "- 及时交接\n- 汇报真阻塞\n- 记录取舍\n- 归档"), {
    source: "soul", title: "星辰秘书", persona: "做一位简洁的 研发秘书。 保留原始记录。",
    guidelines: ["及时交接", "核对 回执", "汇报真阻塞", "记录取舍"],
  });
});

test("SOUL summary handles missing parts and truncates the persona at character boundaries", () => {
  const emptySoul = "<!-- hidden -->\n~~~\n# Example\n~~~";
  assert.equal(summarizeSecretarySoul(emptySoul, null), undefined);
  assert.deepEqual(summarizeSecretarySoul(emptySoul, "* 及时交接"), { source: "memory", guidelines: ["及时交接"] });
  assert.deepEqual(summarizeSecretarySoul("- 核对回执", "- 及时交接"), { source: "soul", guidelines: ["核对回执", "及时交接"] });
  assert.deepEqual(summarizeSecretarySoul("# 搭档\n\n🧭指明方向。\n\n- 记下证据", null, {
    maxPersonaChars: 3, maxGuidelines: 0,
  }), { source: "soul", title: "搭档", persona: "🧭指…", guidelines: [] });
  assert.equal([...summarizeSecretarySoul("界".repeat(180)).persona].length, 140);
});

test("a separator preserves the persona and an explicit guideline limit can exceed the default", () => {
  const soul = "# 搭档\n记下当轮进展。\n---\n- 一\n- 二\n- 三\n- 四\n- 五";
  assert.deepEqual(summarizeSecretarySoul(soul, "- 六", { maxGuidelines: 5.9 }), {
    source: "soul", title: "搭档", persona: "记下当轮进展。", guidelines: ["一", "二", "三", "四", "五"],
  });
});

import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { i18n } from "../i18n.js";
import { TokenListInput, formatMarketCategoryLabel } from "./dual-tag-fields.js";
import { DirectoryPickerField, Field, Select, focusFormField } from "./inputs.js";
import { PaperCombobox } from "./paper-combobox.js";
import { ResourceIdField } from "./resource-id-field.js";

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private _text = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  get nodeValue(): string {
    return this._text;
  }

  set nodeValue(val: string) {
    this._text = String(val ?? "");
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(val ?? "");
      return;
    }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (val) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(val)));
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  value = "";
  disabled = false;
  readOnly = false;
  focusCalls: Array<unknown> = [];
  scrollCalls: Array<unknown> = [];
  dataset: Record<string, string> = {};
  style: Record<string, unknown> = {
    setProperty() {},
    removeProperty() {},
    getPropertyValue() {
      return "";
    },
  };

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(val: string) {
    this.attributes.set("class", val);
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === "value") this.value = String(val);
    if (name === "disabled") this.disabled = true;
    if (name === "readonly") this.readOnly = true;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "readonly") this.readOnly = false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  focus(opts?: unknown): void {
    this.focusCalls.push(opts);
  }

  scrollIntoView(opts?: unknown): void {
    this.scrollCalls.push(opts);
  }

  getBoundingClientRect() {
    return { top: 40, left: 20, right: 220, bottom: 74, width: 200, height: 34, x: 20, y: 40, toJSON() {} };
  }

  contains(target: FakeNode | null): boolean {
    let cur: FakeNode | null = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (predicate(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  defaultView: Record<string, unknown> | null = null;

  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }

  createTextNode(text: string): FakeNode {
    return new FakeNode(3, "#text", this, String(text));
  }

  createComment(text: string): FakeNode {
    return new FakeNode(8, "#comment", this, String(text));
  }

  getElementById(id: string): FakeElement | null {
    return this.documentElement.findAll((el) => el.getAttribute("id") === id)[0] ?? null;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

function getReactProps(el: FakeElement): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function withFakeDom<T>(
  fn: (env: { document: FakeDocument; container: FakeElement; setReducedMotion: (v: boolean) => void }) => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "SVGElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) if (key in g) saved.set(key, g[key]);

  class FakeIFrameElement extends FakeElement {}
  let reducedMotion = false;
  const document = new FakeDocument();
  const fakeWindow: Record<string, unknown> = {
    document,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
  document.defaultView = fakeWindow;

  g.window = fakeWindow;
  g.document = document;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const container = document.createElement("div");
  document.body.appendChild(container);
  try {
    return await fn({
      document,
      container,
      setReducedMotion: (v: boolean) => {
        reducedMotion = v;
      },
    });
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

describe("Field reserveMessageSlot", () => {
  it("keeps a single fixed message slot across empty, hint, and error states without remounting", async () => {
    await withFakeDom(async ({ container }) => {
      let setState!: (next: { hint?: string; error?: string; lines?: boolean | 1 | 2 }) => void;

      function Harness() {
        const [st, update] = useState<{ hint?: string; error?: string; lines?: boolean | 1 | 2 }>({
          lines: true,
        });
        setState = update;
        return (
          <Field
            label="Test Field"
            htmlFor="test-input"
            messageId="test-msg"
            hint={st.hint}
            error={st.error}
            reserveMessageSlot={st.lines}
          >
            <input id="test-input" className="sp-input" />
          </Field>
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(<Harness />);
        });

        const fieldEl = container.findAll((el) => el.className.includes("sp-field") && el.tagName === "DIV")[0];
        const slotEl = container.findAll((el) => el.className.includes("sp-field-slot"))[0];
        assert.ok(fieldEl && slotEl);
        assert.equal(slotEl.getAttribute("id"), "test-msg");
        assert.equal(slotEl.getAttribute("data-state"), "empty");
        assert.ok(slotEl.className.includes("sp-field-slot--empty"));
        assert.equal(fieldEl.getAttribute("data-invalid"), null);

        await act(async () => {
          setState({ hint: "Allowed format", lines: 1 });
        });
        assert.equal(container.findAll((el) => el.className.includes("sp-field-slot")).length, 1);
        assert.equal(container.findAll((el) => el.className.includes("sp-field-slot"))[0], slotEl);
        assert.equal(slotEl.getAttribute("data-state"), "hint");
        assert.ok(slotEl.className.includes("sp-field-slot--1"));
        assert.equal(slotEl.textContent, "Allowed format");

        await act(async () => {
          setState({ hint: "Allowed format", error: "Invalid value", lines: 2 });
        });
        assert.equal(container.findAll((el) => el.className.includes("sp-field-slot"))[0], slotEl);
        assert.equal(slotEl.getAttribute("data-state"), "error");
        assert.ok(slotEl.className.includes("sp-field-error"));
        assert.ok(!slotEl.className.includes("sp-field-slot--1"));
        assert.equal(slotEl.getAttribute("title"), "Invalid value");
        assert.equal(fieldEl.getAttribute("data-invalid"), "true");
        assert.equal(slotEl.textContent, "Invalid value");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });
});

describe("ResourceIdField", () => {
  it("validates illegal IDs in real time, defers during IME composition, and applies one-click fix without slot churn", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const keyDownCalls: string[] = [];
        let blurCount = 0;
        let currentVal = "";

        function Harness() {
          const [value, setValue] = useState("");
          currentVal = value;
          return (
            <ResourceIdField
              id="res-id-input"
              value={value}
              onChange={setValue}
              existingIds={["taken-id"]}
              reservedIds={["system-reserved"]}
              minLength={3}
              allowTrailingHyphen={false}
              onKeyDown={(e) => keyDownCalls.push(e.key)}
              onBlur={() => {
                blurCount += 1;
              }}
            />
          );
        }

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(<Harness />);
          });

          const input = container.findAll((el) => el.tagName === "INPUT")[0];
          const slot = container.findAll((el) => el.className.includes("sp-field-slot"))[0];
          assert.ok(input && slot);
          assert.equal(input.getAttribute("aria-invalid"), null);

          // IME composition defers error display until compositionEnd
          await act(async () => {
            const props = getReactProps(input)!;
            (props.onCompositionStart as () => void)();
            (props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "测试ID" } });
          });
          assert.equal(input.getAttribute("aria-invalid"), null, "error must stay deferred during IME composition");

          await act(async () => {
            const props = getReactProps(input)!;
            (props.onCompositionEnd as (e: { currentTarget: { value: string } }) => void)({
              currentTarget: { value: "My_Bad_ID" },
            });
          });
          assert.equal(currentVal, "My_Bad_ID");
          assert.equal(input.getAttribute("aria-invalid"), "true");
          assert.equal(slot.getAttribute("data-state"), "error");
          assert.match(slot.textContent, /小写字母|大写字母/);

          const fixBtn = container.findAll((el) => el.className.includes("sp-id-fix-btn"))[0];
          assert.ok(fixBtn, "expected one-click fix button when illegal input has a valid suggestion");
          assert.match(fixBtn.textContent, /修正/);

          // Click one-click fix -> applies normalized suggestion & clears error without remounting slot
          await act(async () => {
            const onClick = getReactProps(fixBtn)!.onClick as () => void;
            onClick();
          });
          assert.equal(currentVal, "my-bad-id");
          assert.equal(input.getAttribute("aria-invalid"), null);
          assert.equal(container.findAll((el) => el.className.includes("sp-id-fix-btn")).length, 0);
          assert.equal(container.findAll((el) => el.className.includes("sp-field-slot"))[0], slot);

          // Test reservedIds, existingIds, minLength, and allowTrailingHyphen
          for (const [candidate, pattern] of [
            ["taken-id", /已被使用/],
            ["system-reserved", /保留名/],
            ["ab", /至少需要 3/],
            ["abc-", /不能以连字符 - 结尾/],
          ] as const) {
            await act(async () => {
              const props = getReactProps(input)!;
              (props.onChange as (e: { target: { value: string } }) => void)({ target: { value: candidate } });
            });
            assert.equal(input.getAttribute("aria-invalid"), "true", `expected invalid for "${candidate}"`);
            assert.match(slot.textContent, pattern);
          }

          // Test onKeyDown & onBlur forwarding
          await act(async () => {
            const props = getReactProps(input)!;
            (props.onKeyDown as (e: { key: string }) => void)({ key: "Enter" });
            (props.onBlur as () => void)();
          });
          assert.deepEqual(keyDownCalls, ["Enter"]);
          assert.equal(blurCount, 1);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("auto-derives from sourceName, protects prefilled values, and re-enables derivation on resetKey change", async () => {
    await withFakeDom(async ({ container }) => {
      let setProps!: (next: { sourceName: string; resetKey: number; value?: string }) => void;
      let latestId = "";

      function Harness() {
        const [st, update] = useState({ sourceName: "", resetKey: 1 });
        const [id, setId] = useState("prefilled-id");
        latestId = id;
        setProps = (next) => {
          if (next.value !== undefined) setId(next.value);
          update({ sourceName: next.sourceName, resetKey: next.resetKey });
        };
        return (
          <ResourceIdField
            value={id}
            onChange={setId}
            sourceName={st.sourceName}
            resetKey={st.resetKey}
            fallbackPrefix="agent"
          />
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(<Harness />);
        });

        // Prefilled non-empty ID must NOT be overwritten when sourceName changes
        await act(async () => {
          setProps({ sourceName: "My Assistant", resetKey: 1 });
        });
        assert.equal(latestId, "prefilled-id");

        // Changing resetKey with empty value resets protection so sourceName auto-derives cleanly
        await act(async () => {
          setProps({ sourceName: "Code Reviewer", resetKey: 2, value: "" });
        });
        assert.equal(latestId, "code-reviewer");

        // Pure Chinese sourceName yields deterministic valid slug with fallbackPrefix
        await act(async () => {
          setProps({ sourceName: "猫猫架构师", resetKey: 2 });
        });
        assert.match(latestId, /^agent-[a-z0-9]{4,}$/);

        // Manual edit locks auto-derivation until next resetKey
        const input = container.findAll((el) => el.tagName === "INPUT")[0]!;
        await act(async () => {
          const props = getReactProps(input)!;
          (props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "custom-slug" } });
        });
        assert.equal(latestId, "custom-slug");

        await act(async () => {
          setProps({ sourceName: "Another Name", resetKey: 2 });
        });
        assert.equal(latestId, "custom-slug");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });
});

describe("focusFormField", () => {
  it("scrolls and focuses target by id or element and respects reduced motion", async () => {
    await withFakeDom(async ({ document, container, setReducedMotion }) => {
      const input = document.createElement("input");
      input.setAttribute("id", "focus-target");
      container.appendChild(input);

      focusFormField("focus-target");
      assert.deepEqual(input.scrollCalls, [{ behavior: "smooth", block: "center", inline: "nearest" }]);
      assert.deepEqual(input.focusCalls, [{ preventScroll: true }]);

      setReducedMotion(true);
      focusFormField(input as unknown as HTMLElement);
      assert.deepEqual(input.scrollCalls.at(-1), { behavior: "auto", block: "center", inline: "nearest" });

      setReducedMotion(false);
      document.documentElement.setAttribute("data-sp-reduced-motion", "true");
      focusFormField("focus-target");
      assert.deepEqual(input.scrollCalls.at(-1), { behavior: "auto", block: "center", inline: "nearest" });

      // Missing target is a safe no-op
      assert.doesNotThrow(() => focusFormField("non-existent-id"));
      assert.doesNotThrow(() => focusFormField(null));
    });
  });
});

describe("form accessibility and zero-jitter primitives", () => {
  it("distinguishes minLength-only hints from allowTrailingHyphen=false hints on ResourceIdField", async () => {
    const prevLocale = i18n.get();
    i18n.set("en-US");
    try {
      await withFakeDom(async ({ container }) => {
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <div>
                <ResourceIdField id="id-min-only" label="Min Only" value="ab-" onChange={() => {}} minLength={3} />
                <ResourceIdField
                  id="id-strict"
                  label="Strict"
                  value="ab-"
                  onChange={() => {}}
                  minLength={3}
                  allowTrailingHyphen={false}
                />
              </div>,
            );
          });
          const inputs = container.findAll((el) => el.tagName === "INPUT");
          assert.equal(inputs.length, 2);
          assert.equal(inputs[0]!.getAttribute("aria-invalid"), null);
          assert.equal(inputs[1]!.getAttribute("aria-invalid"), "true");

          const slots = container.findAll((el) => el.className.includes("sp-field-slot"));
          assert.equal(slots.length, 2);
          assert.match(slots[0]!.textContent, /3–64/);
          assert.doesNotMatch(slots[0]!.textContent, /end with/i);
          assert.match(slots[1]!.textContent, /hyphen/i);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("forwards aria-invalid and aria-describedby on Select and PaperCombobox", async () => {
    await withFakeDom(async ({ container }) => {
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <div>
              <Select
                id="sel-err"
                value=""
                onChange={() => {}}
                invalid
                ariaDescribedBy="sel-err-msg"
                options={[{ value: "a", label: "Alpha" }]}
              />
              <PaperCombobox
                id="cb-err"
                value=""
                onChange={() => {}}
                ariaInvalid
                ariaDescribedBy="cb-err-msg"
                options={[{ value: "a", label: "Alpha" }]}
              />
            </div>,
          );
        });
        const trigger = container.findAll((el) => el.className.includes("paper-select-trigger"))[0]!;
        assert.equal(trigger.getAttribute("aria-invalid"), "true");
        assert.equal(trigger.getAttribute("aria-describedby"), "sel-err-msg");

        const combobox = container.findAll((el) => el.getAttribute("role") === "combobox")[0]!;
        assert.equal(combobox.getAttribute("aria-invalid"), "true");
        assert.equal(combobox.getAttribute("aria-describedby"), "cb-err-msg");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("renders DirectoryPickerField note outside the bordered box only when note or error is present", async () => {
    await withFakeDom(async ({ container }) => {
      const root = createRoot(container as unknown as Element);
      function Harness({ note }: { note?: string }) {
        const [val, setVal] = useState("");
        return <DirectoryPickerField id="dir-test" value={val} onChange={setVal} note={note} />;
      }
      try {
        await act(async () => {
          root.render(<Harness />);
        });
        const getField = () => container.findAll((el) => el.className.includes("sp-directory-field"))[0]!;
        const getBox = () => container.findAll((el) => el.className.split(/\s+/).includes("sp-directory"))[0]!;
        const getNote = () => container.findAll((el) => el.className.includes("sp-directory-note"));
        const getInput = () => container.findAll((el) => el.tagName === "INPUT")[0]!;

        assert.ok(getField());
        assert.ok(getBox());
        assert.equal(getNote().length, 0);
        assert.equal(getInput().getAttribute("aria-describedby"), null);

        await act(async () => {
          const props = getReactProps(getInput())!;
          (props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "relative/path" } });
        });
        await act(async () => {
          const props = getReactProps(getInput())!;
          (props.onBlur as () => void)();
        });

        assert.equal(getNote().length, 1);
        assert.equal(getNote()[0]!.getAttribute("data-state"), "error");
        assert.equal(getNote()[0]!.parentNode, getField());
        assert.notEqual(getNote()[0]!.parentNode, getBox());
        assert.equal(getInput().getAttribute("aria-invalid"), "true");
        assert.equal(getInput().getAttribute("aria-describedby"), getNote()[0]!.getAttribute("id"));

        await act(async () => {
          const props = getReactProps(getInput())!;
          (props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "/valid/path" } });
        });
        assert.equal(getNote().length, 0);
        assert.equal(getInput().getAttribute("aria-invalid"), null);
        assert.equal(getInput().getAttribute("aria-describedby"), null);

        await act(async () => {
          root.render(<Harness note="目录说明" />);
        });
        assert.equal(getNote().length, 1);
        assert.equal(getNote()[0]!.getAttribute("data-state"), "note");
        assert.equal(getNote()[0]!.parentNode, getField());
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("localizes official market category display labels and combobox options without leaking Chinese in EN", async () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("en-US");
      assert.equal(formatMarketCategoryLabel("秘书"), "Secretary");
      assert.equal(formatMarketCategoryLabel("研发"), "R&D");
      assert.equal(formatMarketCategoryLabel("custom-tag"), "custom-tag");

      await withFakeDom(async ({ document, container }) => {
        const root = createRoot(container as unknown as Element);
        let committed: string[] = [];
        function Harness() {
          const [vals, setVals] = useState<string[]>([]);
          return (
            <TokenListInput
              id="cat-en"
              values={vals}
              options={["秘书", "研发"]}
              presets={["秘书", "研发"]}
              allowCustom={false}
              formatLabel={formatMarketCategoryLabel}
              onChange={(next) => {
                committed = next;
                setVals(next);
              }}
            />
          );
        }
        try {
          await act(async () => {
            root.render(<Harness />);
          });
          const input = container.findAll((el) => el.getAttribute("role") === "combobox")[0]!;
          await act(async () => {
            const props = getReactProps(input)!;
            (props.onFocus as () => void)();
          });
          const opts = document.body.findAll((el) => el.getAttribute("role") === "option");
          assert.equal(opts.length, 2);
          for (const opt of opts) {
            assert.doesNotMatch(opt.textContent, /[\u4e00-\u9fff]/);
            assert.doesNotMatch(opt.getAttribute("aria-label") ?? "", /[\u4e00-\u9fff]/);
          }
          assert.equal(opts[0]!.getAttribute("aria-label"), "Secretary");
          await act(async () => {
            const props = getReactProps(opts[0]!)!;
            (props.onClick as () => void)();
          });
          assert.deepEqual(committed, ["秘书"]);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      i18n.set("zh-CN");
      assert.equal(formatMarketCategoryLabel("秘书"), "秘书");
      assert.equal(formatMarketCategoryLabel("研发"), "研发");
    } finally {
      i18n.set(prevLocale);
    }
  });
});

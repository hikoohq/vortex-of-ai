import * as assert from "node:assert/strict";
import { test } from "node:test";
import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarketCatalogList } from "./market-catalog-list.js";
import { MarketInstallPanel } from "./market-install-panel.js";
import { marketPin, type MarketRevocation } from "./market-model.js";
import { PaperSelect, type PaperSelectProps } from "./paper-select.js";
import type { MarketPin, MarketRelease } from "./market-preview-model.js";

const id = "channels/example";
const advisory: MarketRevocation = { severity: "advisory", reason: "Update the test channel", fixedVersion: "1.0.2" };
const release = (version: string, commit: string, revocation?: MarketRevocation): MarketRelease => ({
  id, version, commit_sha: commit.repeat(40), content_sha256: "0".repeat(64), revocation,
});
const noop = () => {};

function findVersionSelect(node: ReactNode): ReactElement<PaperSelectProps> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findVersionSelect(child);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  if (node.type === PaperSelect) return node as ReactElement<PaperSelectProps>;
  return findVersionSelect(node.props.children);
}

test("catalog cards show the advisory reason and repair in expanded and compact views", () => {
  const item = { ...release("1.0.1", "a", advisory), type: "channel", name: "Example", summary: "", source: "community" };
  for (const [selectionKey, density] of [[undefined, "expanded"], [id, "compact"]] as const) {
    const html = renderToStaticMarkup(<MarketCatalogList title="Market" catalog={{ items: [item] }}
      selectionKey={selectionKey} loading={false} error="" onRefresh={noop} onOpen={noop}/>);
    assert.ok(html.includes('data-variant="' + density + '"'));
    assert.ok(html.includes("安全通告"));
    assert.ok(html.includes(advisory.reason));
    assert.ok(html.includes("修复版本 1.0.2"));
  }
  const priorCatalog = { items: [{ ...item, revocation: undefined }] };
  const previous = renderToStaticMarkup(<MarketCatalogList title="Market" catalog={priorCatalog}
    loading={false} error="" onRefresh={noop} onOpen={noop}/>);
  assert.ok(previous.includes('data-card-key="' + id + '"'));
  assert.doesNotMatch(previous, /market-card-notice/);
});

test("repair and historical previews offer only clear and advisory releases", () => {
  const critical = release("0.9.0", "c", { severity: "critical", reason: "Revoked test release" });
  const warned = release("1.0.0", "b", advisory);
  const withdrawn = release("1.0.1", "a", { severity: "yank", reason: "Withdrawn test build", fixedVersion: "1.0.2" });
  const repair = release("1.0.2", "d");
  const versions = [critical, warned, withdrawn, repair];
  const expectedChoices = [
    { release: warned, label: "1.0.0 · bbbbbbbbbb" },
    { release: repair, label: "1.0.2 · dddddddddd" },
  ];

  for (const selected of versions) {
    const picked: MarketPin[] = [];
    let selectEl: ReactElement<PaperSelectProps> | undefined;
    function CaptureInstallPanel(props: ComponentProps<typeof MarketInstallPanel>) {
      const tree = MarketInstallPanel(props);
      selectEl = findVersionSelect(tree);
      return tree;
    }
    const html = renderToStaticMarkup(<CaptureInstallPanel pin={marketPin(selected)} versions={versions} active
      installer={null} onSelect={pin => picked.push(pin)} onInstalled={noop} onCancel={noop} onBusy={noop}/>);

    assert.ok(selectEl, "expected real PaperSelect version selector");
    assert.equal(selectEl.props.label, "选择版本");
    assert.equal(selectEl.props.allowEmpty, false);
    const selectableOptions = selectEl.props.options.filter(option => !option.disabled);
    assert.deepEqual(selectableOptions.map(option => option.label), expectedChoices.map(choice => choice.label));

    const readOnly = selected === critical || selected === withdrawn;
    assert.equal(html.includes("只读预览"), readOnly);
    if (readOnly) {
      assert.deepEqual(selectEl.props.values, []);
      assert.equal(selectEl.props.placeholder, `链接指定的快照 · ${selected.version}`);
      assert.ok(html.includes(`aria-label="选择版本: 链接指定的快照 · ${selected.version}"`));
      assert.ok(html.includes(selected.commit_sha));
      assert.ok(html.includes(selected.revocation!.reason));
    } else {
      const expectedIndex = expectedChoices.findIndex(choice => choice.release === selected);
      assert.deepEqual(selectEl.props.values, [String(expectedIndex)]);
      assert.ok(html.includes(`aria-label="选择版本: ${expectedChoices[expectedIndex].label}"`));
    }

    // Empty / cleared values must never select a fallback release.
    selectEl.props.onChange([]);
    selectEl.props.onChange([""]);
    assert.deepEqual(picked, []);

    // Selecting each offered option switches to the exact pinned release.
    for (const option of selectableOptions) {
      selectEl.props.onChange([option.value]);
    }
    assert.deepEqual(picked, expectedChoices.map(choice => marketPin(choice.release)));
  }
});

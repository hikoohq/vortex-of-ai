import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveReaderEscapeAction } from "./transcript-reader-page.js";
import {
  filterHistorianSessionPickerItems,
  type HistorianSessionPickerItem,
} from "./historian-session-picker.js";
import {
  supportsDesktopDirectory,
  supportsDesktopLaunch,
  supportsTuiLaunch,
  supportsTuiResume,
  tuiLaunchUnsupportedHint,
} from "./tui-support.js";

describe("#6 TranscriptReaderPage layered Escape resolution", () => {
  const base = {
    open: true,
    scopeActive: true,
    defaultPrevented: false,
    isComposing: false,
    dialogStackSize: 0,
    overlayCount: 0,
    metaOpen: false,
  };

  it("closes metadata drawer first, then navigates back on second Escape", () => {
    assert.equal(resolveReaderEscapeAction({ ...base, metaOpen: true }), "close-meta");
    assert.equal(resolveReaderEscapeAction({ ...base, metaOpen: false }), "back");
  });

  it("blocks Escape when closed, hidden tab scope, composing, or any dialog/overlay is active", () => {
    assert.equal(resolveReaderEscapeAction({ ...base, open: false }), "none");
    assert.equal(resolveReaderEscapeAction({ ...base, scopeActive: false }), "none");
    assert.equal(resolveReaderEscapeAction({ ...base, defaultPrevented: true }), "none");
    assert.equal(resolveReaderEscapeAction({ ...base, isComposing: true }), "none");
    assert.equal(resolveReaderEscapeAction({ ...base, dialogStackSize: 1 }), "none");
    assert.equal(resolveReaderEscapeAction({ ...base, overlayCount: 1 }), "none");
  });
});

describe("#7 HistorianSessionPicker pure filtering", () => {
  const items: HistorianSessionPickerItem[] = [
    {
      id: "rec:1",
      title: "Architecture review",
      sourceKind: "workspace",
      sourceLabel: "项目组",
      workspaceId: "ws-alpha",
      workspaceName: "Alpha",
      targetId: "codex-cli",
      subtitle: "lead · auth flow",
    },
    {
      id: "nat:2",
      title: "Fix Safari scroll bug",
      sourceKind: "native",
      sourceLabel: "本机原生",
      targetId: "claude-code-cli",
      subtitle: "css overflow check",
    },
    {
      id: "rec:3",
      title: "Desktop triage",
      sourceKind: "standalone",
      sourceLabel: "工作台",
      workspaceId: "ws-beta",
      workspaceName: "Beta",
      targetId: "antigravity-desktop",
    },
  ];

  it("filters by query, sourceKind, workspaceId, and targetId cumulatively", () => {
    assert.equal(
      filterHistorianSessionPickerItems(items, { query: "", sourceKind: "", workspaceId: "", targetId: "" }).length,
      3,
    );
    assert.deepEqual(
      filterHistorianSessionPickerItems(items, { query: "safari", sourceKind: "", workspaceId: "", targetId: "" }).map(
        (i) => i.id,
      ),
      ["nat:2"],
    );
    assert.deepEqual(
      filterHistorianSessionPickerItems(items, { query: "", sourceKind: "workspace", workspaceId: "ws-alpha", targetId: "codex-cli" }).map(
        (i) => i.id,
      ),
      ["rec:1"],
    );
    assert.deepEqual(
      filterHistorianSessionPickerItems(items, { query: "auth", sourceKind: "native", workspaceId: "", targetId: "" }),
      [],
    );
  });
});

describe("#8 capability-driven launch helpers (zero targetId whitelist)", () => {
  it("evaluates TUI launch/resume and desktop launch/directory purely from adapter capabilities", () => {
    assert.equal(supportsTuiLaunch({ openTui: true }), true);
    assert.equal(supportsTuiLaunch({ openTui: false }), false);
    assert.equal(supportsTuiLaunch(undefined), false);
    assert.equal(supportsTuiLaunch(null), false);

    assert.equal(supportsTuiResume({ openTui: true, tuiResume: true }), true);
    assert.equal(supportsTuiResume({ openTui: true, tuiResume: false }), false);
    assert.equal(supportsTuiResume({ openTui: false, tuiResume: true }), false);
    assert.equal(supportsTuiResume(undefined), false);

    assert.equal(supportsDesktopLaunch({ openDesktop: true }), true);
    assert.equal(supportsDesktopLaunch({ openDesktop: false }), false);
    assert.equal(supportsDesktopLaunch(undefined), false);

    assert.equal(supportsDesktopDirectory({ openDesktop: true }), true);
    assert.equal(supportsDesktopDirectory({ openDesktop: true, openDesktopDirectory: true }), true);
    assert.equal(supportsDesktopDirectory({ openDesktop: true, openDesktopDirectory: false }), false);
    assert.equal(supportsDesktopDirectory({ openDesktop: false, openDesktopDirectory: true }), false);

    assert.equal(/Claude Code \/ Codex \/ OpenCode/.test(tuiLaunchUnsupportedHint()), false);
  });
});

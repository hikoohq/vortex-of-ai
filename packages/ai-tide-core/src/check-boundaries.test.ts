import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const plugin = "@hikoo-plugins/boundary-fixture";

async function fixture(t: TestContext, name = plugin, allowlist = {}) {
  const root = await mkdtemp(join(tmpdir(), "check-boundaries-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["src", "node_modules"]) await mkdir(join(root, dir));
  const typescript = createRequire(import.meta.url).resolve("typescript/package.json");
  await symlink(dirname(typescript), join(root, "node_modules/typescript"), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ name }));
  const script = join(root, "check-boundaries.mjs");
  await copyFile(fileURLToPath(new URL("../scripts/check-boundaries.mjs", import.meta.url)), script);
  await writeFile(join(root, "constitution-allowlist.json"), JSON.stringify(allowlist));
  const put = async (file: string, text: string) => {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  const verify = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
  const pass = (...args: string[]) => {
    const result = verify(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const fail = (...args: string[]) => {
    const result = verify(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Boundary check FAILED/);
    return result.stderr;
  };
  return { put, pass, fail, root };
}

test("plugin quota UI requires a quota stylesheet import", async t => {
  const { put, pass, fail, root } = await fixture(t);
  const css = "ui/src/styles.css", source = "ui/src/detail/Detail.tsx";
  const styles = "@hikoo-core/ai-weaver-ui/styles/";

  await put(source, "// IdentityWorkbench\nexport const caption = 'QuotaMetricGrid';");
  pass();
  await put(source, 'import { QuotaInlineBadge as Badge } from "@hikoo-core/ai-weaver-ui/react";\nexport const card = <Badge />;');
  assert.match(fail(), /\[QUOTA STYLE\]/);
  await put(css, `/* @import "${styles}quota-components.css"; */`);
  assert.match(fail(), /\[QUOTA STYLE\]/);
  await put(css, `@import url('${styles}all.css');`);
  pass();
  await rm(join(root, source));
  await put(css, `@import "${styles}identity-workbench.css";`);
  assert.match(fail(), /\[QUOTA STYLE\]/);
  await put(css, `@import "${styles}identity-workbench.css";\n@import "${styles}quota-components.css";`);
  pass();
});

test("plugin UI checks native controls, overlays, error output and save bars", async t => {
  const { put, pass, fail } = await fixture(t);
  await put("ui/src/main.tsx", "window.__vortexShell.invoke('ready');");
  await put("ui/src/Detail.tsx", `
    import { createPortal as mount } from "react-dom";
    import { createPortal as unused } from "react-dom";
    const controls = <><select /><datalist /><dialog /></>;
    confirm("Continue?"); window.alert("Stopped"); globalThis["prompt"]("Name");
    window["__vortexShell"].invoke("ready");
    mount(controls, document.body);
    ReactDOM.createPortal(controls, document.body);
    const errors = <p>{err?.message}{String(error)}</p>;
    setState({ error: error["message"] });
    setState(previous => ({ ...previous, message: err.message }));
    setState(function (previous) { return { ...previous, message: error.message }; });
    toast.push({ text: "Failed: " + err.message });
    const bar = <div className="custom-save-bar"><PageSaveBar dirty onSave={save} /></div>;
  `);
  const output = fail();
  for (const [label, count] of [
    ["NATIVE CONTROL", 2], ["BRIDGE", 1], ["NATIVE DIALOG", 4], ["RAW PORTAL", 3], ["RAW ERROR", 6], ["SAVE BAR", 2],
  ] as const) {
    assert.equal(output.split(`[${label}]`).length - 1, count, output);
  }
  assert.doesNotMatch(fail("--no-native-select", "ui/src"), /\[(BRIDGE|NATIVE DIALOG|RAW PORTAL|RAW ERROR|SAVE BAR)\]/);

  await put("ui/src/Detail.tsx", `
    import { formatVortexErrorDetail as diagnostic, usePageDraftState as useDraft } from "@hikoo-core/ai-weaver-ui/react";
    function Detail() {
      const draft = useDraft(initial);
      return <><PopoverPortal /><ConfirmDialog /><ActionableErrorNotice error={err} />
        <span>{formatVortexError(err.message)}</span><PageSaveBar dirty={draft.dirty} onSave={save} /></>;
    }
    localActions.confirm();
    setState({ error: error.message === "offline" ? "Offline" : "Unknown" });
    setState(previous => ({ ...previous, message: formatVortexError(err.message) }));
    setState(previous => { console.debug(err.message); return previous; });
    readLater(() => err.message);
    toast.push({ text: diagnostic(error) });
    console.debug(error.message);
  `);
  await put("ui/src/Save.tsx", `
    export const Save = (props) => (<PageSaveBar {...props} />);
    export function ControlledSave({ dirty, onSave }) { return <PageSaveBar dirty={dirty} onSave={onSave} />; }
  `);
  pass();
});

test("UI checks same-file browser and portal aliases in their binding scope", async t => {
  const { put, pass, fail } = await fixture(t);
  const file = "ui/src/Aliases.tsx";
  const localCalls = `
    function localMembers(window, DOM) {
      const { confirm: ask } = window;
      const { createPortal: mount } = DOM;
      ask(); mount();
    }
    function shadowed(key, ask, mount) {
      window[key]; globalThis[key];
      ask(); mount();
    }
  `;
  await put("ui/src/main.tsx", 'const key = "__vortexShell"; window[key].invoke("ready");');
  await put(file, `
    import * as DOM from "react-dom";
    const key = "location";
    window[key]; globalThis[key];
    const local = { confirm: () => true, createPortal: () => null };
    const { confirm: ask, createPortal: mount } = local;
    ask(); mount();
    ${localCalls}
  `);
  pass();

  await put(file, `
    import * as DOM from "react-dom";
    const bridge = "__vortexShell" as const;
    const key = bridge;
    window[key].invoke("ready");
    globalThis[key].invoke("ready");
    const { confirm: ask } = window;
    const { ["prompt"]: requestName } = globalThis;
    ask("Continue?");
    requestName?.("Your name");
    DOM.createPortal(<div />, document.body);
    const { createPortal: mount } = DOM;
    mount(<div />, document.body);
    ${localCalls}
  `);
  const output = fail();
  for (const label of ["BRIDGE", "NATIVE DIALOG", "RAW PORTAL"]) {
    assert.equal(output.split(`[${label}]`).length - 1, 2, output);
  }
});

test("save bar forwarding requires parameters and bindings without defaults", async t => {
  const { put, pass, fail } = await fixture(t);
  const file = "ui/src/Save.tsx";
  await put(file, `
    const Forward = ({ dirty: changed, onSave, ...props }) => <PageSaveBar {...props} dirty={changed} onSave={onSave} />;
    function Explicit(props) { return <PageSaveBar dirty={props.dirty} onSave={props["onSave"]} />; }
  `);
  pass();

  await put(file, `
    const Both = ({ dirty = true, onSave = () => {} } = {}) => <PageSaveBar dirty={dirty} onSave={onSave} />;
    const Property = ({ dirty = true, onSave }) => <PageSaveBar dirty={dirty} onSave={onSave} />;
    const Parameter = (props = {}) => <PageSaveBar {...props} />;
    const Nested = ({ dirty, onSave, options: { mode = "create" } }) => <PageSaveBar dirty={dirty} onSave={onSave} />;
  `);
  const output = fail();
  assert.equal(output.split("[SAVE BAR]").length - 1, 4, output);
});

test("plugin styles and backend check CSS tokens and statically known error copy", async t => {
  const { put, pass, fail } = await fixture(t);
  await put("ui/styles.css", ":root { --sp-text: #abc; z-index: 9; }");
  await put("ui/theme/nested.css", `
    /* .comment { color: #bad; transition: all 100ms; z-index: 99; } */
    .private-savebar { color: #fc0; transition: opacity 1s, 200ms all; z-index: 1201; }
    .drawer { z-index: var(--unrelated, 1); }
    .card { &:hover { opacity: .7; } color: #abc; }
    .layer { & button { opacity: .8; } z-index: 999; }
  `);
  await put("src/reject.ts", `
    const messages = { english: "Pick a directory.", chinese: "请选一个目录。" } as const;
    const details = { userFacing: true } as const;
    function report(key, flag) {
      invalidArgument("Unexpected value.", { userFacing: true });
      invalidArgument(\`Unknown directory: \${key}\`, { userFacing: true });
      invalidArgument(messages[key], details);
      new VortexError("INVALID_ARGUMENT", messages.english, details);
      invalidArgument(messages["chinese"], details);
      invalidArgument(flag ? "Missing directory" : messages.chinese, details);
      invalidArgument(flag ? messages.chinese : "Invalid directory", details);
      invalidArgument(\`\${messages[key]}\`, details);
      invalidArgument(\`\${flag ? messages.chinese : messages.english}\`, details);
    }
  `);
  const output = fail();
  for (const [label, count] of [["CSS TOKEN", 4], ["CSS Z-INDEX", 4], ["USER-FACING EN", 8], ["SAVE BAR", 1]] as const) {
    assert.equal(output.split(`[${label}]`).length - 1, count, output);
  }

  await put("ui/theme/nested.css", `
    /* .comment { color: #bad; transition: all 100ms; z-index: 99; } */
    #abc { color: var(--sp-text); transition: opacity 100ms, color 1s; z-index: var(--sp-z-modal) !important; }
    .layout > .sp-page-save-bar { filter: url(#fade); z-index: inherit; }
    .card { &:hover { opacity: .7; } color: var(--sp-text); }
    .layer { & button { opacity: .8; } z-index: var(--sp-z-modal); }
  `);
  await put("package.json", JSON.stringify({
    name: plugin, scripts: { build: "node ./node_modules/@hikoo-core/ai-tide-core/scripts/build-ui.mjs" },
  }));
  await put("src/reject.ts", `
    const messages = { english: "Pick a directory.", chinese: "请选择目录 (Home)。" } as const;
    invalidArgument(messages.chinese, { userFacing: true });
    invalidArgument(messages.english, { userFacing: false });
    invalidArgument(messages.english, { code: "DIR_INVALID" });
    invalidArgument(flag ? "请选择文件。" : messages.chinese, { userFacing: true });
    invalidArgument(\`Home: \${messages.chinese}\`, { userFacing: true });
    invalidArgument(\`目录错误：\${flag ? messages.english : "Invalid directory"}\`, { userFacing: true });
  `);
  pass();
});

test("monorepo scans core sources and both UI packages with zero legacy allowances", async t => {
  const { put, pass, fail } = await fixture(t, "vortex-of-ai", {
    "vortex-of-ai": { G7: { "packages/core/src/errors.ts": 1 } },
  });
  const shell = "packages/ai-sky-shell/desktop/ui-src", weaver = "packages/ai-weaver-ui";
  const portal = 'import { createPortal } from "react-dom"; createPortal(<div />, document.body);';
  await put(`${shell}/BookShellApp.tsx`, portal);
  await put(`${shell}/main.tsx`, "window[VORTEX_BRIDGE_GLOBAL].invoke('ready');");
  await put(`${shell}/styles.css`, ".shell { z-index: var(--sp-z-header); }");
  await put(`${weaver}/src/react/popover.tsx`, portal);
  await put(`${weaver}/src/react/page-save-bar.tsx`, 'export const PageSaveBar = () => <div className="sp-page-save-bar" />;');
  await put(`${weaver}/styles/theme.css`, ":root { --sp-text: #aeaeae; z-index: 0; }");
  pass();

  await put(`${weaver}/src/react/Feature.tsx`, portal);
  await put(`${weaver}/styles/other.css`, ".x { transition: all 100ms; }");
  await put(`${shell}/extra.css`, ".x { color: #abc; z-index: 9; }");
  await put("packages/core/src/errors.ts", 'invalidArgument("Unexpected error.", { userFacing: true });');
  const output = fail();
  assert.match(output, /\[RAW PORTAL\] packages\/ai-weaver-ui\/src\/react\/Feature.tsx:/);
  assert.match(output, /\[CSS TOKEN\] packages\/ai-weaver-ui\/styles\/other.css:/);
  assert.match(output, /\[CSS TOKEN\] packages\/ai-sky-shell\/desktop\/ui-src\/extra.css:/);
  assert.match(output, /\[CSS Z-INDEX\] packages\/ai-sky-shell\/desktop\/ui-src\/extra.css:/);
  assert.match(output, /\[USER-FACING EN\] packages\/core\/src\/errors.ts:/);
});

test("legacy plugin allowances are capped by package, rule and file", async t => {
  const legacy = "ui/src/Legacy.tsx";
  const { put, pass, fail } = await fixture(t, plugin, { [plugin]: { G3: { [legacy]: 1 } } });
  const portal = 'import { createPortal } from "react-dom";\ncreatePortal(<div />, document.body);';
  await put(legacy, portal);
  pass();
  await put(legacy, `${portal}\ncreatePortal(<div />, document.body);`);
  assert.match(fail(), /\[RAW PORTAL\] ui\/src\/Legacy.tsx:3:/);
  await put(legacy, `${portal}\nwindow.alert("legacy file, new violation");`);
  assert.match(fail(), /\[NATIVE DIALOG\] ui\/src\/Legacy.tsx:3:/);
  await put(legacy, portal);
  await put("ui/src/New.tsx", portal);
  assert.match(fail(), /\[RAW PORTAL\] ui\/src\/New.tsx:2:/);
  await put("package.json", JSON.stringify({ name: "@other/plugin" }));
  assert.match(fail(), /\[RAW PORTAL\] ui\/src\/Legacy.tsx:2:/);
});

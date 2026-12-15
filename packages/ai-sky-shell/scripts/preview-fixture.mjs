// Build Sky Shell, then run from the Vortex root:
// pnpm --filter @hikoo-core/ai-sky-shell exec electron --force-device-scale-factor=2 scripts/preview-fixture.mjs --fixture-output=<absolute-output-dir> [--hold]
// The fixture uses a synthetic Groups document and its actual preload/IPC. --hold keeps the window open for screenshots.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import electron from "electron";
import { SKY_IPC } from "../dist/channels.js";
import { invalidatePluginPages, pluginPage } from "../dist/plugin-page.js";
import { prepareSkyProtocol } from "../dist/protocol.js";
import { launchSkyShell } from "../dist/shell.js";

const { app } = electron;
async function run() {
  const outputFlag = "--fixture-output=";
  const target = process.argv.find(arg => arg.startsWith(outputFlag))?.slice(outputFlag.length);
  if (!target || !isAbsolute(target)) throw new Error("Pass an absolute fixture output directory.");
  mkdirSync(target, { recursive: true });
  const root = mkdtempSync(join(target, "a-s6-"));
  const profile = { HOME: "home", HIKOO_HOME: "hikoo-home", HIKOO_PRIVATE_HOME: "private-home", TMPDIR: "tmp" };
  for (const [key, directory] of Object.entries(profile)) {
    process.env[key] = join(root, directory);
    mkdirSync(process.env[key]);
  }
  const userData = join(root, "user-data");
  mkdirSync(userData);
  app.setName("Hikoo Preview Fixture");
  app.setPath("home", process.env.HOME);
  app.setPath("userData", userData);
  app.setPath("sessionData", userData);
  app.commandLine.appendSwitch("force-device-scale-factor", "2");
  prepareSkyProtocol(electron.protocol);

  const pluginId = "hikoo.as-ai-has-written";
  const manifest = { id: pluginId, name: "Groups preview fixture", kind: "capability", version: "1.0.0",
    manifestVersion: 1, protocolMajor: 1, privileges: ["groups"], ui: { entry: "ui/index.html", modes: ["embedded"] } };
  const checkingManifest = Promise.withResolvers(), allowManifest = Promise.withResolvers();
  let pauseManifest = false;
  const throne = {
    async getPluginManifest(id) {
      if (id !== pluginId) return;
      if (pauseManifest) { checkingManifest.resolve(); await allowManifest.promise; }
      return manifest;
    },
    getPluginBaseDir: id => id === pluginId ? root : undefined,
    listPlugins: () => [], listCapabilities: () => [], async call() {}, async callCapability() {},
  };
  const lateMount = Promise.withResolvers();
  const handle = electron.ipcMain.handle.bind(electron.ipcMain);
  electron.ipcMain.handle = (channel, listener) => handle(channel, async (event, ...args) => {
    const result = await listener(event, ...args);
    if (channel === SKY_IPC.INVOKE && args[0] === "preview.mount" && args[1]?.workspaceId === "stale") lateMount.resolve(result);
    return result;
  });
  const server = createServer((request, response) => {
    const preview = request.url?.startsWith("/preview");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; object-src 'none'" }).end(preview
      ? '<body style="background:#163f4a;color:#fff;font:20px system-ui"><h2>Localhost preview</h2><p>Viewport screenshot</p><div style="height:2400px"></div>Beyond the viewport</body>'
      : '<body style="background:#f4efe4;font:16px system-ui"><strong>Hikoo · Groups preview fixture</strong></body>');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const previewUrl = origin + "/preview";
  const page = `<!doctype html><meta charset="utf-8">
<body style="background:#ece6d8;font:15px system-ui">
  <h2>如 AI 所书</h2>
  <button data-overlay="confirm">ConfirmDialog</button>
  <button data-overlay="drawer">Drawer</button>
  <div id="pane" style="position:absolute;left:330px;top:72px;width:280px;height:250px;outline:2px solid #a15728"></div>
  <dialog id="confirm">Confirm dialog over the preview <button data-overlay="">Dismiss</button></dialog>
  <aside id="drawer" role="dialog" hidden style="position:absolute;left:290px;right:0;top:40px;bottom:0;background:#fff;padding:24px">
    Drawer over the preview <button data-overlay="">Dismiss</button>
  </aside>
  <script src="./overlay.js"></script>
</body>`;
  const overlayScript = `
const confirmDialog = document.getElementById("confirm"), drawer = document.getElementById("drawer");
async function overlay(kind) {
  if (kind === "confirm") confirmDialog.showModal();
  else if (confirmDialog.open) confirmDialog.close();
  drawer.hidden = kind !== "drawer";
  await window.__vortexShell.setViewKeepAlive(Boolean(kind), kind || "", Boolean(kind));
}
for (const button of document.querySelectorAll("[data-overlay]")) button.addEventListener("click", () => overlay(button.dataset.overlay));
confirmDialog.addEventListener("cancel", () => overlay());
`;
  mkdirSync(join(root, "ui"));
  await Promise.all([writeFile(join(root, "ui/index.html"), page), writeFile(join(root, "ui/overlay.js"), overlayScript)]);
  let shell;
  try {
    shell = await launchSkyShell({ electron, throne, userDataDir: userData,
      entry: { mode: "main", appId: "hikoo.preview-fixture", title: "Hikoo Preview Fixture", entryUrl: origin, width: 1080, height: 760 } });
    const { window, views } = shell;
    if (!window.isVisible()) window.show();
    const entry = await pluginPage(throne, pluginId), parent = { x: 96, y: 100, width: 850, height: 550 };
    await views.mount({ id: "groups-fixture", pluginId, url: entry.url, bounds: parent, visible: true });
    const embedded = window.contentView.children.find(view => view.webContents?.getURL() === entry.url);
    embedded.webContents.setZoomFactor(1.25);
    const evaluate = code => embedded.webContents.executeJavaScript(code);
    const invoke = (method, params) =>
      evaluate(`window.__vortexShell.invoke(${JSON.stringify(method)}, ${JSON.stringify(params)})`);
    const { bounds, dpr } = await evaluate(`(() => {
      const { x, y, width, height } = document.getElementById("pane").getBoundingClientRect();
      return { bounds: { x, y, width, height }, dpr: devicePixelRatio };
    })()`);
    const zoom = embedded.webContents.getZoomFactor();
    assert.equal(zoom, 1.25);
    assert.equal(dpr / zoom, 2);
    async function mount() {
      const { previewId } = await invoke("preview.mount", { workspaceId: "fixture", url: previewUrl });
      await invoke("preview.setBounds", { previewId, bounds });
      await invoke("preview.show", { previewId });
      return { previewId };
    }
    const target = await mount();
    const native = window.contentView.children.find(view => view.webContents?.getURL() === previewUrl);
    const x = Math.ceil(parent.x + bounds.x * zoom), y = Math.ceil(parent.y + bounds.y * zoom);
    assert.deepEqual(native.getBounds(), { x, y,
      width: Math.floor(parent.x + (bounds.x + bounds.width) * zoom) - x,
      height: Math.floor(parent.y + (bounds.y + bounds.height) * zoom) - y });
    assert.equal(await native.webContents.executeJavaScript("typeof window.__vortexShell"), "undefined");
    await native.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const { dataUrl, width, height } = await invoke("preview.capture", target);
    assert.match(dataUrl, /^data:image\/png;base64,/);
    const viewport = native.getBounds();
    assert.deepEqual([width, height], [viewport.width * 2, viewport.height * 2]);
    const screenshot = join(root, "A-S6-viewport.png");
    await writeFile(screenshot, Buffer.from(dataUrl.split(",")[1], "base64"));
    for (const overlay of ["confirm", "drawer"]) {
      await evaluate(`overlay(${JSON.stringify(overlay)})`);
      assert.equal(native.getVisible(), false, overlay);
      await evaluate("overlay()");
      assert.equal(native.getVisible(), true, overlay);
    }
    invalidatePluginPages(throne, pluginId);
    pauseManifest = true;
    void invoke("preview.mount", { workspaceId: "stale", url: previewUrl }).catch(() => {});
    await checkingManifest.promise;
    const reloaded = once(embedded.webContents, "did-finish-load", { signal: AbortSignal.timeout(5_000) });
    embedded.webContents.reload();
    await reloaded;
    pauseManifest = false;
    allowManifest.resolve();
    const stale = await lateMount.promise;
    assert.equal(stale?.error?.code, "FORBIDDEN");
    assert.ok(!window.contentView.children.some(view => view.webContents?.getURL() === previewUrl));
    const fresh = await mount();
    assert.ok(window.contentView.children.some(view => view.webContents?.getURL() === previewUrl && view.getVisible()));
    console.log(JSON.stringify({ screenshot, zoom, dpr, bounds: viewport, image: { width, height },
      hiddenBy: ["confirm", "drawer"], staleMount: stale.error.code }));
    if (process.argv.includes("--hold")) await once(window, "closed");
    else {
      await invoke("preview.dispose", fresh);
      assert.ok(!window.contentView.children.some(view => view.webContents?.getURL() === previewUrl));
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await shell?.close();
    server.closeAllConnections();
    server.close();
    app.exit(process.exitCode ?? 0);
  }
}
void run().catch(error => { console.error(error); app.exit(1); });

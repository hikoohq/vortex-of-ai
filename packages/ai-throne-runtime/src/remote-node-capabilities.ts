import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir, release, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { REMOTE_SUPPORTED_FEATURES, type IdentitiesListResult, type MountedTargetEnvironment, type NodeCapabilitiesProfile,
  type RemoteGatewayConfig, type RemoteTargetsListResult } from "@hikoo-core/ai-law-contracts";
import { probeWorkspaceSandbox } from "@hikoo-core/ai-scroll-spec";
import { ensureMacLoginShellPath, findPathExecutables, runProcess, spawnOwned } from "@hikoo-core/ai-tide-core";
import type { Harnesses } from "./harnesses.js";
import type { RemoteDeviceLeaseTable } from "./remote-device-leases.js";

const tools = ["git", "node", "pnpm", "docker", "python3", "go", "cargo", "java", "xcodebuild",
  "xcrun", "adb", "flutter", "pwsh", "wsl", "msbuild"];
const execute = promisify(execFile);
const runProbe = (exe: string, args: string[], encoding: BufferEncoding = "utf8") =>
  execute(exe, args, { encoding, timeout: 3000, killSignal: "SIGKILL", shell: false, windowsHide: true, maxBuffer: 512 * 1024 })
    .then(({ stdout }) => stdout, () => "");

function androidTool(name: "adb" | "emulator") {
  const home = homedir();
  const defaultSdk = process.platform === "darwin" ? join(home, "Library", "Android", "sdk")
    : process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Android", "Sdk")
    : join(home, "Android", "Sdk");
  const sdkRoots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, defaultSdk].filter((path): path is string => Boolean(path));
  return findPathExecutables([name], { extraDirs: sdkRoots.map(path => join(path, name === "adb" ? "platform-tools" : name)) });
}

export async function adbExecutable() { return (await androidTool("adb"))[0]; }

const adbTimeoutMs = 8_000; // Includes enumeration within the 10s remote capabilities RPC.
const startingAdb = new Map<string, Promise<boolean>>();

export function warmAdbServer(adb: string) {
  const pending = startingAdb.get(adb);
  if (pending) return pending;
  // The server may outlive this client. Give it no probe pipes to keep open.
  const start = spawnOwned(adb, ["start-server"], { stdio: "ignore", timeout: adbTimeoutMs, killSignal: "SIGKILL" })
    .then(child => once(child, "exit")).then(([code]) => code === 0, () => false)
    .finally(() => startingAdb.delete(adb));
  startingAdb.set(adb, start);
  return start;
}

async function adbDevices(adb: string) {
  const deadline = Date.now() + adbTimeoutMs;
  if (!await warmAdbServer(adb)) return "";
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) return "";
  const result = await runProcess(adb, ["devices", "-l"], { timeoutMs });
  return result.code === 0 && !result.timedOut && !result.stdoutTruncated ? result.stdout : "";
}

async function androidTargets(): Promise<MountedTargetEnvironment[]> {
  const [adb, emulator] = await Promise.all([adbExecutable(), androidTool("emulator")]);
  const [devices, avds] = await Promise.all([
    adb ? adbDevices(adb) : "",
    emulator[0] ? runProbe(emulator[0], ["-list-avds"]) : "",
  ]);
  return [
    ...devices.split(/\r?\n/).flatMap(line => {
      const match = /^(\S+)\s+(device|offline|unauthorized)(?:\s+(.*))?$/.exec(line.trim());
      if (!match) return [];
      const [, serial, state, properties = ""] = match, emulated = serial.startsWith("emulator-");
      const name = /(?:^|\s)model:(\S+)/.exec(properties)?.[1]?.replaceAll("_", " ") ?? serial;
      return [{ id: "adb:" + serial, kind: emulated ? "android-avd" : "android-device", name, exclusive: true,
        state: state === "device" ? (emulated ? "booted" : "online") : state, details: { serial } }] as MountedTargetEnvironment[];
    }),
    ...avds.split(/\r?\n/).filter(Boolean).map(name => ({
      id: "avd:" + name, kind: "android-avd", name, exclusive: true, state: "available",
    } as const)),
  ];
}

async function appleTargets(): Promise<MountedTargetEnvironment[]> {
  if (process.platform !== "darwin") return [];
  const [xcrun] = await findPathExecutables(["xcrun"]);
  if (!xcrun) return [];
  const scratch = await mkdtemp(join(tmpdir(), "hikoo-apple-targets-"));
  const file = join(scratch, "devices.json");
  try {
    const [simulatorJson, devicesJson] = await Promise.all([
      runProbe(xcrun, ["simctl", "list", "devices", "available", "-j"]),
      runProbe(xcrun, ["devicectl", "list", "devices", "--json-output", file]).then(() => readFile(file, "utf8").catch(() => "")),
    ]);
    const result: MountedTargetEnvironment[] = [];
    if (simulatorJson) {
      try {
        const { devices } = JSON.parse(simulatorJson) as { devices: Record<string, Array<{ udid: string; name: string; state: string }>> };
        const rows = Object.entries(devices).filter(([runtime]) => runtime.includes("SimRuntime.iOS-")).flatMap(([, rows]) => rows);
        for (const row of [...rows.filter(row => row.state === "Booted"),
          ...rows.filter(row => row.state !== "Booted" && /^iP(?:hone|ad)/.test(row.name)).slice(0, 32)]) {
          result.push({ id: "simctl:" + row.udid, kind: "ios-simulator", name: row.name, exclusive: true,
            state: row.state === "Booted" ? "booted" : "available" });
        }
      } catch { /* Unavailable or unsupported Xcode simulator listing. */ }
    }
    if (devicesJson) {
      try {
        const parsed = JSON.parse(devicesJson) as { result?: { devices?: Array<{
          identifier: string; hardwareProperties?: { platform?: string; udid?: string };
          deviceProperties?: { name?: string }; connectionProperties?: { pairingState?: string; tunnelState?: string };
        }> } };
        for (const row of parsed.result?.devices ?? []) {
          if (row.hardwareProperties?.platform !== "iOS" && row.hardwareProperties?.platform !== "iPadOS") continue;
          const id = row.hardwareProperties.udid ?? row.identifier;
          result.push({ id: "devicectl:" + id, kind: "ios-device", name: row.deviceProperties?.name ?? id,
            exclusive: true, state: row.connectionProperties?.pairingState === "unpaired" ? "unauthorized"
              : row.connectionProperties?.tunnelState === "connected" ? "online" : "available" });
        }
      } catch { /* Device discovery remains independent of simulator discovery. */ }
    }
    return result;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function toolTargets(): Promise<MountedTargetEnvironment[]> {
  const [docker, wsl] = await Promise.all([findPathExecutables(["docker"]),
    process.platform === "win32" ? findPathExecutables(["wsl.exe"]) : []]);
  const [dockerVersion, distributions] = await Promise.all([
    docker[0] ? runProbe(docker[0], ["info", "--format", "{{.ServerVersion}}"]) : "",
    wsl[0] ? runProbe(wsl[0], ["--list", "--verbose"], "utf16le") : "",
  ]);
  const targets: MountedTargetEnvironment[] = [];
  if (dockerVersion.trim()) targets.push({ id: "docker:default", kind: "docker", name: "Docker", exclusive: false,
    state: "online", details: { version: dockerVersion.trim() } });
  for (const line of distributions.replace(/^\uFEFF/, "").split(/\r?\n/).slice(1)) {
    const match = /^\s*\*?\s*(.*?)\s{2,}(.*?)\s{2,}([12])\s*$/.exec(line);
    if (!match) continue;
    const [, name, state, version] = match;
    targets.push({ id: "wsl:" + name, kind: "wsl", name, exclusive: false,
      state: state === "Running" ? "online" : "available", details: { version, state } });
  }
  return targets;
}

async function gpuTargets(): Promise<MountedTargetEnvironment[]> {
  const gpu = (index: number, name: string): MountedTargetEnvironment =>
    ({ id: "gpu:" + index, name, kind: "gpu", exclusive: true, state: "available" });
  if (process.platform === "darwin") return process.arch === "arm64" ? [gpu(0, "Apple Metal")] : [];
  const [nvidia] = await findPathExecutables(["nvidia-smi"]);
  const rows = nvidia ? await runProbe(nvidia, ["--query-gpu=index,minor_number,name", "--format=csv,noheader,nounits"]) : "";
  const cards = rows.split(/\r?\n/).flatMap(row => {
    const match = /^(\d+),\s*(\d+|N\/A),\s*(.+)$/.exec(row.trim());
    return match ? [{ index: Number(match[1]), minor: match[2], name: match[3] }] : [];
  });
  if (process.platform === "win32") {
    if (cards.length) return cards.map(({ index, name }) => gpu(index, name));
    const raw = await runProbe("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name"]);
    return raw.split(/\r?\n/).map(name => name.trim()).filter(Boolean).map((name, index) => gpu(index, name));
  }
  if (process.platform !== "linux") return [];
  const probe = await probeWorkspaceSandbox();
  const bwrap = probe.supported && "bwrap" in probe ? probe.bwrap : undefined;
  const formats = cards.length ? cards.map(({ index, minor, name }) => ({ index, name, paths: [
    "/dev/nvidia" + minor, "/dev/nvidiactl", "/dev/nvidia-uvm",
  ] })) : (await readdir("/dev/dri").catch(() => [])).filter(name => /^renderD\d+$/.test(name)).sort()
    .map((name, index) => ({ index, name: "DRI " + name, paths: ["/dev/dri/" + name] }));
  return Promise.all(formats.map(async ({ index, name, paths }) => {
    const details = { devicePaths: paths.join(",") };
    const unavailable = { ...gpu(index, name), state: "offline", details } as const;
    if (!bwrap || !(await Promise.all(paths.map(path => stat(path).then(info => info.isCharacterDevice(), () => false)))).every(Boolean))
      return unavailable;
    const result = await runProcess(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev",
      ...(paths[0].startsWith("/dev/dri/") ? ["--dir", "/dev/dri"] : []),
      ...paths.flatMap(path => ["--dev-bind", path, path]), "--", "/bin/sh", "-c",
      'for dev do test -r "$dev" && test -w "$dev" || exit 1; done', "hikoo-gpu", ...paths], { timeoutMs: 3000 });
    return result.code === 0 ? { ...gpu(index, name), details } : unavailable;
  }));
}

export class RemoteNodeCapabilities {
  private probe?: { expires: number; result: Promise<Pick<NodeCapabilitiesProfile, "harnesses" | "identities" | "toolTags">> };
  private mounted?: { expires: number; result: Promise<Omit<RemoteTargetsListResult, "sandbox">> };
  private options?: { config(): RemoteGatewayConfig | undefined; leases: RemoteDeviceLeaseTable; version?: string;
    activeCount(): number };

  constructor(
    private readonly harnesses: () => ReturnType<Harnesses["list"]>,
    private readonly identities: () => Promise<IdentitiesListResult>,
    private readonly customTags: () => string[],
  ) {}

  attach(options: NonNullable<RemoteNodeCapabilities["options"]>) { this.options = options; }

  async targets(force = false): Promise<RemoteTargetsListResult> {
    if (force || !this.mounted || this.mounted.expires <= Date.now()) {
      const result = ensureMacLoginShellPath().then(async () => ({
        targets: (await Promise.all([androidTargets(), appleTargets(), toolTargets(), gpuTargets()])).flat(),
        probedAt: new Date().toISOString(),
      }));
      this.mounted = { expires: Date.now() + 15_000, result };
      void result.catch(() => { if (this.mounted?.result === result) this.mounted = undefined; });
    }
    const [{ targets, probedAt }, sandbox] = await Promise.all([this.mounted.result, probeWorkspaceSandbox()]);
    const notes = this.options?.config()?.deviceNotes;
    const rows = targets.map(target => ({ ...target, ...(notes?.[target.id] && { redlineNote: notes[target.id] }) }));
    return { probedAt, targets: this.options?.leases.describe(rows) ?? rows,
      sandbox: { supported: sandbox.supported, reason: sandbox.reason,
        ...(sandbox.supported && { backend: sandbox.platform === "darwin" ? "seatbelt" : "bwrap" }) } };
  }

  private async staticCapabilities() {
    await ensureMacLoginShellPath();
    const [{ harnesses }, { identities }, available] = await Promise.all([this.harnesses(), this.identities(),
      Promise.all(tools.map(async tool => tool === "adb" ? Boolean(await adbExecutable()) : (await findPathExecutables([tool])).length > 0))]);
    return {
      toolTags: tools.flatMap((tool, index) => available[index]
        ? [tool === "xcodebuild" ? "xcode" : tool === "xcrun" ? "simctl" : tool] : []),
      harnesses: harnesses.map(({ id, name, targetId, available, granted }) => ({
        id, name, targets: [{ targetId, displayName: name, available: available && granted }],
      })),
      identities: identities.map(({ id, name, harnessId, targetId, avatar, default: isDefault, pendingSetup, issues }) => ({
        id, name, harnessId, targetId, avatar, default: isDefault,
        available: !pendingSetup && issues.length === 0 && harnesses.some(harness => harness.id === harnessId && harness.available && harness.granted),
      })),
    };
  }

  async read(force = false): Promise<NodeCapabilitiesProfile> {
    if (force || !this.probe || this.probe.expires <= Date.now()) {
      const result = this.staticCapabilities();
      this.probe = { expires: Date.now() + 60_000, result };
      void result.catch(() => { if (this.probe?.result === result) this.probe = undefined; });
    }
    const [{ toolTags, harnesses, identities }, targets] = await Promise.all([this.probe.result, this.targets(force)]);
    const customTags = [...new Set(this.customTags())];
    return { os: process.platform, arch: process.arch, platformTag: process.platform + "-" + process.arch, osRelease: release(),
      toolTags: [...new Set([...toolTags, ...customTags])], customTags, harnesses, identities, ...targets,
      envBorrow: { enabled: this.options?.config()?.allowEnvBorrow === true, activeCount: this.options?.activeCount() ?? 0 },
      remoteFeatures: [...REMOTE_SUPPORTED_FEATURES], daemonVersion: this.options?.version };
  }
}

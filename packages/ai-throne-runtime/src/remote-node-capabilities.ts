import { release } from "node:os";
import type { IdentitiesListResult, NodeCapabilitiesProfile } from "@hikoo-core/ai-law-contracts";
import { ensureMacLoginShellPath, findPathExecutables } from "@hikoo-core/ai-tide-core";
import type { Harnesses } from "./harnesses.js";

const tools = ["git", "node", "pnpm", "docker", "python3", "go", "cargo", "java", "xcodebuild",
  "xcrun", "adb", "flutter", "pwsh", "wsl", "msbuild"];

export class RemoteNodeCapabilities {
  private probe?: { expires: number; result: Promise<string[]> };

  constructor(
    private readonly harnesses: () => ReturnType<Harnesses["list"]>,
    private readonly identities: () => Promise<IdentitiesListResult>,
    private readonly customTags: () => string[],
  ) {}

  async read(force = false): Promise<NodeCapabilitiesProfile> {
    if (force || !this.probe || this.probe.expires <= Date.now()) {
      const result = ensureMacLoginShellPath().then(async () => {
        const available = await Promise.all(tools.map(async tool => (await findPathExecutables([tool])).length > 0));
        return tools.flatMap((tool, index) => available[index]
          ? [tool === "xcodebuild" ? "xcode" : tool === "xcrun" ? "simctl" : tool] : []);
      });
      this.probe = { expires: Date.now() + 60_000, result };
      void result.catch(() => { if (this.probe?.result === result) this.probe = undefined; });
    }
    const [{ harnesses }, { identities }, tags] = await Promise.all([this.harnesses(), this.identities(), this.probe.result]);
    const customTags = [...new Set(this.customTags())];
    return {
      os: process.platform, arch: process.arch, platformTag: process.platform + "-" + process.arch, osRelease: release(),
      toolTags: [...new Set([...tags, ...customTags])], customTags,
      harnesses: harnesses.map(({ id, name, targetId, available, granted }) => ({
        id, name, targets: [{ targetId, displayName: name, available: available && granted }],
      })),
      identities: identities.map(({ id, name, harnessId, targetId, avatar, default: isDefault, pendingSetup, issues }) => ({
        id, name, harnessId, targetId, avatar, default: isDefault,
        available: !pendingSetup && issues.length === 0 && harnesses.some(harness => harness.id === harnessId && harness.available && harness.granted),
      })),
    };
  }
}

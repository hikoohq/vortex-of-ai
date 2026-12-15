import { randomUUID } from "node:crypto";
import { type HarnessAdapter, type HarnessInstallation, type HarnessLocationOptions,
  type HarnessListNativeSessionsOptions, type HarnessLoginStatusOptions, type HarnessMessage, type HarnessNativeSessionSummary, type HarnessReadHistoryOptions,
  type HarnessSession, type HarnessSessionOptions, type HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { isPathWithin } from "@hikoo-core/ai-tide-core";
import { pageHistory } from "@hikoo-core/ai-tide-core/adapter";
export class FakeAdapter implements HarnessAdapter {
  readonly displayName = "Fake Harness";
  readonly kind = "cli" as const;
  readonly cliVersionRange = "1.x";
  readonly loginSharing = "relogin" as const;
  readonly capabilities: HarnessAdapter["capabilities"] = { detect: true, launch: true, resume: true, interrupt: true, history: true,
    mcp: true, skills: true, toolFreeSessions: true, modelOverride: true, isolatedProfile: true, identityLogin: true };
  available = true;
  probes = 0;
  locations = 0;
  opened: HarnessSessionOptions[] = [];
  loginChecks: HarnessLoginStatusOptions[] = [];
  login: "logged-in" | "logged-out" | "unknown" = "logged-in";
  historyRows: HarnessMessage[] = [];
  nativeRows: HarnessNativeSessionSummary[] = [];
  prepareTuiLaunch?: HarnessAdapter["prepareTuiLaunch"];
  readUsage?: HarnessAdapter["readUsage"];
  constructor(readonly nativeDir: string, readonly targetId = "fake-cli") {}
  async discover(): Promise<HarnessInstallation[]> { return []; }
  async probe(entryPath: string): Promise<HarnessInstallation> {
    this.probes++;
    return { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath, version: "1.0.0", available: this.available };
  }
  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    this.locations++;
    return { nativeDir: this.nativeDir, environment: { configDir: identityProfileDir ?? harnessDir ?? this.nativeDir } };
  }
  async shareLogin() {}
  async loginStatus(options: HarnessLoginStatusOptions) {
    this.loginChecks.push(options);
    return { state: this.login };
  }
  async readHistory(options: HarnessReadHistoryOptions) { return pageHistory(this.historyRows, options); }
  async listNativeSessions({ cwd, limit }: HarnessListNativeSessionsOptions) {
    return (cwd ? this.nativeRows.filter((row) => row.cwd && isPathWithin(cwd, row.cwd)) : this.nativeRows).slice(0, limit);
  }
  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    this.opened.push(options);
    const nativeSessionId = options.nativeSessionId ?? randomUUID(), listeners = new Set<(event: HarnessTurnEvent) => void>();
    return { id: randomUUID(), targetId: this.targetId, nativeSessionId,
      status: async () => ({ state: "idle", nativeSessionId }),
      send: async () => ({ nativeSessionId, messageId: randomUUID(), accepted: true, complete: true }),
      history: async (opts) => pageHistory(this.historyRows, opts), interrupt: async () => {},
      onEvent(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
      close: async () => { for (const fn of listeners) fn({ type: "session-closed" }); },
    };
  }
}

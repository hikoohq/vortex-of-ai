import type { RuntimeActivityStatus } from "@hikoo-core/ai-law-contracts";

export class RuntimeActivityMonitor {
  private snapshot: RuntimeActivityStatus = { hasActiveWork: false, activeSessions: 0, updatedAt: new Date().toISOString() };

  constructor(private readonly source: {
    sessions(): number;
    services(): number;
    changed(status: RuntimeActivityStatus): void;
  }) {}

  status(): RuntimeActivityStatus {
    const activeSessions = this.source.sessions();
    const hasActiveWork = activeSessions > 0 || this.source.services() > 0;
    const flipped = hasActiveWork !== this.snapshot.hasActiveWork;
    if (flipped || activeSessions !== this.snapshot.activeSessions) {
      this.snapshot = { hasActiveWork, activeSessions, updatedAt: new Date().toISOString() };
      this.source.changed({ ...this.snapshot });
    }
    return { ...this.snapshot };
  }
}

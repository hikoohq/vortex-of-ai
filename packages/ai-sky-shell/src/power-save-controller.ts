interface PowerBlocker {
  start(type: "prevent-app-suspension"): number;
  isStarted(id: number): boolean;
  stop(id: number): void;
}

export class PowerSaveController {
  private blockerId?: number;
  private enabled = false;
  private active = false;
  private disposed = false;
  private revision = 0;

  constructor(private readonly options: {
    blocker: PowerBlocker;
    logger: { warn(message: string, error: unknown): void };
  }) {}

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    this.apply();
  }

  setActiveWork(active: boolean) {
    this.revision++;
    this.active = active;
    this.apply();
  }

  async refresh(read: () => Promise<boolean>) {
    const revision = ++this.revision;
    try {
      const active = await read();
      if (revision === this.revision) this.setActiveWork(active);
    } catch (error) {
      if (revision !== this.revision || this.disposed) return;
      this.setActiveWork(false);
      this.options.logger.warn("Could not read daemon activity.", error);
    }
  }

  dispose() {
    this.disposed = true;
    this.setActiveWork(false);
  }

  private apply() {
    const { blocker, logger } = this.options;
    try {
      if (this.blockerId !== undefined && !blocker.isStarted(this.blockerId)) this.blockerId = undefined;
      if (this.enabled && this.active && !this.disposed) {
        this.blockerId ??= blocker.start("prevent-app-suspension");
      } else if (this.blockerId !== undefined) {
        blocker.stop(this.blockerId);
        this.blockerId = undefined;
      }
    } catch (error) { logger.warn("Could not update the desktop power-save blocker.", error); }
  }
}

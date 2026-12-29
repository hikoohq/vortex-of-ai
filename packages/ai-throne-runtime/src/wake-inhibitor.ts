import { spawn, type ChildProcess } from "node:child_process";

const windowsKeepAwake = String.raw`
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class HikooPower {
  [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);
}'
[HikooPower]::SetThreadExecutionState(2147483649) | Out-Null
[Console]::In.ReadToEnd() | Out-Null
`;

export class WakeInhibitor {
  private count = 0;
  private child?: ChildProcess;
  private stopTimer?: NodeJS.Timeout;

  hold() {
    clearTimeout(this.stopTimer);
    this.count++;
    if (!this.child) {
      const [executable, ...args] = process.platform === "win32"
        ? ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsKeepAwake]
        : process.platform === "darwin"
          ? ["/usr/bin/caffeinate", "-i", "-w", String(process.pid)]
          : ["systemd-inhibit", "--what=sleep", "--who=Hikoo", "--why=Remote work", "--mode=block", "cat"];
      const child = spawn(executable, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      this.child = child;
      const stopped = () => { if (this.child === child) this.child = undefined; };
      child.once("error", stopped);
      child.once("exit", stopped);
      child.stdin?.on("error", () => {});
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.count--;
      if (this.count === 0) {
        this.stopTimer = setTimeout(() => this.stopChild(), 5_000);
        this.stopTimer.unref();
      }
    };
  }

  private stopChild() {
    this.child?.stdin?.end();
    this.child?.kill();
    this.child = undefined;
  }

  close() {
    clearTimeout(this.stopTimer);
    this.stopChild();
  }
}

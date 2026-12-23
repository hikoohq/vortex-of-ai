import {
  TERMINAL_HOST_EVENTS,
  type TerminalDataEvent,
  type TerminalExitEvent,
  type TerminalOpenedEvent,
  type TerminalStateEvent,
} from "@hikoo-core/ai-law-contracts";

const events = new Set<string>(TERMINAL_HOST_EVENTS);

export function terminalEventAudience(topic: string, payload: unknown, standalone: boolean) {
  if (!events.has(topic)) return;
  if (topic === "terminal.data" && (payload as TerminalDataEvent | undefined)?.attachId) return "peer";
  if (
    (topic === "terminal.opened" && (payload as TerminalOpenedEvent | undefined)?.session?.meta?.workbench === true) ||
    (topic === "terminal.exit" && (payload as TerminalExitEvent | undefined)?.workbench === true) ||
    (topic === "terminal.state" && (payload as TerminalStateEvent | undefined)?.workbench === true)
  ) return "workbench";
  return standalone ? "ignore" : "main";
}

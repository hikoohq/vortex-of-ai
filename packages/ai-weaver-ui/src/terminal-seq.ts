export type TerminalSeqAction = "ignore" | "apply" | "gap";

export function classifyTerminalSeq(
  prevSeq: number | null,
  incomingSeq: number,
  resync?: boolean,
): TerminalSeqAction {
  if (prevSeq === null) return "ignore";
  if (resync) return "gap";
  if (incomingSeq <= prevSeq) return "ignore";
  return incomingSeq > prevSeq + 1 ? "gap" : "apply";
}

export interface TerminalDataSeqState {
  attachedSeq: number | null;
  renderedSeq: number | null;
  attachId: string | null;
}

export type TerminalDataSeqDecision =
  | { kind: "ignore"; state: TerminalDataSeqState }
  | { kind: "resync"; state: TerminalDataSeqState }
  | { kind: "write"; data: string; state: TerminalDataSeqState };

export function stepTerminalDataSeq(
  state: TerminalDataSeqState,
  ev: { seq?: number; data?: string; resync?: boolean; attachId?: string },
): TerminalDataSeqDecision {
  if (typeof ev.data !== "string" && !ev.resync) return { kind: "ignore", state };
  if (ev.attachId && state.attachId && ev.attachId !== state.attachId) return { kind: "ignore", state };
  if (typeof ev.seq !== "number" && !ev.resync) return { kind: "ignore", state };
  const seq = typeof ev.seq === "number" ? ev.seq : 0;
  const action = classifyTerminalSeq(state.attachedSeq, seq, ev.resync);
  if (action === "ignore") return { kind: "ignore", state };
  if (action === "gap") {
    return { kind: "resync", state: { attachedSeq: null, renderedSeq: null, attachId: null } };
  }
  return {
    kind: "write",
    data: ev.data ?? "",
    state: { attachedSeq: seq, renderedSeq: seq, attachId: state.attachId },
  };
}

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

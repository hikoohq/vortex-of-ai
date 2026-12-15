import type { MarketRevocation } from "./market-model.js";

interface Props {
  severity: MarketRevocation["severity"];
  reason?: string;
  fixedVersion?: string;
  en: boolean;
}

export function MarketReleaseNotice({ severity, reason, fixedVersion, en }: Props) {
  const labels = en
    ? { advisory: "Security advisory", yank: "Version withdrawn", critical: "Release critically revoked" }
    : { advisory: "安全通告", yank: "版本已撤回", critical: "严重吊销" };
  return <><strong>{labels[severity]}</strong>{reason && <> · {reason}</>}
    {fixedVersion && <> · {en ? "Fixed in " : "修复版本 "}{fixedVersion}</>}</>;
}

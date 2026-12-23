import { tr } from "@hikoo-core/ai-weaver-ui";

export type ReleaseNoteBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

/**
 * Classifies an update download/install failure into a sanitized, bilingual user-facing message.
 * Never exposes raw hex digests, expected/got hashes, stack traces, or unlocalized backend strings.
 */
export function formatUpdateFailureReason(
  kind: "download" | "install",
  rawMessage?: string,
): string {
  const msg = typeof rawMessage === "string" ? rawMessage : "";
  if (kind === "install") {
    if (/sha-?256|digest|校验/i.test(msg)) {
      return tr("sky.update.errVerifyFailed", "更新安装包校验未通过，请重新下载后重试。");
    }
    return tr("sky.update.errInstallFailed", "安装或重启更新失败，可重试或改用手动打开安装包。");
  }
  if (/ed25519|signature|代码签名|签名/i.test(msg)) {
    return tr("sky.update.errSignatureFailed", "更新包安全签名校验未通过，已中止安装，请稍后重试或前往下载页。");
  }
  if (/sha-?256|digest|校验/i.test(msg)) {
    return tr("sky.update.errVerifyFailed", "更新安装包校验未通过，请重新下载后重试。");
  }
  if (/timed?\s*out|HTTP\s+\d+|redirect|network|ECONN|ENOTFOUND|socket|proxy|exceeded|size/i.test(msg)) {
    return tr("sky.update.errNetworkFailed", "下载更新安装包时网络异常，请检查网络或代理设置后重试。");
  }
  return tr("sky.update.errDownloadGeneric", "更新安装包下载或校验未完成，请查看详情并重试。");
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

/** Parses simple release-note Markdown into readable headings, bullet lists, and paragraphs. */
export function parseReleaseNotesBlocks(notesMd: string): ReleaseNoteBlock[] {
  const blocks: ReleaseNoteBlock[] = [];
  let pendingList: string[] = [];

  const flushList = () => {
    if (pendingList.length > 0) {
      blocks.push({ kind: "list", items: pendingList });
      pendingList = [];
    }
  };

  for (const rawLine of notesMd.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushList();
      const text = stripInlineMarkdown(headingMatch[1]!);
      if (text) blocks.push({ kind: "heading", text });
      continue;
    }
    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (bulletMatch) {
      const text = stripInlineMarkdown(bulletMatch[1]!);
      if (text) pendingList.push(text);
      continue;
    }
    flushList();
    const text = stripInlineMarkdown(line);
    if (text) blocks.push({ kind: "paragraph", text });
  }
  flushList();
  return blocks;
}

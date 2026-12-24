import { memo, useEffect, useLayoutEffect, useRef, type MouseEvent } from "react";
import {
  copyTextToClipboard,
  normalizeMarkdownText,
  renderMarkdownTail,
  setCodeCopyButtonState,
  type FileLinkTarget,
  type RenderMarkdownOptions,
} from "../markdown.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { patchChildren } from "./patch-nodes.js";

export interface MarkdownContentProps {
  text: string;
  variant?: "chat" | "doc";
  className?: string;
  onDocLink?: (docName: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  appendText?: RenderMarkdownOptions["appendText"];
}

function isHttpLink(href: string): boolean {
  return /^https?:/i.test(href);
}

/** Leading text that is already on screen and final, with the full normalized source and settled node count. */
const NOTHING_SETTLED = { fullText: "", text: "", nodes: 0 };

export const MarkdownContent = memo(function MarkdownContent({
  text,
  variant = "chat",
  className = "",
  onDocLink,
  onFileLink,
  onExternalLink,
  appendText,
}: MarkdownContentProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const settledRef = useRef(NOTHING_SETTLED);
  const copyTimersRef = useRef<Map<HTMLButtonElement, number>>(new Map());
  const onDocLinkRef = useRef(onDocLink);
  onDocLinkRef.current = onDocLink;
  const onFileLinkRef = useRef(onFileLink);
  onFileLinkRef.current = onFileLink;
  const onExternalLinkRef = useRef(onExternalLink);
  onExternalLinkRef.current = onExternalLink;
  const openExternal = bridge?.openExternal;
  const openExternalRef = useRef(openExternal);
  openExternalRef.current = openExternal;
  const hasDocLink = Boolean(onDocLink);
  const hasFileLink = Boolean(onFileLink);
  const canOpenExternal = Boolean(openExternal);

  useEffect(() => {
    const timers = copyTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Anything but the text itself can change every block.
  useLayoutEffect(() => {
    settledRef.current = NOTHING_SETTLED;
  }, [locale, hasDocLink, hasFileLink, appendText]);

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const source = normalizeMarkdownText(text);
    const prev = settledRef.current;
    const settled = prev.nodes > 0 && source.startsWith(prev.fullText) ? prev : NOTHING_SETTLED;
    const tail = renderMarkdownTail(source.slice(settled.text.length), {
      docLinks: hasDocLink,
      fileLinks: hasFileLink,
      appendText,
    });
    patchChildren(el, settled.nodes, Array.from(tail.fragment.childNodes));
    settledRef.current = {
      fullText: source,
      text: source.slice(0, settled.text.length + tail.settledChars),
      nodes: settled.nodes + tail.settledNodes,
    };
  }, [text, locale, hasDocLink, hasFileLink, appendText]);

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const targetEl = event.target as Element | null;
    if (!targetEl) return;

    const copyBtn = targetEl.closest<HTMLButtonElement>("button[data-md-copy-code]");
    if (copyBtn) {
      event.preventDefault();
      event.stopPropagation();
      const codeText = copyBtn.closest(".md-code-block")?.querySelector("pre > code")?.textContent ?? "";
      void copyTextToClipboard(codeText).then((ok) => {
        if (!copyBtn.isConnected) return;
        setCodeCopyButtonState(copyBtn, ok ? "copied" : "failed");
        const prev = copyTimersRef.current.get(copyBtn);
        if (prev !== undefined) window.clearTimeout(prev);
        const timer = window.setTimeout(() => {
          copyTimersRef.current.delete(copyBtn);
          if (copyBtn.isConnected) setCodeCopyButtonState(copyBtn, "idle");
        }, 1500);
        copyTimersRef.current.set(copyBtn, timer);
      });
      return;
    }

    const actionBtn = targetEl.closest<HTMLButtonElement>(
      "button[data-doc-link], button[data-file-path]",
    );
    if (actionBtn) {
      const docTarget = actionBtn.dataset.docLink;
      if (docTarget && onDocLinkRef.current) {
        event.preventDefault();
        onDocLinkRef.current(docTarget);
        return;
      }
      const filePath = actionBtn.dataset.filePath;
      if (filePath && onFileLinkRef.current) {
        event.preventDefault();
        const fileHash = actionBtn.dataset.fileHash;
        const fileLabel = actionBtn.textContent?.trim() || filePath;
        onFileLinkRef.current(
          fileHash
            ? { path: filePath, label: fileLabel, hash: fileHash }
            : { path: filePath, label: fileLabel },
        );
        return;
      }
    }

    const anchor = targetEl.closest<HTMLAnchorElement>("a.md-link[href]");
    if (!anchor) return;

    const isPlainLeftClick =
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey;
    if (isPlainLeftClick && isHttpLink(anchor.href) && onExternalLinkRef.current) {
      event.preventDefault();
      onExternalLinkRef.current(anchor.href);
      return;
    }

    if (openExternalRef.current) {
      event.preventDefault();
      void openExternalRef.current(anchor.href).catch(() => undefined);
    }
  };

  const handleAuxClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 1 || !openExternalRef.current) return;
    const targetEl = event.target as Element | null;
    const anchor = targetEl?.closest<HTMLAnchorElement>("a.md-link[href]");
    if (!anchor) return;
    event.preventDefault();
    void openExternalRef.current(anchor.href).catch(() => undefined);
  };

  return (
    <div
      ref={hostRef}
      className={`sp-markdown sp-markdown--${variant}${className ? ` ${className}` : ""}`}
      onClick={handleClick}
      onAuxClick={canOpenExternal ? handleAuxClick : undefined}
    />
  );
});

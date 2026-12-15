import { memo, useEffect, useLayoutEffect, useRef, type MouseEvent } from "react";
import {
  copyTextToClipboard,
  renderMarkdownToFragment,
  setCodeCopyButtonState,
  type FileLinkTarget,
  type RenderMarkdownOptions,
} from "../markdown.js";
import { useUiBridge, useUiLocale } from "./bridge.js";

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

function isSameMarkdownBlock(existing: Node, next: Node): boolean {
  if (existing.isEqualNode(next)) return true;
  if (
    existing instanceof HTMLElement &&
    next instanceof HTMLElement &&
    existing.classList.contains("md-code-block") &&
    next.classList.contains("md-code-block") &&
    existing.querySelector("button[data-md-copy-code][data-copy-state]")
  ) {
    const prevLang = existing.querySelector(".md-code-lang")?.textContent ?? "";
    const nextLang = next.querySelector(".md-code-lang")?.textContent ?? "";
    const prevCode = existing.querySelector("pre > code")?.textContent ?? "";
    const nextCode = next.querySelector("pre > code")?.textContent ?? "";
    return prevLang === nextLang && prevCode === nextCode;
  }
  return false;
}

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

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const nextNodes = Array.from(
      renderMarkdownToFragment(text, {
        docLinks: hasDocLink,
        fileLinks: hasFileLink,
        appendText,
      }).childNodes,
    );
    if (el.childNodes.length === 0) {
      el.append(...nextNodes);
      return;
    }

    const existing = el.childNodes;
    let prefix = 0;
    while (
      prefix < existing.length &&
      prefix < nextNodes.length &&
      isSameMarkdownBlock(existing[prefix], nextNodes[prefix])
    ) {
      prefix += 1;
    }
    if (prefix === existing.length && prefix === nextNodes.length) {
      return;
    }

    const prevScroll = Array.from(
      el.querySelectorAll<HTMLElement>(".md-pre, .md-table-wrap"),
      (node) => node.scrollLeft,
    );
    while (el.childNodes.length > prefix) {
      el.removeChild(el.lastChild!);
    }
    if (prefix < nextNodes.length) {
      el.append(...nextNodes.slice(prefix));
    }
    if (prevScroll.some((left) => left > 0)) {
      const nextScrollables = el.querySelectorAll<HTMLElement>(".md-pre, .md-table-wrap");
      const count = Math.min(prevScroll.length, nextScrollables.length);
      for (let i = 0; i < count; i++) {
        if (prevScroll[i] > 0 && nextScrollables[i].scrollLeft !== prevScroll[i]) {
          nextScrollables[i].scrollLeft = prevScroll[i];
        }
      }
    }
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

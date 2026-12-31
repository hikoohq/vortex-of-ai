import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ResolvedTheme,
  TerminalAttachResult,
  TerminalDataEvent,
  TerminalExitEvent,
} from "@hikoo-core/ai-law-contracts";
import { useUiBridge, useUiEvent, useUiLocale, useUiPreferences } from "../react/bridge.js";
import { formatVortexError } from "../react/errors.js";
import { theme } from "../theme.js";
import {
  classifyTerminalSeq,
  createTerminalResizeSync,
  shouldFocusEmbeddedTerminal,
} from "./cli-workbench-model.js";
import {
  TERMINAL_DEFAULT_FONT_SIZE,
  clampTerminalFontSize,
  resolveTerminalTheme,
  type TerminalSurfaceMode,
} from "./terminal-themes.js";
import { TerminalToolbarControls } from "./TerminalToolbarControls.js";
import {
  XTERM_FIT_DEBOUNCE_MS,
  XTERM_RESIZE_SETTLE_MS,
  createXtermInstance,
  disposeXtermInstance,
  fitXtermLocal,
  type MountedXterm,
  type TerminalHostShortcutAction,
} from "./xterm-instance.js";

const KEY_FONT_SIZE = "hikoo.terminal.fontSize";
const KEY_SURFACE = "hikoo.terminal.surface";
const ACK_FLUSH_BYTES = 32 * 1024;
const ACK_FLUSH_MS = 16;
const utf8Encoder = new TextEncoder();

type PeerTerminalDataEvent = TerminalDataEvent & { attachId?: string; resync?: boolean };

interface PendingAttach {
  epoch: number;
  terminalId: string;
  buffer: PeerTerminalDataEvent[];
}

export type TerminalReadinessState = "starting" | "ready" | "exited";

export interface EmbeddedTerminalViewProps {
  terminalId: string;
  title?: string;
  subtitle?: string;
  visible?: boolean;
  /** Whether this pane should own keyboard focus when visible (default true for single-pane callers). */
  focused?: boolean;
  /** Increment to explicitly request xterm keyboard focus while visible && focused. */
  focusNonce?: number;
  hideHeader?: boolean;
  clearSignal?: number;
  scrollback?: number;
  fontSize?: number;
  surface?: TerminalSurfaceMode;
  onFontSizeChange?: (next: number) => void;
  onSurfaceChange?: (next: TerminalSurfaceMode) => void;
  onHostShortcut?: (action: TerminalHostShortcutAction) => boolean;
  onReadinessChange?: (state: TerminalReadinessState) => void;
  onExit?: (event: TerminalExitEvent) => void;
  onError?: (message: string) => void;
  className?: string;
}

function readStoredString(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredString(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or restricted storage errors.
  }
}

function tr(zh: boolean, cn: string, en: string): string {
  return zh ? cn : en;
}

function formatExitSummary(ev: TerminalExitEvent, zh: boolean): string {
  if (ev.signal) {
    return tr(zh, `终端进程已终止 (${ev.signal})`, `Terminal process terminated (${ev.signal})`);
  }
  const code = ev.exitCode ?? 0;
  return tr(zh, `终端进程已退出 (退出码 ${code})`, `Terminal process exited (code ${code})`);
}

const getServerTheme = (): ResolvedTheme => "day";

/**
 * Reusable single-session inline embedded terminal backed by xterm.js and
 * the host `terminal.attach` / `write` / `resize` / `ack` / `terminal.data` / `terminal.exit` pipeline.
 */
export function EmbeddedTerminalView({
  terminalId,
  title,
  subtitle,
  visible = true,
  focused = true,
  focusNonce = 0,
  hideHeader = false,
  clearSignal = 0,
  scrollback,
  fontSize: controlledFontSize,
  surface: controlledSurface,
  onFontSizeChange: onControlledFontSizeChange,
  onSurfaceChange: onControlledSurfaceChange,
  onHostShortcut,
  onReadinessChange,
  onExit,
  onError,
  className = "",
}: EmbeddedTerminalViewProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const { preferences } = useUiPreferences();
  const zh = !locale || locale.toLowerCase().startsWith("zh");

  const appTheme = useSyncExternalStore(theme.subscribe, theme.mode, getServerTheme);
  const [internalFontSize, setInternalFontSize] = useState<number>(() => {
    const raw = readStoredString(KEY_FONT_SIZE);
    return raw ? clampTerminalFontSize(Number(raw)) : TERMINAL_DEFAULT_FONT_SIZE;
  });
  const [internalSurface, setInternalSurface] = useState<TerminalSurfaceMode>(() =>
    readStoredString(KEY_SURFACE) === "dark" ? "dark" : "follow",
  );
  const fontSize = controlledFontSize !== undefined ? clampTerminalFontSize(controlledFontSize) : internalFontSize;
  const surface = controlledSurface ?? internalSurface;
  const [exitedEvent, setExitedEvent] = useState<TerminalExitEvent | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);

  const resolved = useMemo(() => resolveTerminalTheme(appTheme, surface), [appTheme, surface]);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const instRef = useRef<MountedXterm | null>(null);
  const mountedRef = useRef(true);
  const fitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ackBytesRef = useRef(0);
  const attachedSeqRef = useRef<number | null>(null);
  const renderedSeqRef = useRef<number | null>(null);
  const attachingRef = useRef<PendingAttach | null>(null);
  const attachEpochRef = useRef(0);
  const wasAttachedIdRef = useRef<string | null>(null);
  const attachIdRef = useRef<string | null>(null);

  const bridgeRef = useRef(bridge);
  const terminalIdRef = useRef(terminalId);
  const visibleRef = useRef(visible);
  const focusedRef = useRef(focused);
  const fontSizeRef = useRef(fontSize);
  const quickSwitchShortcutRef = useRef(preferences.quickSwitchShortcut);
  const scrollbackRef = useRef(scrollback);
  const themeRef = useRef(resolved.theme);
  const onHostShortcutRef = useRef(onHostShortcut);
  const onReadinessChangeRef = useRef(onReadinessChange);
  const readinessRef = useRef<TerminalReadinessState | null>(null);
  const onExitRef = useRef(onExit);
  const onErrorRef = useRef(onError);

  bridgeRef.current = bridge;
  terminalIdRef.current = terminalId;
  visibleRef.current = visible;
  focusedRef.current = focused;
  fontSizeRef.current = fontSize;
  quickSwitchShortcutRef.current = preferences.quickSwitchShortcut;
  scrollbackRef.current = scrollback;
  themeRef.current = resolved.theme;
  onHostShortcutRef.current = onHostShortcut;
  onReadinessChangeRef.current = onReadinessChange;
  onExitRef.current = onExit;
  onErrorRef.current = onError;

  const emitReadiness = useCallback((next: TerminalReadinessState) => {
    if (readinessRef.current === next) return;
    readinessRef.current = next;
    onReadinessChangeRef.current?.(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reportError = useCallback((error: unknown) => {
    const msg = formatVortexError(error);
    setViewError(msg);
    onErrorRef.current?.(msg);
  }, []);

  const handleFontSizeChange = useCallback(
    (next: number) => {
      const clamped = clampTerminalFontSize(next);
      setInternalFontSize(clamped);
      writeStoredString(KEY_FONT_SIZE, String(clamped));
      onControlledFontSizeChange?.(clamped);
    },
    [onControlledFontSizeChange],
  );

  const handleSurfaceChange = useCallback(
    (next: TerminalSurfaceMode) => {
      setInternalSurface(next);
      writeStoredString(KEY_SURFACE, next);
      onControlledSurfaceChange?.(next);
    },
    [onControlledSurfaceChange],
  );

  const flushAck = useCallback(() => {
    if (ackTimerRef.current) {
      clearTimeout(ackTimerRef.current);
      ackTimerRef.current = null;
    }
    const bytes = ackBytesRef.current;
    ackBytesRef.current = 0;
    const targetId = terminalIdRef.current;
    const aid = attachIdRef.current;
    if (bytes > 0 && bridgeRef.current && targetId) {
      void bridgeRef.current
        .invoke("terminal.ack", { terminalId: targetId, bytes, ...(aid ? { attachId: aid } : {}) })
        .catch(() => {});
    }
  }, []);

  const queueAck = useCallback(
    (bytes: number) => {
      if (!visibleRef.current || bytes <= 0) return;
      ackBytesRef.current += bytes;
      if (ackBytesRef.current >= ACK_FLUSH_BYTES) {
        flushAck();
      } else if (!ackTimerRef.current) {
        ackTimerRef.current = setTimeout(() => {
          ackTimerRef.current = null;
          flushAck();
        }, ACK_FLUSH_MS);
      }
    },
    [flushAck],
  );

  const writeAndAck = useCallback(
    (data: string) => {
      if (!data) return;
      const bytes = utf8Encoder.encode(data).byteLength;
      const inst = instRef.current;
      if (inst) {
        inst.term.write(data, () => queueAck(bytes));
      } else {
        queueAck(bytes);
      }
    },
    [queueAck],
  );

  const resizeSyncRef = useRef<ReturnType<typeof createTerminalResizeSync> | null>(null);
  if (!resizeSyncRef.current) {
    resizeSyncRef.current = createTerminalResizeSync(
      (payload) => {
        if (!bridgeRef.current) return Promise.reject(new Error("UI bridge unavailable."));
        return bridgeRef.current.invoke("terminal.resize", { ...payload });
      },
      (dims) => {
        const stage = stageRef.current;
        if (stage) {
          stage.dataset.syncedCols = String(dims.cols);
          stage.dataset.syncedRows = String(dims.rows);
        }
      },
    );
  }

  const releaseForId = useCallback((idToRelease: string | null) => {
    if (ackTimerRef.current) {
      clearTimeout(ackTimerRef.current);
      ackTimerRef.current = null;
    }
    ackBytesRef.current = 0;
    attachedSeqRef.current = null;
    attachingRef.current = null;
    const aid = attachIdRef.current;
    attachIdRef.current = null;
    resizeSyncRef.current?.onReleased();
    if (idToRelease && bridgeRef.current) {
      void bridgeRef.current
        .invoke("terminal.ack", {
          terminalId: idToRelease,
          release: true,
          ...(aid ? { attachId: aid } : {}),
        })
        .catch(() => {});
    }
  }, []);

  const fitNow = useCallback((forceSync = false) => {
    const inst = instRef.current;
    if (!inst || !visibleRef.current) return;
    const dims = fitXtermLocal(inst);
    if (!dims) return;
    const stage = stageRef.current;
    if (stage) {
      stage.dataset.termCols = String(dims.cols);
      stage.dataset.termRows = String(dims.rows);
    }
    resizeSyncRef.current?.sync(dims, { force: forceSync });
  }, []);

  const scheduleFit = useCallback(
    (immediate = false, withSettle = false) => {
      if (fitTimerRef.current) {
        clearTimeout(fitTimerRef.current);
        fitTimerRef.current = null;
      }
      if (withSettle) {
        if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = null;
          requestAnimationFrame(() => fitNow(false));
        }, XTERM_RESIZE_SETTLE_MS);
      }
      if (immediate) {
        fitNow(false);
        return;
      }
      fitTimerRef.current = setTimeout(() => {
        fitTimerRef.current = null;
        fitNow(false);
      }, XTERM_FIT_DEBOUNCE_MS);
    },
    [fitNow],
  );

  const attachCurrent = useCallback(
    async (idToAttach: string) => {
      const activeBridge = bridgeRef.current;
      if (!activeBridge || !idToAttach || !visibleRef.current) return;
      const epoch = ++attachEpochRef.current;
      const pending: PendingAttach = { epoch, terminalId: idToAttach, buffer: [] };
      attachingRef.current = pending;
      try {
        const res = await activeBridge.invoke<TerminalAttachResult & { attachId?: string }>("terminal.attach", {
          terminalId: idToAttach,
        });
        const responseAttachId = typeof res?.attachId === "string" && res.attachId.trim() ? res.attachId.trim() : null;
        const isCurrentAttempt =
          mountedRef.current &&
          attachEpochRef.current === epoch &&
          terminalIdRef.current === idToAttach &&
          visibleRef.current;
        if (!isCurrentAttempt) {
          if (attachingRef.current?.epoch === epoch) {
            attachingRef.current = null;
          }
          const supersededBySameId =
            mountedRef.current &&
            visibleRef.current &&
            terminalIdRef.current === idToAttach;
          if (!supersededBySameId || responseAttachId) {
            void activeBridge
              .invoke("terminal.ack", {
                terminalId: idToAttach,
                release: true,
                ...(responseAttachId ? { attachId: responseAttachId } : {}),
              })
              .catch(() => {});
          }
          return;
        }
        wasAttachedIdRef.current = idToAttach;
        attachIdRef.current = responseAttachId;
        resizeSyncRef.current?.onAttached(idToAttach, responseAttachId);
        setViewError(null);
        if (res.session.status === "exited") {
          setExitedEvent({
            terminalId: idToAttach,
            exitCode: res.session.exitCode ?? null,
            signal: res.session.signal ?? null,
            exitedAt: res.session.exitedAt ?? new Date().toISOString(),
          });
          emitReadiness("exited");
        } else {
          setExitedEvent(null);
        }
        const prevRendered = renderedSeqRef.current;
        attachedSeqRef.current = res.seq;
        renderedSeqRef.current = res.seq;
        let receivedOutput = Boolean(res.replay && res.replay.length > 0);
        if (prevRendered === null || res.seq !== prevRendered) {
          const inst = instRef.current;
          if (inst) {
            inst.term.reset();
            if (res.replay) inst.term.write(res.replay);
          }
        }
        if (attachingRef.current?.epoch === epoch) {
          attachingRef.current = null;
        }
        for (const chunk of pending.buffer) {
          if (chunk.attachId && responseAttachId && chunk.attachId !== responseAttachId) continue;
          const action = classifyTerminalSeq(attachedSeqRef.current, chunk.seq, chunk.resync);
          if (action === "ignore") continue;
          if (action === "gap") {
            releaseForId(idToAttach);
            renderedSeqRef.current = null;
            void attachCurrent(idToAttach);
            return;
          }
          attachedSeqRef.current = chunk.seq;
          renderedSeqRef.current = chunk.seq;
          if (chunk.data) {
            receivedOutput = true;
            writeAndAck(chunk.data);
          }
        }
        if (res.session.status !== "exited" && receivedOutput) {
          emitReadiness("ready");
        }
        // Immediately align backend PTY to the real fitted xterm dimensions (forced once after attach)
        // and re-verify on the next animation frame after replay settles (#9).
        fitNow(true);
        requestAnimationFrame(() => {
          fitNow(false);
          if (shouldFocusEmbeddedTerminal(visibleRef.current, focusedRef.current)) {
            instRef.current?.term.focus();
          }
        });
      } catch (error) {
        if (mountedRef.current && attachEpochRef.current === epoch) {
          if (attachingRef.current?.epoch === epoch) attachingRef.current = null;
          reportError(error);
        }
      }
    },
    [emitReadiness, fitNow, reportError, writeAndAck],
  );

  // Mount xterm once per terminalId so switching sessions gets a clean scrollback.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !terminalId) return;
    setExitedEvent(null);
    setViewError(null);
    renderedSeqRef.current = null;
    readinessRef.current = null;
    emitReadiness("starting");

    const host = document.createElement("div");
    host.className = "sp-term-slot";
    host.dataset.terminalId = terminalId;
    host.dataset.active = "true";
    stage.appendChild(host);

    const mounted = createXtermInstance({
      host,
      fontSize: fontSizeRef.current,
      scrollback: scrollbackRef.current,
      cursorBlink: shouldFocusEmbeddedTerminal(visibleRef.current, focusedRef.current),
      theme: themeRef.current,
      getFontSize: () => fontSizeRef.current,
      getQuickSwitchShortcut: () => quickSwitchShortcutRef.current,
      onFontSizeChange: handleFontSizeChange,
      onHostShortcut: (action) => onHostShortcutRef.current?.(action) === true,
      onData: (data) => {
        if (!data || !bridgeRef.current) return;
        const aid = attachIdRef.current;
        void bridgeRef.current
          .invoke("terminal.write", { terminalId, data, ...(aid ? { attachId: aid } : {}) })
          .catch((error) => {
            if (mountedRef.current && visibleRef.current && terminalIdRef.current === terminalId) {
              reportError(error);
            }
          });
      },
      onOpenExternalUrl: (uri) => {
        if (bridgeRef.current?.openExternal) {
          void bridgeRef.current.openExternal(uri).catch(reportError);
        }
      },
    });
    instRef.current = mounted;

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => {
        if (visibleRef.current) scheduleFit(false, false);
      });
      observer.observe(stage);
    }

    const handleWindowResize = () => {
      if (visibleRef.current) scheduleFit(false, true);
    };
    window.addEventListener("resize", handleWindowResize);

    return () => {
      window.removeEventListener("resize", handleWindowResize);
      observer?.disconnect();
      if (fitTimerRef.current) {
        clearTimeout(fitTimerRef.current);
        fitTimerRef.current = null;
      }
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      instRef.current = null;
      disposeXtermInstance(mounted);
      host.remove();
    };
  }, [terminalId, emitReadiness, handleFontSizeChange, reportError, scheduleFit]);

  // Attach when visible; release strictly this terminalId when hidden or unmounted.
  useEffect(() => {
    if (!terminalId || !bridge || !visible) return;
    void attachCurrent(terminalId);
    return () => {
      attachEpochRef.current += 1;
      const releaseId = wasAttachedIdRef.current === terminalId ? terminalId : null;
      wasAttachedIdRef.current = null;
      releaseForId(releaseId);
    };
  }, [terminalId, bridge, visible, attachCurrent, releaseForId]);

  // Live-update theme, fontSize, scrollback & visibility/focus cursorBlink without clearing scrollback.
  useEffect(() => {
    const inst = instRef.current;
    if (!inst) return;
    inst.term.options.theme = resolved.theme;
    inst.term.options.cursorBlink = shouldFocusEmbeddedTerminal(visible, focused);
    if (
      typeof scrollback === "number" &&
      Number.isFinite(scrollback) &&
      scrollback >= 100 &&
      inst.term.options.scrollback !== Math.trunc(scrollback)
    ) {
      inst.term.options.scrollback = Math.trunc(scrollback);
    }
    if (inst.term.options.fontSize !== fontSize) {
      inst.term.options.fontSize = fontSize;
      inst.lastCols = 0;
      inst.lastRows = 0;
    }
    if (visible) {
      const frame = requestAnimationFrame(() => fitNow());
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [resolved.theme, fontSize, scrollback, visible, focused, fitNow]);

  // Transfer xterm keyboard focus whenever this pane becomes visible & focused (or focusNonce bumps).
  useEffect(() => {
    if (!shouldFocusEmbeddedTerminal(visible, focused)) return;
    const frame = requestAnimationFrame(() => {
      if (shouldFocusEmbeddedTerminal(visibleRef.current, focusedRef.current)) {
        instRef.current?.term.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [terminalId, visible, focused, focusNonce]);

  useUiEvent<PeerTerminalDataEvent>("terminal.data", (ev) => {
    if (
      !visibleRef.current ||
      !ev ||
      ev.terminalId !== terminalIdRef.current ||
      (typeof ev.data !== "string" && !ev.resync)
    ) {
      return;
    }
    const pending = attachingRef.current;
    if (pending && pending.terminalId === ev.terminalId) {
      pending.buffer.push(ev);
      return;
    }
    if (ev.attachId && attachIdRef.current && ev.attachId !== attachIdRef.current) {
      return;
    }
    if (typeof ev.seq === "number" || ev.resync) {
      const action = classifyTerminalSeq(attachedSeqRef.current, ev.seq ?? 0, ev.resync);
      if (action === "ignore") return;
      if (action === "gap") {
        const idToReattach = terminalIdRef.current;
        releaseForId(idToReattach);
        renderedSeqRef.current = null;
        void attachCurrent(idToReattach);
        return;
      }
      attachedSeqRef.current = ev.seq;
      renderedSeqRef.current = ev.seq;
    }
    if (ev.data) {
      emitReadiness("ready");
      writeAndAck(ev.data);
    }
  });

  useUiEvent<TerminalExitEvent & { removed?: true }>("terminal.exit", (ev) => {
    if (!ev || ev.terminalId !== terminalIdRef.current) return;
    if (ev.removed === true) {
      if (ackTimerRef.current) {
        clearTimeout(ackTimerRef.current);
        ackTimerRef.current = null;
      }
      ackBytesRef.current = 0;
      wasAttachedIdRef.current = null;
      attachIdRef.current = null;
      resizeSyncRef.current?.onReleased();
    }
    setExitedEvent(ev);
    emitReadiness("exited");
    onExitRef.current?.(ev);
  });

  useUiEvent("throne.reconnected", () => {
    if (!visibleRef.current || !terminalIdRef.current) return;
    releaseForId(null);
    renderedSeqRef.current = null;
    void attachCurrent(terminalIdRef.current);
  });

  const handleClear = useCallback(() => {
    instRef.current?.term.clear();
    instRef.current?.term.focus();
  }, []);

  const prevClearSignalRef = useRef(clearSignal);
  useEffect(() => {
    if (clearSignal !== prevClearSignalRef.current) {
      prevClearSignalRef.current = clearSignal;
      if (clearSignal > 0) handleClear();
    }
  }, [clearSignal, handleClear]);

  return (
    <section
      className={`sp-term-panel sp-embed-term${className ? ` ${className}` : ""}`}
      data-surface={resolved.effectiveMode}
      data-terminal-id={terminalId}
      aria-label={title || tr(zh, "内嵌终端", "Embedded Terminal")}
    >
      {!hideHeader && (
        <header className="sp-term-header sp-embed-term-header">
          <div className="sp-embed-term-start">
            <span
              className={`sp-term-dot${exitedEvent ? " is-exited" : " is-tui"}`}
              aria-hidden="true"
            />
            {title && (
              <span className="sp-embed-term-title" title={title}>
                {title}
              </span>
            )}
            {subtitle && (
              <span className="sp-embed-term-subtitle" title={subtitle}>
                {subtitle}
              </span>
            )}
          </div>

          <div className="sp-term-actions">
            <TerminalToolbarControls
              zh={zh}
              fontSize={fontSize}
              surface={surface}
              onFontSizeChange={handleFontSizeChange}
              onClear={handleClear}
              onSurfaceChange={handleSurfaceChange}
            />
          </div>
        </header>
      )}

      {viewError && (
        <div className="sp-term-banner is-tui" role="alert">
          <span className="sp-term-banner-text sp-selectable" title={viewError}>
            {viewError}
          </span>
          <button type="button" className="sp-term-pill-btn" onClick={() => setViewError(null)}>
            {tr(zh, "关闭", "Dismiss")}
          </button>
        </div>
      )}

      {!hideHeader && exitedEvent && (
        <div className="sp-term-banner is-exited" role="status">
          <span className="sp-term-banner-text">{formatExitSummary(exitedEvent, zh)}</span>
        </div>
      )}

      <div
        className="sp-term-stage"
        ref={stageRef}
        style={{ backgroundColor: resolved.theme.background }}
        onMouseDown={() => instRef.current?.term.focus()}
      />
    </section>
  );
}

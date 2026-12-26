import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  QuickSwitchShortcut,
  ResolvedTheme,
  TerminalSessionInfo,
} from "@hikoo-core/ai-law-contracts";
import { useUiPreferences } from "../react/bridge.js";
import {
  clampTerminalFontSize,
  resolveTerminalTheme,
  type TerminalSurfaceMode,
} from "./terminal-themes.js";
import { TerminalToolbarControls } from "./TerminalToolbarControls.js";
import {
  createTerminalPanelResizeRegistry,
  type TerminalPanelResizeRegistry,
} from "./cli-workbench-model.js";
import {
  XTERM_FIT_DEBOUNCE_MS,
  XTERM_RESIZE_SETTLE_MS,
  createXtermInstance,
  disposeXtermInstance,
  type MountedXterm,
} from "./xterm-instance.js";

export interface TerminalPanelHandle {
  writeOutput(terminalId: string, data: string, onWritten?: () => void): void;
  resetAndWrite(terminalId: string, data: string, onWritten?: () => void): void;
  focusActive(): void;
  fitActive(immediate?: boolean): void;
  markAttached(terminalId: string, attachId?: string | null): void;
  markReleased(terminalId?: string): void;
}

export interface TerminalPanelProps {
  sessions: readonly TerminalSessionInfo[];
  activeId: string | null;
  visible: boolean;
  appTheme: ResolvedTheme;
  surface: TerminalSurfaceMode;
  fontSize: number;
  zh: boolean;
  isDragging?: boolean;
  quickSwitchShortcut?: QuickSwitchShortcut;
  onSelectTab(terminalId: string): void;
  onNewTerminal(): void;
  onCloseTerminal(terminalId: string): void;
  onInput(terminalId: string, data: string): void;
  onResize(terminalId: string, cols: number, rows: number): void | Promise<unknown>;
  onFontSizeChange(size: number): void;
  onSurfaceChange(surface: TerminalSurfaceMode): void;
  onOpenExternal?(terminalId: string): void;
  onOpenExternalUrl?(url: string): void;
  onHide(): void;
}

interface PendingChunk {
  data: string;
  onWritten?: () => void;
}

function tr(zh: boolean, cn: string, en: string): string {
  return zh ? cn : en;
}

function exitSummary(session: TerminalSessionInfo, zh: boolean): string {
  if (session.signal) {
    return tr(zh, `进程已终止 (${session.signal})`, `Process terminated (${session.signal})`);
  }
  const code = session.exitCode ?? 0;
  return tr(zh, `进程已退出 (退出码 ${code})`, `Process exited (code ${code})`);
}

export const TerminalPanel = forwardRef<TerminalPanelHandle, TerminalPanelProps>(
  function TerminalPanel(props, ref) {
    const {
      sessions,
      activeId,
      visible,
      appTheme,
      surface,
      fontSize,
      zh,
      isDragging = false,
      quickSwitchShortcut: quickSwitchShortcutProp,
      onSelectTab,
      onNewTerminal,
      onCloseTerminal,
      onInput,
      onResize,
      onFontSizeChange,
      onSurfaceChange,
      onOpenExternal,
      onOpenExternalUrl,
      onHide,
    } = props;

    const { preferences } = useUiPreferences();
    const effectiveQuickSwitchShortcut = quickSwitchShortcutProp ?? preferences.quickSwitchShortcut;

    const stageRef = useRef<HTMLDivElement | null>(null);
    const instancesRef = useRef<Map<string, MountedXterm>>(new Map());
    const resizeRegistryRef = useRef<TerminalPanelResizeRegistry | null>(null);
    const pendingChunksRef = useRef<Map<string, PendingChunk[]>>(new Map());
    const fitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);

    const resolved = useMemo(
      () => resolveTerminalTheme(appTheme, surface),
      [appTheme, surface],
    );
    const clampedFontSize = clampTerminalFontSize(fontSize);

    const activeIdRef = useRef(activeId);
    const visibleRef = useRef(visible);
    const fontSizeRef = useRef(clampedFontSize);
    const quickSwitchShortcutRef = useRef<QuickSwitchShortcut | undefined>(effectiveQuickSwitchShortcut);
    const themeRef = useRef(resolved.theme);
    const sessionsRef = useRef(sessions);
    const onInputRef = useRef(onInput);
    const onResizeRef = useRef(onResize);
    const onFontSizeChangeRef = useRef(onFontSizeChange);
    const onCloseTerminalRef = useRef(onCloseTerminal);
    const onOpenExternalUrlRef = useRef(onOpenExternalUrl);

    activeIdRef.current = activeId;
    visibleRef.current = visible;
    fontSizeRef.current = clampedFontSize;
    quickSwitchShortcutRef.current = effectiveQuickSwitchShortcut;
    themeRef.current = resolved.theme;
    sessionsRef.current = sessions;
    onInputRef.current = onInput;
    onResizeRef.current = onResize;
    onFontSizeChangeRef.current = onFontSizeChange;
    onCloseTerminalRef.current = onCloseTerminal;
    onOpenExternalUrlRef.current = onOpenExternalUrl;

    const requestCloseTab = useCallback((terminalId: string) => {
      const target = sessionsRef.current.find((s) => s.terminalId === terminalId);
      if (target && target.kind === "tui" && target.status === "running") {
        setConfirmCloseId(terminalId);
        return;
      }
      setConfirmCloseId((curr) => (curr === terminalId ? null : curr));
      onCloseTerminalRef.current(terminalId);
    }, []);

    const getResizeRegistry = useCallback((): TerminalPanelResizeRegistry => {
      if (!resizeRegistryRef.current) {
        resizeRegistryRef.current = createTerminalPanelResizeRegistry(
          async ({ terminalId, cols, rows }) => {
            await onResizeRef.current(terminalId, cols, rows);
          },
          (terminalId, syncedDims) => {
            const stage = stageRef.current;
            if (stage && activeIdRef.current === terminalId) {
              stage.dataset.syncedCols = String(syncedDims.cols);
              stage.dataset.syncedRows = String(syncedDims.rows);
            }
          },
        );
      }
      return resizeRegistryRef.current;
    }, []);

    const fitInstanceNow = useCallback(
      (terminalId: string | null, forceNotify = false) => {
        if (!terminalId || !visibleRef.current) return;
        const inst = instancesRef.current.get(terminalId);
        if (!inst) return;
        const dims = getResizeRegistry().fit(terminalId, inst, { force: forceNotify });
        const stage = stageRef.current;
        if (dims && stage) {
          stage.dataset.termCols = String(dims.cols);
          stage.dataset.termRows = String(dims.rows);
        }
      },
      [getResizeRegistry],
    );

    const scheduleFit = useCallback(
      (terminalId: string | null, immediate = false, withSettle = false) => {
        if (fitTimerRef.current) {
          clearTimeout(fitTimerRef.current);
          fitTimerRef.current = null;
        }
        if (withSettle) {
          if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
          settleTimerRef.current = setTimeout(() => {
            settleTimerRef.current = null;
            requestAnimationFrame(() => fitInstanceNow(activeIdRef.current, false));
          }, XTERM_RESIZE_SETTLE_MS);
        }
        if (immediate) {
          fitInstanceNow(terminalId, true);
          return;
        }
        fitTimerRef.current = setTimeout(() => {
          fitTimerRef.current = null;
          fitInstanceNow(activeIdRef.current, false);
        }, XTERM_FIT_DEBOUNCE_MS);
      },
      [fitInstanceNow],
    );

    const mountTerminal = useCallback(
      (terminalId: string, host: HTMLDivElement): MountedXterm => {
        const mounted = createXtermInstance({
          host,
          fontSize: fontSizeRef.current,
          theme: themeRef.current,
          getFontSize: () => fontSizeRef.current,
          getQuickSwitchShortcut: () => quickSwitchShortcutRef.current,
          onFontSizeChange: (size) => onFontSizeChangeRef.current(size),
          onData: (data) => onInputRef.current(terminalId, data),
          onOpenExternalUrl: (uri) => onOpenExternalUrlRef.current?.(uri),
          onCloseShortcut: () => requestCloseTab(terminalId),
        });
        instancesRef.current.set(terminalId, mounted);
        getResizeRegistry().onMounted(terminalId);

        const pending = pendingChunksRef.current.get(terminalId);
        if (pending && pending.length > 0) {
          pendingChunksRef.current.delete(terminalId);
          for (const chunk of pending) {
            if (chunk.data) mounted.term.write(chunk.data, chunk.onWritten);
            else chunk.onWritten?.();
          }
        }
        return mounted;
      },
      [requestCloseTab],
    );

    const drainPendingCallbacks = useCallback((terminalId: string) => {
      const pending = pendingChunksRef.current.get(terminalId);
      if (!pending) return;
      pendingChunksRef.current.delete(terminalId);
      for (const chunk of pending) chunk.onWritten?.();
    }, []);

    const disposeTerminal = useCallback((terminalId: string) => {
      drainPendingCallbacks(terminalId);
      resizeRegistryRef.current?.dispose(terminalId);
      const inst = instancesRef.current.get(terminalId);
      if (!inst) return;
      instancesRef.current.delete(terminalId);
      disposeXtermInstance(inst);
      inst.host.remove();
    }, [drainPendingCallbacks]);

    // Synchronize mounted xterm instances with the active session list.
    useEffect(() => {
      const stage = stageRef.current;
      if (!stage) return;
      const keepIds = new Set(sessions.map((s) => s.terminalId));

      for (const existingId of [...instancesRef.current.keys()]) {
        if (!keepIds.has(existingId)) disposeTerminal(existingId);
      }

      for (const session of sessions) {
        let inst = instancesRef.current.get(session.terminalId);
        if (!inst) {
          const host = document.createElement("div");
          host.className = "sp-term-slot";
          host.dataset.terminalId = session.terminalId;
          host.dataset.active = session.terminalId === activeId ? "true" : "false";
          stage.appendChild(host);
          inst = mountTerminal(session.terminalId, host);
        }
        inst.host.dataset.active = session.terminalId === activeId ? "true" : "false";
      }

      if (confirmCloseId && !keepIds.has(confirmCloseId)) {
        setConfirmCloseId(null);
      }
    }, [sessions, activeId, confirmCloseId, mountTerminal, disposeTerminal]);

    // Dispose all xterm instances on unmount.
    useEffect(() => {
      return () => {
        if (fitTimerRef.current) {
          clearTimeout(fitTimerRef.current);
          fitTimerRef.current = null;
        }
        if (settleTimerRef.current) {
          clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }
        for (const id of [...instancesRef.current.keys()]) {
          disposeTerminal(id);
        }
      };
    }, [disposeTerminal]);

    // Live-update theme & fontSize without clearing scrollback.
    useEffect(() => {
      for (const inst of instancesRef.current.values()) {
        inst.term.options.theme = resolved.theme;
        if (inst.term.options.fontSize !== clampedFontSize) {
          inst.term.options.fontSize = clampedFontSize;
          inst.lastCols = 0;
          inst.lastRows = 0;
        }
      }
      if (visible && activeId) {
        const frame = requestAnimationFrame(() => fitInstanceNow(activeId));
        return () => cancelAnimationFrame(frame);
      }
      return undefined;
    }, [resolved.theme, clampedFontSize, visible, activeId, fitInstanceNow]);

    // Refit and focus whenever visibility or active tab changes (forceNotify guarantees PTY sync).
    useEffect(() => {
      setConfirmCloseId(null);
      if (!visible || !activeId) return;
      const frame = requestAnimationFrame(() => {
        fitInstanceNow(activeId, true);
        instancesRef.current.get(activeId)?.term.focus();
      });
      return () => cancelAnimationFrame(frame);
    }, [visible, activeId, fitInstanceNow]);

    // Observe container resize AND window resize (drag / maximize / macOS fullscreen settle, #9).
    useEffect(() => {
      const stage = stageRef.current;
      let observer: ResizeObserver | null = null;
      if (stage && typeof ResizeObserver === "function") {
        observer = new ResizeObserver(() => {
          if (!visibleRef.current || !activeIdRef.current) return;
          scheduleFit(activeIdRef.current, false, false);
        });
        observer.observe(stage);
      }
      const handleWindowResize = () => {
        if (!visibleRef.current || !activeIdRef.current) return;
        scheduleFit(activeIdRef.current, false, true);
      };
      window.addEventListener("resize", handleWindowResize);
      return () => {
        window.removeEventListener("resize", handleWindowResize);
        observer?.disconnect();
      };
    }, [scheduleFit]);

    // Flush final fit right when splitter drag finishes.
    const prevDraggingRef = useRef(isDragging);
    useEffect(() => {
      if (prevDraggingRef.current && !isDragging && visible && activeId) {
        scheduleFit(activeId, true);
      }
      prevDraggingRef.current = isDragging;
    }, [isDragging, visible, activeId, scheduleFit]);

    useImperativeHandle(
      ref,
      () => ({
        writeOutput(terminalId, data, onWritten) {
          if (!data) {
            onWritten?.();
            return;
          }
          const inst = instancesRef.current.get(terminalId);
          if (inst) {
            inst.term.write(data, onWritten);
            return;
          }
          const queue = pendingChunksRef.current.get(terminalId) ?? [];
          queue.push({ data, onWritten });
          pendingChunksRef.current.set(terminalId, queue);
        },
        resetAndWrite(terminalId, data, onWritten) {
          drainPendingCallbacks(terminalId);
          const inst = instancesRef.current.get(terminalId);
          if (inst) {
            inst.term.reset();
            if (data) inst.term.write(data, onWritten);
            else onWritten?.();
            return;
          }
          if (data) pendingChunksRef.current.set(terminalId, [{ data, onWritten }]);
          else onWritten?.();
        },
        focusActive() {
          const id = activeIdRef.current;
          if (id) instancesRef.current.get(id)?.term.focus();
        },
        fitActive(immediate = false) {
          scheduleFit(activeIdRef.current, immediate);
        },
        markAttached(terminalId, attachId = null) {
          const inst = instancesRef.current.get(terminalId) ?? null;
          const dims = getResizeRegistry().markAttached(
            terminalId,
            attachId,
            inst,
            visibleRef.current && activeIdRef.current === terminalId,
          );
          const stage = stageRef.current;
          if (dims && stage) {
            stage.dataset.termCols = String(dims.cols);
            stage.dataset.termRows = String(dims.rows);
          }
        },
        markReleased(terminalId) {
          resizeRegistryRef.current?.markReleased(terminalId);
        },
      }),
      [drainPendingCallbacks, getResizeRegistry, scheduleFit],
    );

    const activeSession = useMemo(
      () => sessions.find((s) => s.terminalId === activeId) ?? null,
      [sessions, activeId],
    );

    const confirmSession = useMemo(
      () => (confirmCloseId ? sessions.find((s) => s.terminalId === confirmCloseId) ?? null : null),
      [sessions, confirmCloseId],
    );

    useEffect(() => {
      if (!confirmCloseId) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        setConfirmCloseId(null);
      };
      window.addEventListener("keydown", onKeyDown, true);
      return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [confirmCloseId]);

    const handleClearActive = useCallback(() => {
      if (!activeId) return;
      instancesRef.current.get(activeId)?.term.clear();
      instancesRef.current.get(activeId)?.term.focus();
    }, [activeId]);

    return (
      <section
        className="sp-term-panel"
        data-surface={resolved.effectiveMode}
        aria-label={tr(zh, "内嵌终端", "Embedded Terminal")}
      >
        <header className="sp-term-header">
          <div className="sp-term-tabs" role="tablist" aria-label={tr(zh, "终端标签页", "Terminal Tabs")}>
            {sessions.map((session) => {
              const isSelected = session.terminalId === activeId;
              const isTui = session.kind === "tui";
              const isExited = session.status === "exited";
              return (
                <div
                  key={session.terminalId}
                  className={`sp-term-tab-wrap${isSelected ? " is-active" : ""}${isTui ? " is-tui" : ""}${isExited ? " is-exited" : ""}`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="sp-term-tab"
                    title={session.cwd ? `${session.title} · ${session.cwd}` : session.title}
                    onClick={() => onSelectTab(session.terminalId)}
                  >
                    <span className="sp-term-dot" aria-hidden="true" />
                    <span className="sp-term-tab-title">{session.title}</span>
                    {isTui && (
                      <span className="sp-term-tui-badge">
                        {tr(zh, "TUI 接管", "TUI")}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="sp-term-tab-close"
                    aria-label={tr(zh, `关闭终端 ${session.title}`, `Close terminal ${session.title}`)}
                    title={tr(zh, "关闭终端 (⌘W)", "Close terminal (⌘W)")}
                    onClick={() => requestCloseTab(session.terminalId)}
                  >
                    <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
                    </svg>
                  </button>
                </div>
              );
            })}

            <button
              type="button"
              className="sp-term-icon-btn sp-term-add-btn"
              aria-label={tr(zh, "新建终端", "New Terminal")}
              title={tr(zh, "新建终端", "New Terminal")}
              onClick={onNewTerminal}
            >
              <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 3.5v9M3.5 8h9" />
              </svg>
            </button>
          </div>

          <div className="sp-term-actions">
            <TerminalToolbarControls
              zh={zh}
              fontSize={clampedFontSize}
              surface={surface}
              clearDisabled={!activeSession}
              onFontSizeChange={onFontSizeChange}
              onClear={handleClearActive}
              onSurfaceChange={onSurfaceChange}
            />

            {onOpenExternal && (
              <button
                type="button"
                className="sp-term-icon-btn"
                disabled={!activeSession}
                aria-label={tr(zh, "在外部终端打开", "Open in external terminal")}
                title={tr(zh, "在外部终端打开当前目录", "Open current folder in external terminal")}
                onClick={() => {
                  if (activeSession) onOpenExternal(activeSession.terminalId);
                }}
              >
                <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M9.5 3.5h3v3M7 9l5.5-5.5M12 9.5v2.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.5" />
                </svg>
              </button>
            )}

            <button
              type="button"
              className="sp-term-icon-btn"
              aria-label={tr(zh, "收起终端面板", "Hide terminal panel")}
              title={tr(zh, "收起终端面板 (Ctrl+` / ⌘J)", "Hide terminal panel (Ctrl+` / ⌘J)")}
              onClick={onHide}
            >
              <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                <path d="m4 6 4 4 4-4" />
              </svg>
            </button>
          </div>
        </header>

        {confirmSession && (
          <div
            className="sp-term-confirm"
            role="alertdialog"
            aria-label={tr(zh, "确认结束 TUI 接管", "Confirm closing TUI takeover")}
            onKeyDown={(event) => {
              if (event.key === "Escape") setConfirmCloseId(null);
            }}
          >
            <span className="sp-term-confirm-text">
              {tr(
                zh,
                `确认关闭「${confirmSession.title}」并交回后台自动托管？`,
                `Close "${confirmSession.title}" and return control to headless mode?`,
              )}
            </span>
            <div className="sp-term-confirm-actions">
              <button
                type="button"
                className="sp-term-pill-btn is-danger"
                onClick={() => {
                  const id = confirmSession.terminalId;
                  setConfirmCloseId(null);
                  onCloseTerminal(id);
                }}
              >
                {tr(zh, "确认交回", "Hand Back")}
              </button>
              <button
                type="button"
                className="sp-term-pill-btn"
                onClick={() => setConfirmCloseId(null)}
              >
                {tr(zh, "取消", "Cancel")}
              </button>
            </div>
          </div>
        )}

        {activeSession && activeSession.kind === "tui" && activeSession.status === "running" && !confirmSession && (
          <div className="sp-term-banner is-tui" role="status">
            <span className="sp-term-banner-dot" aria-hidden="true" />
            <span className="sp-term-banner-text">
              {tr(
                zh,
                "TUI 人工接管中 · 期间群聊来信自动排队，退出 CLI 或关闭此标签后无损恢复后台托管",
                "TUI takeover active · Group messages queue safely and resume automatically on exit",
              )}
            </span>
            <button
              type="button"
              className="sp-term-pill-btn"
              onClick={() => requestCloseTab(activeSession.terminalId)}
            >
              {tr(zh, "结束接管", "Hand Back")}
            </button>
          </div>
        )}

        {activeSession && activeSession.status === "exited" && (
          <div className="sp-term-banner is-exited" role="status">
            <span className="sp-term-banner-text">{exitSummary(activeSession, zh)}</span>
            <div className="sp-term-confirm-actions">
              <button
                type="button"
                className="sp-term-pill-btn"
                onClick={onNewTerminal}
              >
                {tr(zh, "新建终端", "New Terminal")}
              </button>
              <button
                type="button"
                className="sp-term-pill-btn"
                onClick={() => onCloseTerminal(activeSession.terminalId)}
              >
                {tr(zh, "关闭标签", "Close Tab")}
              </button>
            </div>
          </div>
        )}

        <div
          className="sp-term-stage"
          ref={stageRef}
          style={{ backgroundColor: resolved.theme.background }}
        >
          {sessions.length === 0 && (
            <div className="sp-term-empty">
              <p className="sp-term-empty-title">
                {tr(zh, "暂无活动终端", "No active terminal sessions")}
              </p>
              <p className="sp-term-empty-hint">
                {tr(
                  zh,
                  "按 Ctrl+` 或 ⌘J 随时呼出收起，支持多标签交互与三 CLI 无损 TUI 接管。",
                  "Press Ctrl+` or ⌘J anytime to toggle. Supports multi-tab PTY and lossless CLI TUI takeover.",
                )}
              </p>
              <button
                type="button"
                className="sp-term-empty-cta"
                onClick={onNewTerminal}
              >
                {tr(zh, "新建交互终端", "New Terminal")}
              </button>
            </div>
          )}
        </div>
      </section>
    );
  },
);

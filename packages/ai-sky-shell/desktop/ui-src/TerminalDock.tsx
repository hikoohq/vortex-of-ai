import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  supportsEmbeddedTerminal,
  type ResolvedTheme,
  type TerminalAppsResult,
  type TerminalAttachResult,
  type TerminalDataEvent,
  type TerminalExitEvent,
  type TerminalOpenedEvent,
  type TerminalSessionInfo,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  extractVortexErrorCode,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  TERMINAL_DEFAULT_FONT_SIZE,
  TerminalPanel,
  clampTerminalFontSize,
  stepTerminalDataSeq,
  type TerminalPanelHandle,
  type TerminalSurfaceMode,
} from "@hikoo-core/ai-weaver-ui/terminal";
import { coreCall, isZhLocale } from "./types.js";

const KEY_BOTTOM_RATIO = "hikoo.terminal.dock.bottomRatio";
const KEY_FONT_SIZE = "hikoo.terminal.fontSize";
const KEY_SURFACE = "hikoo.terminal.surface";

const DEFAULT_BOTTOM_RATIO = 0.38;
const MIN_BOTTOM_RATIO = 0.2;
const MAX_BOTTOM_RATIO = 0.68;
const CLOSE_ANIMATION_MS = 140;
const ACK_FLUSH_BYTES = 32 * 1024;
const ACK_FLUSH_MS = 16;
const utf8Encoder = new TextEncoder();

const EMPTY_TERMINAL_APPS: TerminalAppsResult["apps"] = [];

export interface TerminalDockSummary {
  open: boolean;
  runningCount: number;
  tuiCount: number;
  embeddedSupported?: boolean;
}

export interface TerminalDockProps {
  /** "overlay" fills its dedicated Electron WebContentsView; "fallback" renders a fixed bottom drawer in non-Electron environments. */
  mode: "overlay" | "fallback";
  resolvedTheme: ResolvedTheme;
  /** Controlled visibility when running inside Electron's terminal-drawer overlay WebContentsView. */
  controlledOpen?: boolean;
  toggleSignal?: number;
  onRequestClose?: () => void;
  onSummaryChange?: (summary: TerminalDockSummary) => void;
  onError?: (message: string) => void;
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
    // Ignore storage quota or disabled storage errors.
  }
}

function clampBottomRatio(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BOTTOM_RATIO;
  return Math.max(MIN_BOTTOM_RATIO, Math.min(MAX_BOTTOM_RATIO, value));
}

function readStoredBottomRatio(): number {
  const raw = readStoredString(KEY_BOTTOM_RATIO);
  if (!raw) return DEFAULT_BOTTOM_RATIO;
  return clampBottomRatio(Number(raw));
}

function prefersInstantMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.spReducedMotion === "true") {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

export function isDockManagedTerminal(session: TerminalSessionInfo): boolean {
  return session.meta?.inline !== true && session.meta?.workbench !== true && session.kind !== "tui";
}

export function TerminalDock({
  mode,
  resolvedTheme,
  controlledOpen,
  toggleSignal = 0,
  onRequestClose,
  onSummaryChange,
  onError,
}: TerminalDockProps) {
  const isOverlay = mode === "overlay";
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const toast = usePaperToast();
  const zh = isZhLocale(locale);
  const panelRef = useRef<TerminalPanelHandle | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragRafRef = useRef<number>(0);
  const pendingDragYRef = useRef<number | null>(null);
  const pendingRatioRef = useRef<number | null>(null);
  const attachedSeqRef = useRef<Map<string, number>>(new Map());
  const attachIdsRef = useRef<Map<string, string | null>>(new Map());
  const attachEpochsRef = useRef<Map<string, number>>(new Map());
  const renderedSeqRef = useRef<Map<string, number>>(new Map());
  const attachingBuffersRef = useRef<Map<string, TerminalDataEvent[]>>(new Map());
  const ackBytesRef = useRef<Map<string, number>>(new Map());
  const ackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasOpenRef = useRef(false);
  const closingIdsRef = useRef<Set<string>>(new Set());
  const autoOpeningRef = useRef(false);
  const capsInFlightRef = useRef<Promise<boolean> | null>(null);
  const openSystemExternalRef = useRef<() => Promise<void>>(async () => {});

  const [localOpen, setLocalOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [animateEnter, setAnimateEnter] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [sessions, setSessions] = useState<TerminalSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dockError, setDockError] = useState<string | null>(null);
  const [terminalCaps, setTerminalCaps] = useState<TerminalAppsResult | null>(null);
  const [openingExternal, setOpeningExternal] = useState(false);
  const embeddedSupported =
    terminalCaps?.embeddedSupported ?? supportsEmbeddedTerminal(bridge?.platform);
  const externalApps = terminalCaps?.apps ?? EMPTY_TERMINAL_APPS;
  const defaultExternalApp = terminalCaps?.defaultApp ?? null;
  const capabilitiesLoaded = terminalCaps !== null;
  const [bottomRatio, setBottomRatio] = useState<number>(readStoredBottomRatio);
  const [fontSize, setFontSize] = useState<number>(() => {
    const raw = readStoredString(KEY_FONT_SIZE);
    return raw ? clampTerminalFontSize(Number(raw)) : TERMINAL_DEFAULT_FONT_SIZE;
  });
  const [surface, setSurface] = useState<TerminalSurfaceMode>(() =>
    readStoredString(KEY_SURFACE) === "dark" ? "dark" : "follow",
  );

  const open = isOverlay ? Boolean(controlledOpen) : localOpen;
  const openRef = useRef(open);
  const closingRef = useRef(closing);
  const sessionsRef = useRef(sessions);
  const embeddedSupportedRef = useRef(embeddedSupported);
  const terminalCapsRef = useRef(terminalCaps);
  openRef.current = open;
  closingRef.current = closing;
  sessionsRef.current = sessions;
  embeddedSupportedRef.current = embeddedSupported;
  terminalCapsRef.current = terminalCaps;

  const dockRendered = isOverlay ? true : open || closing;

  const reportError = useCallback(
    (error: unknown) => {
      const msg = formatVortexError(error);
      setDockError(msg);
      onError?.(msg);
    },
    [onError],
  );

  const flushAcks = useCallback(
    (targetId?: string) => {
      if (!bridge) {
        ackBytesRef.current.clear();
        return;
      }
      if (targetId) {
        const bytes = ackBytesRef.current.get(targetId);
        if (!bytes) return;
        ackBytesRef.current.delete(targetId);
        const attachId = attachIdsRef.current.get(targetId);
        void coreCall(bridge, "terminal.ack", {
          terminalId: targetId,
          bytes,
          ...(attachId ? { attachId } : {}),
        }).catch(() => {});
        return;
      }
      if (ackTimerRef.current) {
        clearTimeout(ackTimerRef.current);
        ackTimerRef.current = null;
      }
      for (const [id, bytes] of ackBytesRef.current) {
        if (bytes > 0) {
          const attachId = attachIdsRef.current.get(id);
          void coreCall(bridge, "terminal.ack", {
            terminalId: id,
            bytes,
            ...(attachId ? { attachId } : {}),
          }).catch(() => {});
        }
      }
      ackBytesRef.current.clear();
    },
    [bridge],
  );

  const queueAck = useCallback(
    (terminalId: string, bytes: number) => {
      if (!openRef.current || bytes <= 0) return;
      const next = (ackBytesRef.current.get(terminalId) ?? 0) + bytes;
      ackBytesRef.current.set(terminalId, next);
      if (next >= ACK_FLUSH_BYTES) {
        flushAcks(terminalId);
      } else if (!ackTimerRef.current) {
        ackTimerRef.current = setTimeout(() => {
          ackTimerRef.current = null;
          flushAcks();
        }, ACK_FLUSH_MS);
      }
    },
    [flushAcks],
  );

  const writeAndAck = useCallback(
    (terminalId: string, data: string) => {
      const bytes = utf8Encoder.encode(data).byteLength;
      panelRef.current?.writeOutput(terminalId, data, () => queueAck(terminalId, bytes));
    },
    [queueAck],
  );

  const releaseFlowControl = useCallback(() => {
    if (ackTimerRef.current) {
      clearTimeout(ackTimerRef.current);
      ackTimerRef.current = null;
    }
    const ids = new Set<string>([
      ...sessionsRef.current.map((s) => s.terminalId),
      ...attachedSeqRef.current.keys(),
      ...attachingBuffersRef.current.keys(),
    ]);
    const prevAttachIds = new Map(attachIdsRef.current);
    for (const terminalId of ids) {
      attachEpochsRef.current.set(terminalId, (attachEpochsRef.current.get(terminalId) ?? 0) + 1);
    }
    ackBytesRef.current.clear();
    attachedSeqRef.current.clear();
    attachIdsRef.current.clear();
    attachingBuffersRef.current.clear();
    panelRef.current?.markReleased();
    if (bridge) {
      for (const terminalId of ids) {
        const attachId = prevAttachIds.get(terminalId);
        void coreCall(bridge, "terminal.ack", {
          terminalId,
          release: true,
          ...(attachId ? { attachId } : {}),
        }).catch(() => {});
      }
    }
  }, [bridge]);

  const releaseSessionForResync = useCallback(
    (terminalId: string) => {
      if (!bridge) return;
      const prevAttachId = attachIdsRef.current.get(terminalId);
      ackBytesRef.current.delete(terminalId);
      attachedSeqRef.current.delete(terminalId);
      attachIdsRef.current.delete(terminalId);
      renderedSeqRef.current.delete(terminalId);
      attachingBuffersRef.current.delete(terminalId);
      panelRef.current?.markReleased(terminalId);
      void coreCall(bridge, "terminal.ack", {
        terminalId,
        release: true,
        ...(prevAttachId ? { attachId: prevAttachId } : {}),
      }).catch(() => {});
    },
    [bridge],
  );

  const attachSession = useCallback(
    async (terminalId: string) => {
      if (!bridge || !openRef.current) return;
      const epoch = (attachEpochsRef.current.get(terminalId) ?? 0) + 1;
      attachEpochsRef.current.set(terminalId, epoch);
      const pendingBuffer: TerminalDataEvent[] = [];
      attachingBuffersRef.current.set(terminalId, pendingBuffer);
      try {
        const res = await coreCall<TerminalAttachResult>(bridge, "terminal.attach", { terminalId });
        const responseAttachId =
          typeof res.attachId === "string" && res.attachId.trim() ? res.attachId.trim() : null;
        const isCurrent = openRef.current && attachEpochsRef.current.get(terminalId) === epoch;
        if (!isCurrent) {
          if (attachingBuffersRef.current.get(terminalId) === pendingBuffer) {
            attachingBuffersRef.current.delete(terminalId);
          }
          if (!openRef.current || responseAttachId) {
            void coreCall(bridge, "terminal.ack", {
              terminalId,
              release: true,
              ...(responseAttachId ? { attachId: responseAttachId } : {}),
            }).catch(() => {});
          }
          return;
        }
        const prevRendered = renderedSeqRef.current.get(terminalId);
        attachedSeqRef.current.set(terminalId, res.seq);
        attachIdsRef.current.set(terminalId, responseAttachId);
        renderedSeqRef.current.set(terminalId, res.seq);
        if (prevRendered === undefined || res.seq !== prevRendered) {
          panelRef.current?.resetAndWrite(terminalId, res.replay);
        }
        if (attachingBuffersRef.current.get(terminalId) === pendingBuffer) {
          attachingBuffersRef.current.delete(terminalId);
        }
        for (const chunk of pendingBuffer) {
          const decision = stepTerminalDataSeq(
            {
              attachedSeq: attachedSeqRef.current.get(terminalId) ?? null,
              renderedSeq: renderedSeqRef.current.get(terminalId) ?? null,
              attachId: attachIdsRef.current.get(terminalId) ?? null,
            },
            chunk,
          );
          if (decision.kind === "ignore") continue;
          if (decision.kind === "resync") {
            releaseSessionForResync(terminalId);
            void attachSession(terminalId);
            return;
          }
          attachedSeqRef.current.set(terminalId, decision.state.attachedSeq!);
          renderedSeqRef.current.set(terminalId, decision.state.renderedSeq!);
          if (decision.data) writeAndAck(terminalId, decision.data);
        }
        panelRef.current?.markAttached(terminalId, responseAttachId);
      } catch (error) {
        if (attachingBuffersRef.current.get(terminalId) === pendingBuffer) {
          attachingBuffersRef.current.delete(terminalId);
        }
        if (openRef.current && attachEpochsRef.current.get(terminalId) === epoch) {
          reportError(error);
        }
      }
    },
    [bridge, releaseSessionForResync, reportError, writeAndAck],
  );

  const resyncSession = useCallback(
    (terminalId: string) => {
      if (!bridge || !openRef.current) return;
      releaseSessionForResync(terminalId);
      void attachSession(terminalId);
    },
    [attachSession, bridge, releaseSessionForResync],
  );

  const syncTerminalCapabilities = useCallback((): Promise<boolean> => {
    if (!bridge) return Promise.resolve(embeddedSupportedRef.current);
    if (capsInFlightRef.current) return capsInFlightRef.current;
    const req = coreCall<TerminalAppsResult>(bridge, "locations.terminalApps", {})
      .then((res) => {
        if (res && (Array.isArray(res.apps) || typeof res.embeddedSupported === "boolean")) {
          const nextCaps: TerminalAppsResult = {
            apps: Array.isArray(res.apps) ? res.apps : [],
            defaultApp: res.defaultApp ?? null,
            embeddedSupported:
              typeof res.embeddedSupported === "boolean"
                ? res.embeddedSupported
                : supportsEmbeddedTerminal(bridge.platform),
            ...(typeof res.embeddedUnavailableReason === "string" && res.embeddedUnavailableReason.trim()
              ? { embeddedUnavailableReason: res.embeddedUnavailableReason.trim() }
              : {}),
          };
          terminalCapsRef.current = nextCaps;
          embeddedSupportedRef.current = nextCaps.embeddedSupported;
          setTerminalCaps(nextCaps);
          return nextCaps.embeddedSupported;
        }
        return embeddedSupportedRef.current;
      })
      .catch(() => embeddedSupportedRef.current)
      .finally(() => {
        if (capsInFlightRef.current === req) capsInFlightRef.current = null;
      });
    capsInFlightRef.current = req;
    return req;
  }, [bridge]);

  const handleNewTerminal = useCallback(async () => {
    if (!bridge) return;
    if (!embeddedSupportedRef.current) {
      await openSystemExternalRef.current();
      return;
    }
    try {
      const res = await coreCall<{ session: TerminalSessionInfo }>(bridge, "terminal.open", {
        kind: "shell",
        focus: true,
      });
      const created = res?.session;
      if (!created) return;
      setSessions((prev) =>
        prev.some((s) => s.terminalId === created.terminalId) ? prev : [...prev, created],
      );
      setActiveId(created.terminalId);
      if (!isOverlay) setLocalOpen(true);
      if (openRef.current && !attachedSeqRef.current.has(created.terminalId) && !attachingBuffersRef.current.has(created.terminalId)) {
        void attachSession(created.terminalId);
      }
    } catch (error) {
      if (extractVortexErrorCode(error) === "TERMINAL_PLATFORM_UNSUPPORTED") {
        embeddedSupportedRef.current = false;
        setTerminalCaps((prev) => {
          const degraded: TerminalAppsResult = {
            apps: prev?.apps ?? EMPTY_TERMINAL_APPS,
            defaultApp: prev?.defaultApp ?? null,
            embeddedSupported: false,
            ...(prev?.embeddedUnavailableReason ? { embeddedUnavailableReason: prev.embeddedUnavailableReason } : {}),
          };
          terminalCapsRef.current = degraded;
          return degraded;
        });
        void syncTerminalCapabilities();
      }
      reportError(error);
    }
  }, [bridge, isOverlay, attachSession, reportError, syncTerminalCapabilities]);

  const syncSessions = useCallback(
    async (autoCreateIfEmpty = false): Promise<number> => {
      if (!bridge) return 0;
      try {
        const res = await coreCall<{ sessions: TerminalSessionInfo[] }>(bridge, "terminal.list");
        const list = (res?.sessions ?? []).filter(isDockManagedTerminal);
        setSessions(list);
        setActiveId((prev) => {
          if (prev && list.some((s) => s.terminalId === prev)) return prev;
          return list[0]?.terminalId ?? null;
        });
        if (openRef.current) {
          if (list.length === 0 && autoCreateIfEmpty && embeddedSupportedRef.current && !autoOpeningRef.current) {
            autoOpeningRef.current = true;
            try {
              await handleNewTerminal();
            } finally {
              autoOpeningRef.current = false;
            }
            return 0;
          }
          for (const session of list) {
            if (!attachedSeqRef.current.has(session.terminalId) && !attachingBuffersRef.current.has(session.terminalId)) {
              void attachSession(session.terminalId);
            }
          }
        }
        return list.length;
      } catch {
        // Daemon may still be starting/reconnecting.
        return sessionsRef.current.length;
      }
    },
    [bridge, attachSession, handleNewTerminal],
  );

  useEffect(() => {
    let alive = true;
    void syncTerminalCapabilities().then(() => {
      if (alive && !openRef.current) void syncSessions(false);
    });
    return () => {
      alive = false;
    };
  }, [syncSessions, syncTerminalCapabilities]);

  // Hydrate persisted height ratio into the main process overlay on mount.
  useEffect(() => {
    if (!isOverlay || !bridge) return;
    void bridge.invoke("shell.overlay.syncLayout", { terminalRatio: bottomRatio }).catch(() => undefined);
    // Only hydrate initial persisted ratio once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOverlay, bridge]);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      if (isOverlay && !prefersInstantMotion()) setAnimateEnter(true);
      let cancelled = false;
      const runOpen = async () => {
        const needsProbe =
          !terminalCapsRef.current ||
          (!embeddedSupportedRef.current && !terminalCapsRef.current.apps.some((app) => app.launchable));
        const supported = needsProbe
          ? await syncTerminalCapabilities()
          : embeddedSupportedRef.current;
        if (cancelled || !openRef.current) return;
        const count = await syncSessions(supported);
        if (cancelled || !openRef.current || (!supported && count === 0)) return;
        requestAnimationFrame(() => {
          panelRef.current?.fitActive(true);
          panelRef.current?.focusActive();
        });
      };
      void runOpen();
      return () => {
        cancelled = true;
      };
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      setAnimateEnter(false);
      releaseFlowControl();
    }
  }, [open, isOverlay, syncSessions, syncTerminalCapabilities, releaseFlowControl]);

  const showFallback = useCallback((instant: boolean) => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    const alreadyVisible = openRef.current && !closingRef.current;
    setClosing(false);
    if (!alreadyVisible) setAnimateEnter(!instant && !prefersInstantMotion());
    setLocalOpen(true);
  }, []);

  const hideFallback = useCallback((instant: boolean) => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (!openRef.current) {
      setClosing(false);
      return;
    }
    if (instant || prefersInstantMotion()) {
      setClosing(false);
      setLocalOpen(false);
      return;
    }
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      setLocalOpen(false);
    }, CLOSE_ANIMATION_MS);
  }, []);

  const handleToggleFallback = useCallback(
    (source: "shortcut" | "button") => {
      const instant = source === "shortcut";
      if (openRef.current) {
        hideFallback(instant);
        return;
      }
      showFallback(instant);
    },
    [hideFallback, showFallback],
  );

  useLayoutEffect(() => {
    if (isOverlay || !shellRef.current) return;
    shellRef.current.style.setProperty("--sky-dock-size", `${(bottomRatio * 100).toFixed(2)}%`);
  }, [isOverlay, bottomRatio]);

  const releaseFlowControlRef = useRef(releaseFlowControl);
  releaseFlowControlRef.current = releaseFlowControl;

  useEffect(() => {
    return () => {
      if (ackTimerRef.current) clearTimeout(ackTimerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      if (dragRafRef.current) cancelAnimationFrame(dragRafRef.current);
      if (wasOpenRef.current) releaseFlowControlRef.current();
    };
  }, []);

  const summary = useMemo<TerminalDockSummary>(() => {
    let runningCount = 0;
    let tuiCount = 0;
    for (const s of sessions) {
      if (s.status === "running") {
        runningCount += 1;
        if (s.kind === "tui") tuiCount += 1;
      }
    }
    return { open, runningCount, tuiCount, embeddedSupported };
  }, [open, sessions, embeddedSupported]);

  useEffect(() => {
    onSummaryChange?.(summary);
  }, [summary, onSummaryChange]);

  useUiEvent<TerminalOpenedEvent>("terminal.opened", (payload) => {
    const session = payload?.session;
    if (!session?.terminalId || !isDockManagedTerminal(session)) return;
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.terminalId === session.terminalId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = session;
        return next;
      }
      return [...prev, session];
    });
    if (payload.focus !== false) {
      setActiveId(session.terminalId);
      if (!isOverlay) showFallback(false);
    } else {
      setActiveId((prev) => prev ?? session.terminalId);
    }
    if (openRef.current && !attachedSeqRef.current.has(session.terminalId) && !attachingBuffersRef.current.has(session.terminalId)) {
      void attachSession(session.terminalId);
    }
  });

  useUiEvent<TerminalDataEvent>("terminal.data", (ev) => {
    if (!openRef.current || !ev?.terminalId || (typeof ev.data !== "string" && !ev.resync)) return;
    if (!sessionsRef.current.some((s) => s.terminalId === ev.terminalId) && !attachingBuffersRef.current.has(ev.terminalId)) {
      return;
    }
    const buffer = attachingBuffersRef.current.get(ev.terminalId);
    if (buffer) {
      buffer.push(ev);
      return;
    }
    const decision = stepTerminalDataSeq(
      {
        attachedSeq: attachedSeqRef.current.get(ev.terminalId) ?? null,
        renderedSeq: renderedSeqRef.current.get(ev.terminalId) ?? null,
        attachId: attachIdsRef.current.get(ev.terminalId) ?? null,
      },
      ev,
    );
    if (decision.kind === "ignore") return;
    if (decision.kind === "resync") {
      resyncSession(ev.terminalId);
      return;
    }
    attachedSeqRef.current.set(ev.terminalId, decision.state.attachedSeq!);
    renderedSeqRef.current.set(ev.terminalId, decision.state.renderedSeq!);
    if (decision.data) writeAndAck(ev.terminalId, decision.data);
  });

  useUiEvent<TerminalExitEvent>("terminal.exit", (ev) => {
    if (!ev?.terminalId || !sessionsRef.current.some((s) => s.terminalId === ev.terminalId)) return;
    setSessions((prev) =>
      prev.map((s) =>
        s.terminalId === ev.terminalId
          ? {
              ...s,
              status: "exited",
              exitCode: ev.exitCode,
              signal: ev.signal,
              exitedAt: ev.exitedAt,
            }
          : s,
      ),
    );
  });

  useUiEvent<{ source?: "shortcut" | "button" }>("shell.terminal.toggle", (payload) => {
    if (!isOverlay) handleToggleFallback(payload?.source === "shortcut" ? "shortcut" : "button");
  });

  useUiEvent<{ terminalId?: string }>("shell.terminal.focus", (payload) => {
    const id = typeof payload?.terminalId === "string" ? payload.terminalId : null;
    if (id) {
      setActiveId(id);
      if (!sessionsRef.current.some((s) => s.terminalId === id)) {
        void syncSessions(false);
      }
    }
    if (!isOverlay) showFallback(false);
    requestAnimationFrame(() => panelRef.current?.focusActive());
  });

  const lastToggleSignalRef = useRef(toggleSignal);
  useEffect(() => {
    if (isOverlay || toggleSignal === lastToggleSignalRef.current) return;
    lastToggleSignalRef.current = toggleSignal;
    handleToggleFallback("button");
  }, [isOverlay, toggleSignal, handleToggleFallback]);

  useUiEvent("throne.reconnected", () => {
    if (ackTimerRef.current) {
      clearTimeout(ackTimerRef.current);
      ackTimerRef.current = null;
    }
    for (const id of new Set([...attachedSeqRef.current.keys(), ...attachingBuffersRef.current.keys()])) {
      attachEpochsRef.current.set(id, (attachEpochsRef.current.get(id) ?? 0) + 1);
    }
    ackBytesRef.current.clear();
    attachedSeqRef.current.clear();
    attachIdsRef.current.clear();
    renderedSeqRef.current.clear();
    attachingBuffersRef.current.clear();
    panelRef.current?.markReleased();
    void syncTerminalCapabilities().then(() => {
      void syncSessions(false);
    });
  });

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      if (shellRef.current?.querySelector('[role="alertdialog"], [role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (isOverlay) onRequestClose?.();
      else hideFallback(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, isOverlay, onRequestClose, hideFallback]);

  const handleCloseTerminal = useCallback(
    async (terminalId: string) => {
      if (closingIdsRef.current.has(terminalId)) return;
      closingIdsRef.current.add(terminalId);
      try {
        if (bridge) {
          try {
            await coreCall(bridge, "terminal.kill", { terminalId });
          } catch (error) {
            const code = (error as { code?: string } | null)?.code;
            if (code !== "NOT_FOUND") {
              reportError(error);
              return;
            }
          }
        }
        setDockError(null);
        attachEpochsRef.current.set(terminalId, (attachEpochsRef.current.get(terminalId) ?? 0) + 1);
        ackBytesRef.current.delete(terminalId);
        attachedSeqRef.current.delete(terminalId);
        attachIdsRef.current.delete(terminalId);
        renderedSeqRef.current.delete(terminalId);
        attachingBuffersRef.current.delete(terminalId);
        panelRef.current?.markReleased(terminalId);
        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.terminalId === terminalId);
          const next = prev.filter((s) => s.terminalId !== terminalId);
          setActiveId((curr) => {
            if (curr !== terminalId) return curr;
            if (next.length === 0) return null;
            const fallbackIdx = Math.min(Math.max(0, idx), next.length - 1);
            return next[fallbackIdx]?.terminalId ?? null;
          });
          return next;
        });
      } finally {
        closingIdsRef.current.delete(terminalId);
      }
    },
    [bridge, reportError],
  );

  const handleInput = useCallback(
    (terminalId: string, data: string) => {
      if (!bridge || !data) return;
      void coreCall(bridge, "terminal.write", { terminalId, data }).catch(() => {});
    },
    [bridge],
  );

  const handleResize = useCallback(
    (terminalId: string, cols: number, rows: number) => {
      if (!bridge) return Promise.reject(new Error("Bridge unavailable"));
      const attachId = attachIdsRef.current.get(terminalId);
      return coreCall(bridge, "terminal.resize", {
        terminalId,
        cols,
        rows,
        ...(attachId ? { attachId } : {}),
      });
    },
    [bridge],
  );

  const preferredExternalApp = useMemo(
    () =>
      externalApps.find((app) => app.launchable && app.id === defaultExternalApp) ??
      externalApps.find((app) => app.launchable) ??
      null,
    [defaultExternalApp, externalApps],
  );

  const externalLaunchDir = bridge?.homeDir?.trim() || "";
  const canOpenSystemExternal = Boolean(
    bridge && (!capabilitiesLoaded || preferredExternalApp !== null),
  );

  const handleOpenSystemExternal = useCallback(async () => {
    if (!bridge || openingExternal) return;
    setOpeningExternal(true);
    try {
      await coreCall(bridge, "terminal.openExternal", externalLaunchDir ? { cwd: externalLaunchDir } : {});
      toast.push({
        id: "sky-terminal-external",
        tone: "ok",
        text: preferredExternalApp
          ? tr("sky.terminal.openedExternalNamed", "已在外部终端（{app}）打开。", {
              app: preferredExternalApp.name,
            })
          : tr("sky.terminal.openedExternalGeneric", "已在系统外部终端打开。"),
      });
    } catch (error) {
      const msg = formatVortexError(error);
      toast.push({ id: "sky-terminal-external", tone: "error", text: msg });
      onError?.(msg);
    } finally {
      setOpeningExternal(false);
    }
  }, [bridge, externalLaunchDir, onError, openingExternal, preferredExternalApp, toast]);
  openSystemExternalRef.current = handleOpenSystemExternal;

  const handleOpenExternal = useCallback(
    (terminalId: string) => {
      if (!bridge) return;
      void coreCall(bridge, "terminal.openExternal", { terminalId }).catch((error) => {
        const msg = formatVortexError(error);
        toast.push({ id: "sky-terminal-external", tone: "error", text: msg });
        onError?.(msg);
      });
    },
    [bridge, onError, toast],
  );

  const handleOpenExternalUrl = useCallback(
    (url: string) => {
      if (!bridge?.openExternal) return;
      void bridge.openExternal(url).catch((error) => {
        const msg = formatVortexError(error);
        toast.push({ id: "sky-terminal-external", tone: "error", text: msg });
        onError?.(msg);
      });
    },
    [bridge, onError, toast],
  );

  const handleFontSizeChange = useCallback((next: number) => {
    const clamped = clampTerminalFontSize(next);
    setFontSize(clamped);
    writeStoredString(KEY_FONT_SIZE, String(clamped));
  }, []);

  const handleSurfaceChange = useCallback((next: TerminalSurfaceMode) => {
    setSurface(next);
    writeStoredString(KEY_SURFACE, next);
  }, []);

  const commitRatio = useCallback(
    (value: number) => {
      const clamped = clampBottomRatio(value);
      setBottomRatio(clamped);
      writeStoredString(KEY_BOTTOM_RATIO, clamped.toFixed(4));
      if (isOverlay && bridge) {
        void bridge.invoke("shell.overlay.syncLayout", { terminalRatio: clamped }).catch(() => undefined);
      }
    },
    [isOverlay, bridge],
  );

  const handleSplitterPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failure.
      }
      setIsDragging(true);
      pendingRatioRef.current = null;
      pendingDragYRef.current = null;

      if (isOverlay && bridge) {
        void bridge.invoke("shell.overlay.dragTerminal", { action: "start", screenY: event.screenY }).catch(() => undefined);

        const flushMove = () => {
          dragRafRef.current = 0;
          const y = pendingDragYRef.current;
          if (y === null) return;
          pendingDragYRef.current = null;
          void bridge.invoke<{ ratio?: number }>("shell.overlay.dragTerminal", { action: "move", screenY: y }).catch(() => undefined);
        };

        const onMove = (moveEvent: PointerEvent) => {
          pendingDragYRef.current = moveEvent.screenY;
          if (!dragRafRef.current) dragRafRef.current = requestAnimationFrame(flushMove);
        };

        const finish = (endEvent: PointerEvent) => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", finish);
          window.removeEventListener("pointercancel", finish);
          if (dragRafRef.current) {
            cancelAnimationFrame(dragRafRef.current);
            dragRafRef.current = 0;
          }
          pendingDragYRef.current = null;
          void bridge
            .invoke<{ ratio?: number }>("shell.overlay.dragTerminal", { action: "end", screenY: endEvent.screenY })
            .then((res) => {
              if (typeof res?.ratio === "number" && Number.isFinite(res.ratio)) {
                const clamped = clampBottomRatio(res.ratio);
                setBottomRatio(clamped);
                writeStoredString(KEY_BOTTOM_RATIO, clamped.toFixed(4));
              }
            })
            .catch(() => undefined)
            .finally(() => {
              setIsDragging(false);
              panelRef.current?.fitActive(true);
            });
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", finish);
        return;
      }

      const viewHeight = Math.max(1, window.innerHeight);
      const onMove = (moveEvent: PointerEvent) => {
        const raw = (viewHeight - moveEvent.clientY) / viewHeight;
        pendingRatioRef.current = clampBottomRatio(raw);
        if (!dragRafRef.current) {
          dragRafRef.current = requestAnimationFrame(() => {
            dragRafRef.current = 0;
            const next = pendingRatioRef.current;
            if (next !== null && shellRef.current) {
              shellRef.current.style.setProperty("--sky-dock-size", `${(next * 100).toFixed(2)}%`);
            }
          });
        }
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        if (dragRafRef.current) {
          cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = 0;
        }
        if (pendingRatioRef.current !== null) {
          commitRatio(pendingRatioRef.current);
          pendingRatioRef.current = null;
        }
        setIsDragging(false);
        panelRef.current?.fitActive(true);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [isOverlay, bridge, commitRatio],
  );

  const handleSplitterKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = 0.02;
      if (event.key === "ArrowUp") {
        event.preventDefault();
        commitRatio(bottomRatio + step);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        commitRatio(bottomRatio - step);
      } else if (event.key === "Home") {
        event.preventDefault();
        commitRatio(DEFAULT_BOTTOM_RATIO);
      }
    },
    [bottomRatio, commitRatio],
  );

  const handleHide = useCallback(() => {
    if (isOverlay) {
      onRequestClose?.();
      return;
    }
    hideFallback(false);
  }, [isOverlay, onRequestClose, hideFallback]);

  const dockState = closing ? "closing" : open ? (animateEnter ? "opening" : "open") : "closed";

  return (
    <div
      ref={shellRef}
      className={`sky-term-dock-shell${isOverlay ? " is-overlay" : " is-fallback"}`}
      data-position="bottom"
      data-state={dockState}
      data-dragging={isDragging ? "true" : "false"}
      hidden={!dockRendered}
    >
      <div
        className="sky-term-splitter"
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label={tr("sky.terminal.resizeAria", "拖拽调整终端面板大小")}
        aria-valuenow={Math.round(bottomRatio * 100)}
        aria-valuemin={20}
        aria-valuemax={68}
        onPointerDown={handleSplitterPointerDown}
        onKeyDown={handleSplitterKeyDown}
      />

      <div
        className="sky-term-dock-surface"
        onAnimationEnd={() => {
          if (animateEnter) setAnimateEnter(false);
        }}
      >
        {dockError && (
          <div className="sp-term-banner is-tui" role="alert">
            <span className="sp-term-banner-text sp-selectable" title={dockError}>
              {dockError}
            </span>
            <button type="button" className="sp-term-pill-btn" onClick={() => setDockError(null)}>
              {tr("sky.terminal.dismiss", "关闭")}
            </button>
          </div>
        )}
        {!embeddedSupported && sessions.length === 0 ? (
          <section
            className="sp-term-panel sky-term-unsupported"
            aria-label={tr("sky.terminal.externalHeaderTitle", "外部终端")}
          >
            <header className="sp-term-header">
              <div className="sky-term-unsupported-head">
                <span className="sky-term-unsupported-title">
                  {tr("sky.terminal.externalHeaderTitle", "外部终端")}
                </span>
                <span className="sky-term-unsupported-pill">
                  {tr("sky.terminal.windowsUnsupportedBadge", "内置终端不可用")}
                </span>
              </div>
              <div className="sp-term-actions">
                <button
                  type="button"
                  className="sp-term-icon-btn"
                  aria-label={tr("sky.terminal.hidePanel", "收起终端面板")}
                  title={tr("sky.terminal.hidePanel", "收起终端面板")}
                  onClick={handleHide}
                >
                  <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="m4 6 4 4 4-4" />
                  </svg>
                </button>
              </div>
            </header>
            <div className="sky-term-unsupported-stage">
              <div className="sky-term-unsupported-card">
                <p className="sp-term-empty-title">
                  {tr("sky.terminal.windowsUnsupportedTitle", "当前环境无法启用内置终端")}
                </p>
                <p className="sp-term-empty-hint">
                  {terminalCaps?.embeddedUnavailableReason ||
                    tr(
                      "sky.terminal.windowsUnsupportedBody",
                      "当前系统环境无法启用内置终端，你可以一键打开系统外部终端（Windows Terminal / PowerShell）继续操作。",
                    )}
                </p>
                <div className="sky-term-unsupported-actions">
                  <button
                    type="button"
                    className="sp-term-empty-cta"
                    data-action="dock-open-external"
                    disabled={!canOpenSystemExternal || openingExternal}
                    onClick={() => void handleOpenSystemExternal()}
                  >
                    {openingExternal
                      ? tr("sky.terminal.openingExternal", "正在打开…")
                      : preferredExternalApp
                        ? tr("sky.terminal.openExternalNamed", "在 {app} 中打开", {
                            app: preferredExternalApp.name,
                          })
                        : tr("sky.terminal.openExternalGeneric", "在外部终端打开")}
                  </button>
                </div>
                {capabilitiesLoaded && !preferredExternalApp && (
                  <p className="sky-term-unsupported-note" role="status">
                    {tr(
                      "sky.terminal.noExternalDetected",
                      "未检测到可用的 Windows Terminal 或 PowerShell，请先安装后重试。",
                    )}
                  </p>
                )}
              </div>
            </div>
          </section>
        ) : (
          <TerminalPanel
            ref={panelRef}
            sessions={sessions}
            activeId={activeId}
            visible={open && !closing}
            appTheme={resolvedTheme}
            surface={surface}
            fontSize={fontSize}
            zh={zh}
            isDragging={isDragging}
            onSelectTab={setActiveId}
            onNewTerminal={() => void handleNewTerminal()}
            onCloseTerminal={(id) => void handleCloseTerminal(id)}
            onInput={handleInput}
            onResize={handleResize}
            onFontSizeChange={handleFontSizeChange}
            onSurfaceChange={handleSurfaceChange}
            onOpenExternal={handleOpenExternal}
            onOpenExternalUrl={handleOpenExternalUrl}
            onHide={handleHide}
          />
        )}
      </div>
    </div>
  );
}

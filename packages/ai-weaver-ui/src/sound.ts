import { isBrowser } from "./html.js";

export type StudySoundCue = "knock" | "stamp" | "thud" | "chime";

export interface SoundPlayOptions {
  /** Override the global `sound` preference for dedicated notification cues (e.g. secretary completion chime). */
  enabled?: boolean;
}

export interface SoundController {
  enabled(): boolean;
  set(next: boolean): boolean;
  /** Async / event-driven playback: requires enabled=true (or opts.enabled=true) and a running AudioContext (M4-5). */
  play(cue: StudySoundCue, opts?: SoundPlayOptions): void;
  /** User-gesture preview for Settings: plays even when the sound toggle is currently off. */
  preview(cue: StudySoundCue): void;
  subscribe(listener: (enabled: boolean) => void): () => void;
  destroy(): void;
}

type AudioContextCtor = typeof AudioContext;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (!isBrowser()) return null;
  const win = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Pure Web Audio API synthesis for the 4 restrained "study" cues (<110ms each, gain <= 0.10).
 * Zero audio files, zero third-party libraries, and every node stops + disconnects automatically.
 */
function synthesizeCue(ctx: AudioContext, cue: StudySoundCue): void {
  const now = ctx.currentTime;

  const scheduleTone = (opts: {
    type: OscillatorType;
    fromHz: number;
    toHz: number;
    gain: number;
    durationSec: number;
    delaySec?: number;
    filterHz?: number;
  }) => {
    const start = now + (opts.delaySec ?? 0);
    const end = start + opts.durationSec;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = opts.type;
    osc.frequency.setValueAtTime(opts.fromHz, start);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.toHz), end);

    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(opts.gain, start + Math.min(0.008, opts.durationSec * 0.2));
    env.gain.exponentialRampToValueAtTime(0.0001, end);

    let filter: BiquadFilterNode | null = null;
    if (opts.filterHz) {
      filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(opts.filterHz, start);
      osc.connect(filter);
      filter.connect(env);
    } else {
      osc.connect(env);
    }
    env.connect(ctx.destination);
    osc.onended = () => {
      try {
        osc.disconnect();
        filter?.disconnect();
        env.disconnect();
      } catch {
        // Ignore already-disconnected nodes.
      }
    };
    osc.start(start);
    osc.stop(end + 0.005);
  };

  if (cue === "knock") {
    // ~75ms warm wood tap (secretary approval / mobile channel command)
    scheduleTone({ type: "triangle", fromHz: 340, toHz: 165, gain: 0.085, durationSec: 0.072, filterHz: 900 });
    return;
  }
  if (cue === "stamp") {
    // ~95ms crisp seal-stamp confirmation (approve / publish / merge success)
    scheduleTone({ type: "sine", fromHz: 230, toHz: 112, gain: 0.095, durationSec: 0.068, filterHz: 680 });
    scheduleTone({ type: "triangle", fromHz: 520, toHz: 390, gain: 0.045, durationSec: 0.055, delaySec: 0.032, filterHz: 1400 });
    return;
  }
  if (cue === "thud") {
    // ~105ms muted low warning thud (hard safety stop / all routes unavailable)
    scheduleTone({ type: "sine", fromHz: 155, toHz: 88, gain: 0.1, durationSec: 0.1, filterHz: 420 });
    return;
  }
  // "chime": ~105ms gentle fifth harmonic (all gateway probes healthy)
  scheduleTone({ type: "sine", fromHz: 587.33, toHz: 587.33, gain: 0.055, durationSec: 0.075 });
  scheduleTone({ type: "sine", fromHz: 880, toHz: 880, gain: 0.042, durationSec: 0.078, delaySec: 0.025 });
}

export function createSoundController(initial = false): SoundController {
  let isEnabled = Boolean(initial);
  let ctx: AudioContext | null = null;
  let destroyed = false;
  const pendingResumeTimers = new Set<ReturnType<typeof setTimeout>>();
  const listeners = new Set<(enabled: boolean) => void>();

  function syncDom(): void {
    if (isBrowser()) {
      document.documentElement.dataset.spSound = isEnabled ? "on" : "off";
    }
  }

  function ensureContext(): AudioContext | null {
    if (ctx && ctx.state !== "closed") return ctx;
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      return ctx;
    } catch {
      return null;
    }
  }

  function set(next: boolean): boolean {
    const clean = Boolean(next);
    if (clean === isEnabled) {
      syncDom();
      return isEnabled;
    }
    isEnabled = clean;
    syncDom();
    if (!isEnabled && ctx && ctx.state === "running") {
      void ctx.suspend().catch(() => undefined);
    } else if (isEnabled && ctx && ctx.state === "suspended") {
      void ctx.resume().catch(() => undefined);
    }
    for (const listener of listeners) {
      try {
        listener(isEnabled);
      } catch {
        // Sound subscribers must not disrupt sibling UI.
      }
    }
    return isEnabled;
  }

  function play(cue: StudySoundCue, opts?: SoundPlayOptions): void {
    const explicitEnable = opts?.enabled !== undefined;
    const allowed = explicitEnable ? Boolean(opts.enabled) : isEnabled;
    if (!allowed || destroyed) return;
    const audio = ensureContext();
    if (!audio) return;
    // M4-5: never queue oscillators into a suspended AudioContext (prevents delayed burst on first click).
    if (audio.state !== "running") {
      if (explicitEnable) {
        let expired = false;
        const timer = setTimeout(() => {
          expired = true;
          pendingResumeTimers.delete(timer);
        }, 250);
        if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
          timer.unref();
        }
        pendingResumeTimers.add(timer);
        void audio
          .resume()
          .then(() => {
            clearTimeout(timer);
            pendingResumeTimers.delete(timer);
            if (expired || destroyed || audio.state !== "running") return;
            try {
              synthesizeCue(audio, cue);
            } catch {
              // Audio playback must stay best-effort and silent on error.
            }
          })
          .catch(() => {
            clearTimeout(timer);
            pendingResumeTimers.delete(timer);
          });
      } else {
        void audio.resume().catch(() => undefined);
      }
      return;
    }
    try {
      synthesizeCue(audio, cue);
    } catch {
      // Audio playback must stay best-effort and silent on error.
    }
  }

  function preview(cue: StudySoundCue): void {
    const audio = ensureContext();
    if (!audio) return;
    const trigger = () => {
      if (audio.state !== "running") return;
      try {
        synthesizeCue(audio, cue);
      } catch {
        // Best-effort preview.
      }
    };
    if (audio.state === "running") {
      trigger();
      return;
    }
    void audio.resume().then(trigger).catch(() => undefined);
  }

  syncDom();

  return {
    enabled: () => isEnabled,
    set,
    play,
    preview,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      destroyed = true;
      for (const timer of pendingResumeTimers) clearTimeout(timer);
      pendingResumeTimers.clear();
      listeners.clear();
      if (ctx && ctx.state !== "closed") {
        void ctx.close().catch(() => undefined);
      }
      ctx = null;
    },
  };
}

export const sound: SoundController = createSoundController(false);

const cover = ["closed", "half-1", "half-2", "open"] as const;
const page = ["flip-1", "flip-2", "flip-3"] as const;
export const TRAY_BOOK_FRAMES = [...cover, ...page] as const;
type Frame = typeof TRAY_BOOK_FRAMES[number];
const closing = [...cover].reverse();
const flip: Frame[] = [...page, "open", ...page, "open"];

function timeout(ms: number, run: () => void) {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

/** The tray starts with the closed image. A single timeout drives both transitions and idle page turns. */
export function createTrayBook({ isFocused, prefersReducedMotion, setImage, schedule = timeout, random = Math.random }: {
  isFocused: () => boolean;
  prefersReducedMotion: () => boolean;
  setImage: (frame: Frame) => void;
  schedule?: typeof timeout;
  random?: () => number;
}) {
  const pauses = new Set<"suspend" | "lock-screen">();
  let frame: Frame = "closed";
  let focused = false, reduced = false, disposed = false;
  let cancel: (() => void) | undefined;

  function show(next: Frame) {
    if (frame === next) return;
    frame = next;
    setImage(frame);
  }

  function after(ms: number, run: () => void) {
    const stop = schedule(ms, () => {
      sync(); // Recheck focus and accessibility even if the OS sent no change event.
      if (cancel !== stop) return;
      cancel = undefined;
      run();
    });
    cancel = stop;
  }

  function play(frames: readonly Frame[], step: number) {
    if (frames.length) {
      after(step, () => {
        show(frames[0]);
        play(frames.slice(1), step);
      });
    } else if (focused) {
      after(45_000 + random() * 45_000, () => {
        show(flip[0]);
        play(flip.slice(1), 60);
      });
    }
  }

  function sync() {
    if (disposed) return;
    const active = !pauses.size && isFocused();
    const still = !!pauses.size || prefersReducedMotion();
    if (focused === active && reduced === still) return;
    focused = active;
    reduced = still;
    cancel?.();
    cancel = undefined;
    if (still) return show(active ? "open" : "closed");

    // Reverse from the visible cover, or settle an interrupted page before closing.
    const path: readonly Frame[] = active ? cover : closing;
    if (!path.includes(frame)) show("open");
    play(path.slice(path.indexOf(frame) + 1), 110);
  }

  sync();
  return {
    sync,
    setPaused(reason: "suspend" | "lock-screen", paused: boolean) {
      if (paused) pauses.add(reason);
      else pauses.delete(reason);
      sync();
    },
    dispose() {
      disposed = true;
      cancel?.();
      cancel = undefined;
    },
  };
}

const OCCLUDED_RAF_FALLBACK_MS = 64;

export interface LoaderFlushRuntime {
  readonly visibilityState: DocumentVisibilityState;
  readonly requestAnimationFrame: (callback: FrameRequestCallback) => number;
  readonly cancelAnimationFrame: (handle: number) => void;
  readonly setTimeout: (callback: () => void, ms: number) => number;
  readonly clearTimeout: (handle: number) => void;
}

const browserRuntime: LoaderFlushRuntime = {
  get visibilityState() {
    return document.visibilityState;
  },
  requestAnimationFrame: callback => window.requestAnimationFrame(callback),
  cancelAnimationFrame: handle => window.cancelAnimationFrame(handle),
  setTimeout: (callback, ms) => window.setTimeout(callback, ms),
  clearTimeout: handle => window.clearTimeout(handle),
};

let cancelPending: (() => void) | null = null;

export function cancelScheduledLoaderFlush(): void {
  const cancel = cancelPending;
  cancelPending = null;
  cancel?.();
}

/**
 * Waits one animation frame before flushing the loader so newly injected lyrics paint before
 * sliding in, while avoiding stalls when the window is hidden or occluded (where Chromium suspends
 * rAF even if `visibilityState` still reports `"visible"`).
 */
export function scheduleLoaderFlush(
  flush: () => void,
  signal?: AbortSignal,
  runtime: LoaderFlushRuntime = browserRuntime,
  fallbackMs = OCCLUDED_RAF_FALLBACK_MS
): void {
  cancelScheduledLoaderFlush();
  if (signal?.aborted) return;

  if (runtime.visibilityState !== "visible") {
    flush();
    return;
  }

  let settled = false;
  let rafId: number | null = null;
  let timerId: number | null = null;

  const cleanup = () => {
    if (rafId !== null) {
      runtime.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      runtime.clearTimeout(timerId);
      timerId = null;
    }
    signal?.removeEventListener("abort", cancel);
    if (cancelPending === cancel) cancelPending = null;
  };

  const cancel = () => {
    if (settled) return;
    settled = true;
    cleanup();
  };

  const run = () => {
    if (settled) return;
    settled = true;
    cleanup();
    if (!signal?.aborted) flush();
  };

  cancelPending = cancel;
  signal?.addEventListener("abort", cancel, { once: true });
  rafId = runtime.requestAnimationFrame(run);
  if (!settled) {
    timerId = runtime.setTimeout(run, fallbackMs);
  }
}

import { type PlaybackTheme, sourceSettings } from "@core/lyricsTheme/program";
import type { LineData, LyricPart, LyricsRenderer, LyricsRendererOptions } from "@braccato/core";
import {
  createLyricsRenderer as createLegacyLyricsRenderer,
  injectRomanization as injectLegacyRomanization,
  injectTranslation as injectLegacyTranslation,
  resetPlaybackClock as resetLegacyPlaybackClock,
  resumeAllAutoscroll as resumeLegacyAutoscroll,
} from "@braccato/core-legacy";
import { BIDI_SENSITIVE_CLASS, WORD_CLASS, WORD_GROUP_CLASS } from "@braccato/core/constants";
import { testJoiningScript } from "@braccato/core/text";
import {
  parseThemeConfig as parseGpuThemeConfig,
  registerThemeSetting as registerGpuThemeSetting,
  setThemeSettings as setGpuThemeSettings,
} from "@braccato/core/themeSettings";
import {
  lyricBuildSettingsKey as getLegacyBuildSettingsKey,
  parseThemeConfig as parseLegacyThemeConfig,
  registerThemeSetting as registerLegacyThemeSetting,
  setThemeSettings as setLegacyThemeSettings,
} from "@braccato/core-legacy/themeSettings";
import { fullscreen, resolveSettings, sourceSync, type ThemeState } from "@core/lyricsTheme/state";

export type { LineData, LyricsRenderer };

type View = Omit<LyricsRenderer, "noteVisibilityChange" | "resumeAutoscroll"> & {
  noteVisibilityChange?: () => void;
  resumeAutoscroll?: () => void;
  relayoutChangedLines?: (changedIndices: readonly number[]) => void;
  refreshInstrumentalStyle?: () => void;
};

export interface LyricsViewOptions extends LyricsRendererOptions {
  panelFade?: boolean;
  pip?: boolean;
  stageScale?: () => number;
  creditsLabel?: string;
  onUnavailable?: () => void;
}

export type LyricsView = Omit<View, "setTheme"> & {
  applyProgram(theme: PlaybackTheme): boolean;
  setTheme(css: string): boolean;
};

// No-op stubs preserved for callers shared across pageWorld / PiP / styleInjector.
export function provideRendererWasm(_dataUrl: string, _stylesheetUrl = ""): void {}

export function observeRendererCompatibility(listener: (active: boolean) => void) {
  listener(false);
  return () => {};
}

export function refreshThemeFullscreen(): void {}

export function rendererCanvas(_container: HTMLElement): HTMLCanvasElement | null {
  return null;
}

export function copyRendererCanvases(_source: HTMLElement, _clone: HTMLElement): void {}

// -- Legacy 1.20.0 word-wobble easing & per-syllable target patch --------------------------

type AnimateMethod = Element["animate"];
type AnimateKeyframes = Parameters<AnimateMethod>[0];
type AnimateOptions = Parameters<AnimateMethod>[1];
type WindowWithElement = { Element?: { prototype?: object } };
type WobblePartData = {
  lyricElement?: HTMLElement;
  highlightElement?: HTMLElement;
  wobbleElements: HTMLElement[];
  imageLayers?: { highlight?: HTMLElement };
};
export type WobbleLineData = { parts: WobblePartData[] };

const patchedPrototypes = new WeakSet<object>();
const normalizedLineState = new WeakMap<WobbleLineData, { length: number; lastPart: WobblePartData | undefined }>();

function isWobbleTransformFrame(frame: unknown): frame is Keyframe & { transform: string } {
  return typeof frame === "object" && frame !== null && typeof (frame as Keyframe).transform === "string";
}

function isWobbleTargetElement(target: unknown): boolean {
  const el = target as { classList?: { contains?: (token: string) => boolean } } | null;
  const classList = el?.classList;
  if (!classList || typeof classList.contains !== "function") {
    return false;
  }
  return classList.contains(WORD_GROUP_CLASS) || classList.contains(WORD_CLASS);
}

/**
 * Normalizes `@braccato/core-legacy`'s word-wobble WAAPI arguments to match legacy CSS
 * `@keyframes blyrics-wobble` easing inheritance.
 */
export function normalizeWordWobbleAnimateArgs(
  target: unknown,
  keyframes: AnimateKeyframes,
  options?: AnimateOptions
): { keyframes: AnimateKeyframes; options: AnimateOptions | undefined } {
  if (!isWobbleTargetElement(target)) {
    return { keyframes, options };
  }
  if (!Array.isArray(keyframes) || keyframes.length !== 4) {
    return { keyframes, options };
  }
  if (
    typeof options !== "object" ||
    options === null ||
    options.fill !== "forwards" ||
    typeof options.easing !== "string" ||
    options.easing.length === 0 ||
    options.easing === "linear"
  ) {
    return { keyframes, options };
  }

  const [f0, f1, f2, f3] = keyframes;
  if (
    !isWobbleTransformFrame(f0) ||
    !isWobbleTransformFrame(f1) ||
    !isWobbleTransformFrame(f2) ||
    !isWobbleTransformFrame(f3) ||
    f0.offset !== undefined ||
    f0.easing !== undefined ||
    typeof f1.offset !== "number" ||
    typeof f2.offset !== "number" ||
    f2.easing !== undefined ||
    f3.offset !== undefined
  ) {
    return { keyframes, options };
  }

  const segmentEasing = options.easing;
  return {
    keyframes: [{ ...f0, easing: segmentEasing }, f1, { ...f2, easing: segmentEasing }, f3],
    options: { ...options, easing: "linear" },
  };
}

export function installWordWobblePatch(win: Window | WindowWithElement | null | undefined): void {
  const proto = (win as WindowWithElement | null | undefined)?.Element?.prototype as
    | { animate?: AnimateMethod }
    | undefined;
  if (!proto || patchedPrototypes.has(proto) || typeof proto.animate !== "function") {
    return;
  }
  const desc = Object.getOwnPropertyDescriptor(proto, "animate");
  if (desc && desc.writable === false && !desc.set) {
    return;
  }

  const originalAnimate = proto.animate;
  patchedPrototypes.add(proto);
  proto.animate = function patchedAnimate(
    this: Element,
    keyframes: AnimateKeyframes,
    options?: AnimateOptions
  ): Animation {
    const normalized = normalizeWordWobbleAnimateArgs(this, keyframes, options);
    return originalAnimate.call(this, normalized.keyframes, normalized.options);
  };
}

function shouldKeepGroupWobble(group: HTMLElement | null): boolean {
  if (!group || !group.classList?.contains?.(WORD_GROUP_CLASS)) {
    return true;
  }
  if (typeof group.closest === "function" && group.closest(`.${BIDI_SENSITIVE_CLASS}`) !== null) {
    return true;
  }
  return testJoiningScript(group.dataset?.content ?? group.textContent ?? "");
}

/**
 * Retargets word-wobble animations in legacy `1.20.0` mode from `.blyrics-word-group` to each
 * timed `.blyrics--word` part so multi-syllable words wobble syllable-by-syllable.
 */
export function retargetPerWordWobble(lines: readonly WobbleLineData[]): void {
  for (const line of lines) {
    const parts = line.parts;
    const length = parts.length;
    const lastPart = length > 0 ? parts[length - 1] : undefined;
    const prev = normalizedLineState.get(line);
    if (prev && prev.length === length && prev.lastPart === lastPart) {
      continue;
    }
    normalizedLineState.set(line, { length, lastPart });

    for (const part of parts) {
      if (!part.lyricElement || !part.highlightElement) {
        continue;
      }
      if (part.wobbleElements[0] === part.lyricElement && part.wobbleElements[1] === part.highlightElement) {
        continue;
      }
      if (shouldKeepGroupWobble(part.lyricElement.parentElement)) {
        continue;
      }
      const targets: HTMLElement[] = [part.lyricElement, part.highlightElement];
      if (part.imageLayers?.highlight) {
        targets.push(part.imageLayers.highlight);
      }
      part.wobbleElements = targets;
    }
  }
}

// -- Theme settings & song-wide operations --------------------------

let lastAppliedTheme: PlaybackTheme | null = null;

function withLegacyLetterWaveDefault(css: string): string {
  return css.includes("blyrics-letter-wave") ? css : `/* blyrics-letter-wave = false; */\n${css}`;
}

export function registerThemeSetting(
  key: string,
  defaultValue: number | boolean | string,
  requiresLyricReload = false
) {
  registerLegacyThemeSetting(key, defaultValue, requiresLyricReload);
  return registerGpuThemeSetting(key, defaultValue, requiresLyricReload);
}

export function lyricBuildSettingsKey(_doc?: Document): string {
  return getLegacyBuildSettingsKey();
}

export function resetPlaybackClock(): void {
  resetLegacyPlaybackClock();
}

export function resumeAllAutoscroll(): void {
  resumeLegacyAutoscroll();
}

// -- Decorations --------------------------

export function injectTranslation(doc: Document, lyricElement: HTMLElement, text: string, language?: string | null) {
  injectLegacyTranslation(doc, lyricElement, text, language);
}

export function injectRomanization(
  doc: Document,
  lyricElement: HTMLElement,
  lineData: LineData,
  text: string,
  timedRomanization: LyricPart[] | null = null
) {
  injectLegacyRomanization(
    doc,
    lyricElement,
    lineData as unknown as Parameters<typeof injectLegacyRomanization>[2],
    text,
    timedRomanization
  );
}

// -- Legacy `braccato-core-glassy` view --------------------------

function buildLegacyAdapter(options: LyricsViewOptions): View {
  const legacy = createLegacyLyricsRenderer(
    options as unknown as Parameters<typeof createLegacyLyricsRenderer>[0]
  );
  return Object.assign(legacy, { renderer: null, covers: () => true }) as unknown as View;
}

export function createLyricsView(options: LyricsViewOptions): LyricsView {
  installWordWobblePatch(options.window);

  let destroyed = false;
  let active: View | null = buildLegacyAdapter(options);
  let mount = options.mount;
  let theme: PlaybackTheme | undefined = lastAppliedTheme ?? undefined;
  let applied = "";
  let scoped = false;
  let scopesPlayback = false;
  let scopesSync = false;
  let scopesFullscreen = false;
  const state: ThemeState = { sync: "none", playing: false, fullscreen: false };

  const effectiveOptions = (): LyricsViewOptions =>
    mount && mount !== options.mount ? { ...options, mount } : options;

  function clearAttributes() {
    if (!mount) return;
    delete mount.dataset.lyricsSourceSync;
    delete mount.dataset.lyricsPlaying;
    delete mount.dataset.lyricsFullscreen;
    delete mount.dataset.lyricsHdr;
    delete mount.dataset.lyricsStage;
    delete mount.dataset.lyricsViewport;
    delete mount.dataset.panelFade;
  }

  function updateAttributes() {
    if (!mount || !active?.container) return;
    mount.toggleAttribute("data-lyrics-playing", scopesPlayback && state.playing);
    mount.toggleAttribute("data-lyrics-fullscreen", scopesFullscreen && state.fullscreen);
    mount.toggleAttribute("data-lyrics-stage", options.layout === "stage");
    if (!scopesSync) delete mount.dataset.lyricsSourceSync;
    else if (mount.dataset.lyricsSourceSync !== state.sync) mount.dataset.lyricsSourceSync = state.sync;
  }

  function applyThemeToActive(force = false): boolean {
    if (!theme) return false;
    const legacyCss = withLegacyLetterWaveDefault(theme.css);
    const key = `legacy:${legacyCss}`;
    if (!force && applied === key) return false;
    const rendererChanged = active?.setTheme(legacyCss) ?? false;
    setLegacyThemeSettings(parseLegacyThemeConfig(legacyCss));
    setGpuThemeSettings(theme.rules.length ? resolveSettings(theme.rules, state) : parseGpuThemeConfig(theme.css));
    applied = key;
    return rendererChanged;
  }

  function ensureActive(applySavedTheme: boolean): View {
    if (active === null) {
      active = buildLegacyAdapter(effectiveOptions());
      if (applySavedTheme && theme) {
        applyThemeToActive(true);
      }
    }
    return active;
  }

  function applyProgram(next: PlaybackTheme): boolean {
    if (destroyed) return false;
    theme = next;
    lastAppliedTheme = next;
    applied = "";
    const terms = new Set(next.rules.flatMap(rule => rule.conditions));
    scopesPlayback = terms.has("playing") || terms.has("paused");
    scopesSync = terms.has("richsync") || terms.has("synced") || terms.has("none");
    scopesFullscreen = terms.has("fullscreen") || terms.has("windowed");
    scoped = terms.size > 0;
    state.fullscreen = fullscreen(options.document);
    updateAttributes();
    return applyThemeToActive(true);
  }

  function decorateLegacyLines(): void {
    if (active) {
      retargetPerWordWobble(active.lines as unknown as readonly WobbleLineData[]);
    }
  }

  return {
    setLyrics(lyrics, lyricsOptions) {
      if (destroyed) {
        active?.setLyrics(lyrics, lyricsOptions);
        return;
      }
      state.sync = sourceSync(lyrics);
      if (scoped) state.fullscreen = fullscreen(options.document);
      const next = lyricsOptions?.mount ?? mount;
      if (mount !== next) {
        clearAttributes();
      }
      mount = next;
      const view = ensureActive(true);
      const nextLyricsOptions = mount && !lyricsOptions?.mount ? { ...lyricsOptions, mount } : lyricsOptions;
      view.setLyrics(lyrics, nextLyricsOptions);
      decorateLegacyLines();
      updateAttributes();
    },
    applyProgram,
    setTheme(css: string) {
      return applyProgram({ css, rules: sourceSettings(css), stylized: theme?.stylized });
    },
    setLanguage: language => active?.setLanguage(language),
    tick(currentTimeS, tickOptions) {
      state.playing = tickOptions.isPlaying;
      decorateLegacyLines();
      return active?.tick(currentTimeS, tickOptions) ?? "lyrics-missing";
    },
    relayout: measureLines => {
      active?.relayout(measureLines);
    },
    relayoutChangedLines(changedIndices) {
      if (!active) return;
      if (typeof active.relayoutChangedLines === "function") {
        active.relayoutChangedLines(changedIndices);
      } else {
        active.relayout(true);
      }
    },
    refreshInstrumentalStyle() {
      active?.refreshInstrumentalStyle?.();
    },
    clear() {
      state.sync = "none";
      clearAttributes();
      active?.clear();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearAttributes();
      active?.destroy();
      active = null;
    },
    noteUserScroll: () => active?.noteUserScroll(),
    noteVisibilityChange: () => active?.noteVisibilityChange?.(),
    resumeAutoscroll: () => active?.resumeAutoscroll?.(),
    covers: area => active?.covers?.(area) ?? true,
    clearOnScreenLyrics: () => active?.clearOnScreenLyrics() ?? false,
    scheduleLyricPositionUpdate: (isTicking, retick) => active?.scheduleLyricPositionUpdate(isTicking, retick),
    retickFromPlaybackClock(buildOptions) {
      decorateLegacyLines();
      return (
        active?.retickFromPlaybackClock((time, playing) => {
          state.playing = playing;
          return buildOptions(time, playing);
        }) ?? "lyrics-missing"
      );
    },
    get container() {
      return active?.container ?? null;
    },
    get lines() {
      return active?.lines ?? [];
    },
    get syncType() {
      return active?.syncType ?? "none";
    },
    get renderer() {
      return null;
    },
  };
}

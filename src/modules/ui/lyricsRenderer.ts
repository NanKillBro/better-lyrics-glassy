import { type PlaybackTheme, type Rule, sourceSettings } from "@core/lyricsTheme/program";
import {
  canvasFor,
  createLyricsRenderer as createGpuLyricsRenderer,
  injectRomanization as injectGpuRomanization,
  injectTranslation as injectGpuTranslation,
  isLoaded,
  type LineData,
  type LyricPart,
  type LyricsRenderer,
  type LyricsRendererOptions,
  loadSync,
  ownsLine,
  resetPlaybackClock as resetGpuPlaybackClock,
  resumeAllAutoscroll as resumeGpuAutoscroll,
  snapshotCanvas,
} from "@braccato/core";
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
  lyricBuildSettingsKey as getGpuBuildSettingsKey,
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
import {
  fullscreen,
  matchedViewport,
  resolveSettings,
  sourceSync,
  type ThemeState,
  viewportQueries,
} from "@core/lyricsTheme/state";
import {
  ERROR_CLASS,
  LYRICS_CLASS,
  RENDERER_UNAVAILABLE_CLASS,
  RENDERER_UNAVAILABLE_HINT_CLASS,
  RENDERER_UNAVAILABLE_LOG,
  RENDERER_WASM_LOAD_FAILED_LOG,
} from "@constants";
import { getBrowserVendor } from "@core/browser";
import { t } from "@core/i18n";
import { logCore } from "@core/logger";
import { decodeBase64 } from "@modules/ui/lyricFont";
import { canFadePanel, markPanelFade, withPanelFade } from "@modules/ui/panelFade";
import { requestPageFont } from "@modules/ui/pictureInPicture/bridge";
import { readRendererMode } from "@modules/ui/rendererMode";
import { rendererFonts } from "@modules/ui/rendererWasm";

export type { LineData, LyricsRenderer };

type View = Omit<LyricsRenderer, "noteVisibilityChange" | "resumeAutoscroll"> & {
  noteVisibilityChange?: () => void;
  resumeAutoscroll?: () => void;
  relayoutChangedLines?: (changedIndices: readonly number[]) => void;
  refreshInstrumentalStyle?: () => void;
};

export interface LyricsViewOptions extends LyricsRendererOptions {
  /** Fades the lyrics out towards the edges of YouTube Music's side panel. */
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

// -- Loading the GPU (WebGPU / WebGL2) renderer --------------------------

let wasmDataUrl: string | null = null;
let loadFailed = false;
let fontBase: string | undefined;

/**
 * Stores the renderer WASM data URL without compiling it eagerly; compilation runs lazily
 * on the first GPU view mount so legacy mode pays zero decode/compile cost.
 */
export function provideRendererWasm(dataUrl: string, stylesheetUrl = ""): void {
  if (!fontBase && /^(chrome|moz)-extension:\/\//.test(stylesheetUrl)) {
    fontBase = new URL("/fonts/", stylesheetUrl).href;
  }
  wasmDataUrl ??= dataUrl;
}

function ensureLoaded(): boolean {
  if (isLoaded()) return true;
  if (wasmDataUrl === null || loadFailed) return false;
  try {
    const initialize: (bytes: Uint8Array, fonts?: ReturnType<typeof rendererFonts>, webglModule?: string) => void =
      loadSync;
    initialize(
      decodeBase64(wasmDataUrl.slice(wasmDataUrl.indexOf(",") + 1)),
      fontBase ? rendererFonts(fontBase, async id => decodeBase64(await requestPageFont(id))) : undefined,
      fontBase && new URL("/wasm/braccato_gl.js", fontBase).href
    );
    return true;
  } catch (error) {
    loadFailed = true;
    logCore(RENDERER_WASM_LOAD_FAILED_LOG, error);
    return false;
  }
}

// -- Browsers it cannot draw in --------------------------

function hardwareAccelerationHint(): string {
  switch (getBrowserVendor()) {
    case "firefox":
      return t("lyrics_accelerationOffHintFirefox");
    case "edge":
      return t("lyrics_accelerationOffHintEdge");
    default:
      return t("lyrics_accelerationOffHintChromium");
  }
}

function createUnavailableView(doc: Document, mount?: HTMLElement): View {
  let container: HTMLElement | null = null;
  function clear() {
    container?.remove();
    container = null;
  }
  return {
    setLyrics(_lyrics, lyricsOptions) {
      mount = lyricsOptions?.mount ?? mount;
      if (!mount) return;
      container?.remove();
      container = doc.createElement("div");
      container.className = LYRICS_CLASS;
      const message = doc.createElement("div");
      message.className = `${ERROR_CLASS} ${RENDERER_UNAVAILABLE_CLASS}`;
      message.textContent = t("lyrics_accelerationOff");
      const hints = [hardwareAccelerationHint(), t("lyrics_accelerationOffAlreadyOn")].map(text => {
        const hint = doc.createElement("p");
        hint.className = RENDERER_UNAVAILABLE_HINT_CLASS;
        hint.textContent = text;
        return hint;
      });
      container.replaceChildren(message, ...hints);
      mount.replaceChildren(container);
    },
    setLanguage() {},
    setTheme: () => false,
    tick: () => "ok",
    relayout() {},
    clear,
    destroy: clear,
    noteUserScroll() {},
    covers: () => true,
    clearOnScreenLyrics: () => false,
    scheduleLyricPositionUpdate() {},
    retickFromPlaybackClock: () => "ok",
    get container() {
      return container;
    },
    lines: [],
    syncType: "none",
    renderer: null,
  };
}

/** The renderer sets this on the container. */
const WAITING_FOR_FONTS = "data-waiting-for-fonts";

const webglViews = new Set<View>();
const compatibilityListeners = new Set<(active: boolean) => void>();

export function observeRendererCompatibility(listener: (active: boolean) => void) {
  compatibilityListeners.add(listener);
  listener(webglViews.size > 0);
  return () => compatibilityListeners.delete(listener);
}

function updateCompatibility(view: View, enabled: boolean) {
  const previous = webglViews.size > 0;
  if (enabled) webglViews.add(view);
  else webglViews.delete(view);
  const current = webglViews.size > 0;
  if (previous !== current) {
    for (const listener of compatibilityListeners) listener(current);
  }
}

const fullscreenViews = new Set<() => void>();

export function refreshThemeFullscreen() {
  for (const update of fullscreenViews) update();
}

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

// -- Dual theme settings & song-wide operations --------------------------

let lastAppliedTheme: PlaybackTheme | null = null;

function withLegacyLetterWaveDefault(css: string): string {
  return css.includes("blyrics-letter-wave") ? css : `/* blyrics-letter-wave = false; */\n${css}`;
}

/**
 * Registers a custom `blyrics-*` theme setting on both GPU (`@braccato/core`) and legacy
 * (`braccato-core-glassy`) registries so mode switches observe the same build configuration.
 */
export function registerThemeSetting(
  key: string,
  defaultValue: number | boolean | string,
  requiresLyricReload = false
) {
  registerLegacyThemeSetting(key, defaultValue, requiresLyricReload);
  return registerGpuThemeSetting(key, defaultValue, requiresLyricReload);
}

export function lyricBuildSettingsKey(doc?: Document): string {
  return readRendererMode(doc) ? getGpuBuildSettingsKey() : getLegacyBuildSettingsKey();
}

export function resetPlaybackClock(): void {
  resetLegacyPlaybackClock();
  if (isLoaded()) resetGpuPlaybackClock();
}

export function resumeAllAutoscroll(): void {
  resumeLegacyAutoscroll();
  if (isLoaded()) resumeGpuAutoscroll();
}

// -- Mode-aware decorations --------------------------

export function injectTranslation(doc: Document, lyricElement: HTMLElement, text: string, language?: string | null) {
  const modeDoc = doc ?? lyricElement.ownerDocument;
  if (readRendererMode(modeDoc)) {
    if (isLoaded() && ownsLine(lyricElement)) injectGpuTranslation(doc, lyricElement, text, language);
    return;
  }
  injectLegacyTranslation(doc, lyricElement, text, language);
}

export function injectRomanization(
  doc: Document,
  lyricElement: HTMLElement,
  lineData: LineData,
  text: string,
  timedRomanization: LyricPart[] | null = null
) {
  const modeDoc = doc ?? lyricElement.ownerDocument;
  if (readRendererMode(modeDoc)) {
    if (isLoaded() && ownsLine(lyricElement)) {
      injectGpuRomanization(doc, lyricElement, lineData, text, timedRomanization);
    }
    return;
  }
  injectLegacyRomanization(
    doc,
    lyricElement,
    lineData as unknown as Parameters<typeof injectLegacyRomanization>[2],
    text,
    timedRomanization
  );
}

// -- What a view shows --------------------------

/** The canvas a view draws `container`'s lines on, or null where it draws none. */
export function rendererCanvas(container: HTMLElement): HTMLCanvasElement | null {
  return isLoaded() ? canvasFor(container) : null;
}

/**
 * Copies what the views inside `source` show onto the matching canvases of `clone`, a deep clone of
 * it: a WebGPU canvas clones blank.
 */
export function copyRendererCanvases(source: HTMLElement, clone: HTMLElement): void {
  if (!isLoaded()) return;
  const originals = source.querySelectorAll("canvas");
  const copies = clone.querySelectorAll("canvas");
  originals.forEach((canvas, index) => {
    const snapshot = snapshotCanvas(canvas);
    if (snapshot) copies[index]?.replaceWith(snapshot);
  });
}

// -- The delegating 2-mode view --------------------------

function buildLegacyAdapter(options: LyricsViewOptions): View {
  const legacy = createLegacyLyricsRenderer(
    options as unknown as Parameters<typeof createLegacyLyricsRenderer>[0]
  );
  return Object.assign(legacy, { renderer: null, covers: () => true }) as unknown as View;
}

/**
 * Creates a delegating lyrics view selecting legacy `braccato-core-glassy` (default) or
 * `@braccato/core` 2.0 WebGPU/WebGL2 (opt-in via `blyrics-webgl-lyrics`) from `options.document`.
 */
export function createLyricsView(options: LyricsViewOptions): LyricsView {
  installWordWobblePatch(options.window);

  let destroyed = false;
  let activeGpu = readRendererMode(options.document);
  let active: View | null = activeGpu ? null : buildLegacyAdapter(options);
  let mount = options.mount;
  let theme: PlaybackTheme | undefined = lastAppliedTheme ?? undefined;
  /** The theme's rules with the panel's fade, where that is for the renderer to draw. */
  let fadingRules: Rule[] | null = null;
  let applied = "";
  let scoped = false;
  let scopesPlayback = false;
  let scopesSync = false;
  let scopesFullscreen = false;
  let queries = new Map<string, MediaQueryList>();
  const state: ThemeState = { sync: "none", playing: false, fullscreen: false };

  const effectiveOptions = (): LyricsViewOptions =>
    mount && mount !== options.mount ? { ...options, mount } : options;

  /** Lyrics whose fonts are missing are plain text, which the renderer doesn't draw. */
  let fontWait: MutationObserver | undefined;

  function markFade() {
    if (!options.panelFade || !mount) return;
    const isDrawn =
      activeGpu && !!active?.renderer && !!active.container && !active.container.hasAttribute(WAITING_FOR_FONTS);
    markPanelFade(mount, isDrawn && !!fadingRules && canFadePanel(mount));
  }

  function followFonts() {
    fontWait?.disconnect();
    if (!options.panelFade || !activeGpu || !active?.container) return;
    fontWait ??= new MutationObserver(markFade);
    fontWait.observe(active.container, { attributeFilter: [WAITING_FOR_FONTS] });
  }

  function onDynamicRange(event: Event) {
    state.hdr = (event as CustomEvent<{ hdr: boolean }>).detail.hdr;
    updateAttributes();
    markFade();
    if (theme) setGpuThemeSettings(resolveSettings(theme.rules, state));
  }

  function onBackend() {
    if (!active) return;
    const renderer = active.renderer;
    updateCompatibility(active, !!renderer && "backend" in renderer && renderer.backend === "webgl2");
  }

  function detachRenderer() {
    fontWait?.disconnect();
    mount?.removeEventListener("braccato:error", onRendererError);
    mount?.removeEventListener("braccato:backend", onBackend);
    mount?.removeEventListener("braccato:dynamic-range", onDynamicRange);
  }

  function onRendererError(event: Event) {
    const detail = (event as CustomEvent).detail;
    if (event.target !== mount || detail?.phase !== "gpu") return;
    const failed = active?.renderer;
    const failedMount = mount;
    queueMicrotask(() => {
      if (!failed || active?.renderer !== failed || failedMount !== mount) return;
      logCore(RENDERER_UNAVAILABLE_LOG, detail.error);
      const attached = active.container !== null;
      detachRenderer();
      updateCompatibility(active, false);
      active.destroy();
      active = createUnavailableView(options.document, mount);
      if (attached) active.setLyrics([]);
      markFade();
      options.onUnavailable?.();
    });
  }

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
    mount.toggleAttribute("data-lyrics-hdr", !!state.hdr);
    mount.toggleAttribute("data-lyrics-stage", options.layout === "stage");
    if (state.viewport?.length) mount.dataset.lyricsViewport = state.viewport.join(" ");
    else delete mount.dataset.lyricsViewport;
    if (!scopesSync) delete mount.dataset.lyricsSourceSync;
    else if (mount.dataset.lyricsSourceSync !== state.sync) mount.dataset.lyricsSourceSync = state.sync;
  }

  function applyThemeToActive(force = false): boolean {
    if (!theme) return false;
    if (!activeGpu) {
      const legacyCss = withLegacyLetterWaveDefault(theme.css);
      const key = `legacy:${legacyCss}`;
      if (!force && applied === key) return false;
      const rendererChanged = active?.setTheme(legacyCss) ?? false;
      setGpuThemeSettings(theme.rules.length ? resolveSettings(theme.rules, state) : parseGpuThemeConfig(theme.css));
      applied = key;
      markFade();
      return rendererChanged;
    }
    const stage = options.layout === "stage";
    const mode: "pip-stage" | "pip" | "stage" | "scroll" = options.pip
      ? stage
        ? "pip-stage"
        : "pip"
      : stage
        ? "stage"
        : "scroll";
    const scale = options.stageScale?.() ?? 1;
    const rootEl = options.document.documentElement;
    const disableBlur = rootEl?.hasAttribute("blyrics-disable-lyrics-blur") ?? false;
    const unblurUpcoming = rootEl?.hasAttribute("blyrics-unblur-upcoming") ?? false;
    const baseRules = (canFadePanel(mount) && fadingRules) || theme.rules;
    const key = [
      "gpu",
      baseRules === fadingRules,
      scopesSync && state.sync,
      scopesPlayback && state.playing,
      state.fullscreen,
      scale,
      theme.stylized ?? true,
      disableBlur,
      unblurUpcoming,
      state.viewport?.join(" "),
    ].join("/");
    if (!force && applied === key) return false;
    let rendererChanged = false;
    if (active) {
      let rules = baseRules;
      if (disableBlur) {
        rules = [
          ...rules,
          {
            conditions: [],
            values: { "--blyrics-line-blur-after": "0", "--blyrics-line-blur-before": "0" },
            settings: {},
            keyframes: {},
          },
        ];
      } else if (unblurUpcoming && rules.some(rule => "--blyrics-line-blur-after" in rule.values)) {
        rules = [
          ...rules,
          {
            conditions: [],
            values: {
              "--blyrics-line-opacity-after": "1 1 0.2",
              "--blyrics-line-blur-after": "0 0 2px 3.5px 5px 6.5px 8px",
            },
            settings: {},
            keyframes: {},
          },
        ];
      }
      const inputData = {
        rules,
        viewport: state.viewport ?? [],
        values: {
          ...theme.albumColors,
          ...(options.creditsLabel && { "--blyrics-credits-label": options.creditsLabel }),
        },
        sync: state.sync,
        playing: state.playing,
        host: { mode, root: 10, fullscreen: state.fullscreen, stage_scale: scale, stylized: theme.stylized ?? true },
      } as const;
      const apply: (css: string, input: typeof inputData) => boolean = active.setTheme.bind(active);
      rendererChanged = apply(theme.css, inputData);
      applied = key;
      markFade();
    }
    setLegacyThemeSettings(parseLegacyThemeConfig(withLegacyLetterWaveDefault(theme.css)));
    const settingsChanged = setGpuThemeSettings(
      theme.rules.length ? resolveSettings(theme.rules, state) : parseGpuThemeConfig(theme.css)
    );
    return rendererChanged || settingsChanged;
  }

  function refreshViewport() {
    state.viewport = matchedViewport(queries);
    updateAttributes();
    applyThemeToActive();
  }

  function clearQueries() {
    for (const query of queries.values()) query.removeEventListener("change", refreshViewport);
    queries.clear();
  }

  function ensureActive(applySavedTheme: boolean): View {
    const nextGpu = readRendererMode(options.document);
    if (active !== null && nextGpu !== activeGpu) {
      detachRenderer();
      updateCompatibility(active, false);
      active.destroy();
      active = null;
      activeGpu = nextGpu;
      applied = "";
    } else if (active === null) {
      activeGpu = nextGpu;
    }

    if (active === null) {
      if (activeGpu) {
        if (ensureLoaded()) {
          active = createGpuLyricsRenderer(effectiveOptions());
        } else {
          logCore(RENDERER_UNAVAILABLE_LOG);
          active = createUnavailableView(options.document, mount);
          options.onUnavailable?.();
        }
      } else {
        active = buildLegacyAdapter(effectiveOptions());
      }
      if (applySavedTheme && theme) {
        applyThemeToActive(true);
      }
    }
    return active;
  }

  function applyProgram(next: PlaybackTheme): boolean {
    if (destroyed) return false;
    clearQueries();
    fadingRules = options.panelFade ? withPanelFade(next) : null;
    queries = viewportQueries(fadingRules ?? next.rules, options.window);
    for (const query of queries.values()) query.addEventListener("change", refreshViewport);
    state.viewport = matchedViewport(queries);
    theme = next;
    lastAppliedTheme = next;
    applied = "";
    const terms = new Set(next.rules.flatMap(rule => rule.conditions));
    scopesPlayback = terms.has("playing") || terms.has("paused");
    scopesSync = terms.has("richsync") || terms.has("synced") || terms.has("none");
    scopesFullscreen = terms.has("fullscreen") || terms.has("windowed");
    scoped = terms.size > 0;
    state.fullscreen = fullscreen(options.document);
    fullscreenViews.add(refreshFullscreen);

    const nextGpu = readRendererMode(options.document);
    let switched = false;
    if (nextGpu !== activeGpu) {
      if (active) {
        detachRenderer();
        updateCompatibility(active, false);
        active.destroy();
      }
      active = nextGpu ? null : buildLegacyAdapter(effectiveOptions());
      activeGpu = nextGpu;
      switched = true;
    }
    updateAttributes();
    return applyThemeToActive(true) || switched;
  }

  function playback(playing: boolean) {
    if (state.playing === playing) return;
    state.playing = playing;
    if (scoped && activeGpu) applyThemeToActive();
    if (scopesPlayback && activeGpu) {
      updateAttributes();
      active?.relayout();
    }
  }

  function refreshFullscreen() {
    const next = fullscreen(options.document);
    if (next === state.fullscreen) return;
    state.fullscreen = next;
    updateAttributes();
    if (activeGpu) {
      applyThemeToActive();
      active?.relayout();
    }
  }

  function decorateLegacyLines(): void {
    if (!activeGpu && active) {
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
        detachRenderer();
      }
      mount = next;
      const view = ensureActive(true);
      if (scoped && activeGpu) applyThemeToActive();
      const nextLyricsOptions = mount && !lyricsOptions?.mount ? { ...lyricsOptions, mount } : lyricsOptions;
      view.setLyrics(lyrics, nextLyricsOptions);
      if (view.renderer) {
        mount?.addEventListener("braccato:error", onRendererError);
        mount?.addEventListener("braccato:backend", onBackend);
        mount?.addEventListener("braccato:dynamic-range", onDynamicRange);
      } else {
        decorateLegacyLines();
      }
      updateAttributes();
      followFonts();
      markFade();
    },
    applyProgram,
    setTheme(css: string) {
      return applyProgram({ css, rules: sourceSettings(css), stylized: theme?.stylized });
    },
    setLanguage: language => active?.setLanguage(language),
    tick(currentTimeS, tickOptions) {
      playback(tickOptions.isPlaying);
      decorateLegacyLines();
      return active?.tick(currentTimeS, tickOptions) ?? "lyrics-missing";
    },
    relayout: measureLines => {
      if (options.stageScale && activeGpu) applyThemeToActive();
      active?.relayout(measureLines);
    },
    relayoutChangedLines(changedIndices) {
      if (!active) return;
      if (!activeGpu && typeof active.relayoutChangedLines === "function") {
        active.relayoutChangedLines(changedIndices);
      } else {
        active.relayout(true);
      }
    },
    refreshInstrumentalStyle() {
      if (!active) return;
      if (activeGpu) {
        active.relayout(false);
        return;
      }
      active.refreshInstrumentalStyle?.();
    },
    clear() {
      state.sync = "none";
      clearAttributes();
      active?.clear();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearQueries();
      fullscreenViews.delete(refreshFullscreen);
      clearAttributes();
      detachRenderer();
      if (active) updateCompatibility(active, false);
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
          playback(playing);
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
      return active?.renderer ?? null;
    },
  };
}

import { CUSTOM_THEME_STYLE_ID } from "@braccato/core/constants";
import { reloadLyrics } from "@core/appState";
import { decompressString, isCompressed } from "@core/compression";
import { logCore, logError } from "@core/logger";
import { compileForPlayback, glassyTheme } from "@core/lyricsTheme/defaults";
import { type PlaybackTheme, playbackTheme, setPlaybackTheme } from "@core/lyricsTheme/program";
import {
  compileRicsToStyles,
  getAppliedStoreThemeId,
  getLocalStorage,
  getSyncStorage,
  loadChunkedStyles,
} from "@core/storage";
import { applyKaraokeTheme } from "@modules/karaoke/karaokeView";
import { refreshInstrumentalFilter } from "@modules/lyrics/lyrics";
import { observeRendererCompatibility } from "@modules/ui/lyricsRenderer";
import { mainView } from "@modules/ui/mainLyricsView";
import { configureAlbumColors, disposeAlbumColors } from "@modules/ui/mediaColors";
import { applyBackgroundTheme } from "@modules/ui/playerBackground";
import { publishSecondaryViews } from "@modules/ui/secondaryViews";
import { applyThemeTransitions } from "@modules/ui/themeTransitions";

const DISABLE_STYLIZED_ANIMATIONS_ATTR = "blyrics-disable-stylized-animations";

let hasSubscribedToStyles = false;
let revision = 0;

function isGlassyMergeThemeActive(activePearTheme?: string): boolean {
  return (
    activePearTheme === "glassy-merge-theme" ||
    (activePearTheme !== "better-lyrics-theme" && document.getElementById("force-nankill-skibidi-theme") !== null)
  );
}

export async function applyThemeSource(source: string): Promise<void> {
  const current = ++revision;
  const theme = await compileForPlayback(source, compileRicsToStyles);
  if (current === revision && theme) applyCustomStyles({ ...theme, stylized: playbackTheme.stylized });
}

function applyGlassyBuiltInTheme(): void {
  ++revision;
  applyCustomStyles({ css: "", rules: glassyTheme.rules, stylized: playbackTheme.stylized });
}

export function setStylizedAnimations(enabled: boolean): void {
  document.documentElement.toggleAttribute(DISABLE_STYLIZED_ANIMATIONS_ATTR, !enabled);
  if (enabled !== (playbackTheme.stylized ?? true)) {
    applyCustomStyles({ ...playbackTheme, stylized: enabled });
  }
}

function applyAlbumColors(albumColors: PlaybackTheme["albumColors"]) {
  const theme = { ...playbackTheme, albumColors };
  setPlaybackTheme(theme);
  mainView.applyProgram(theme);
  applyKaraokeTheme(theme);
  publishSecondaryViews();
}

let hasWebGLView = false;

function albumColorsFor(source: PlaybackTheme) {
  const gpuOnly = source.usesAlbum === false && navigator.gpu && !hasWebGLView;
  return configureAlbumColors(gpuOnly ? "" : source.css, applyAlbumColors);
}

export function watchAlbumFallback() {
  const unsubscribe = observeRendererCompatibility(active => {
    if (hasWebGLView === active) return;
    hasWebGLView = active;
    const colors = albumColorsFor(playbackTheme);
    if (colors !== playbackTheme.albumColors) applyAlbumColors(colors);
  });
  return () => {
    unsubscribe();
    disposeAlbumColors();
  };
}

function applyCustomStyles(source: PlaybackTheme): void {
  applyBackgroundTheme(source);
  const theme = {
    ...source,
    albumColors: albumColorsFor(source),
  };
  const { css, rules } = theme;
  setPlaybackTheme(theme);
  applyThemeTransitions(css);
  if (!mainView.renderer) {
    let style = document.getElementById(CUSTOM_THEME_STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = CUSTOM_THEME_STYLE_ID;
      document.head.appendChild(style);
    }
    if (style.textContent !== css) {
      style.textContent = css;
    }
  }
  const needsLyricReload = mainView.applyProgram(theme);
  applyKaraokeTheme(theme);
  refreshInstrumentalFilter({ rules });
  publishSecondaryViews();

  if (needsLyricReload) {
    reloadLyrics();
  }
}

export function refreshAppliedTheme(): void {
  if (!playbackTheme.css && !playbackTheme.rules.length) return;
  if (mainView.applyProgram(playbackTheme)) {
    reloadLyrics();
  }
}

window.addEventListener("blyrics-glassyflow-ready", refreshAppliedTheme);

interface CSSStorageData {
  cssStorageType?: "sync" | "local" | "chunked";
  customCSS?: string;
  cssCompressed?: boolean;
}

function decompressStyles(css: string): string {
  return decompressString(css);
}

export async function getAndApplyCustomStyles(retryContext?: {
  attempt: number;
  maxAttempts: number;
  delays: number[];
}): Promise<void> {
  try {
    const syncData = await getSyncStorage<CSSStorageData & { activePearTheme?: string }>([
      "cssStorageType",
      "customCSS",
      "cssCompressed",
      "activePearTheme",
    ]);

    if (isGlassyMergeThemeActive(syncData.activePearTheme)) {
      applyGlassyBuiltInTheme();
      return;
    }

    let css: string | null = null;
    let compressed = false;

    if (syncData.cssStorageType === "chunked") {
      css = await loadChunkedStyles();
      compressed = syncData.cssCompressed || false;
    } else if (syncData.cssStorageType === "local") {
      const localData = await getLocalStorage<CSSStorageData>(["customCSS", "cssCompressed"]);
      css = localData.customCSS ?? null;
      compressed = localData.cssCompressed || false;
    } else {
      css = syncData.customCSS ?? null;
      compressed = syncData.cssCompressed || false;
    }

    if (css) {
      if (compressed || isCompressed(css)) {
        css = decompressStyles(css);
      }
      await applyThemeSource(css);
      return;
    }

    await applyThemeSource("");

    if (retryContext && retryContext.attempt < retryContext.maxAttempts) {
      const nextAttempt = retryContext.attempt + 1;
      const delay = retryContext.delays[retryContext.attempt] || 5000;
      logCore(`No custom CSS found (attempt ${retryContext.attempt + 1}/${retryContext.maxAttempts}), retrying in ${delay}ms`);
      setTimeout(() => {
        void getAndApplyCustomStyles({ ...retryContext, attempt: nextAttempt });
      }, delay);
    }
  } catch (error) {
    logError(error);
    try {
      const { activePearTheme } = await getLocalStorage<{ activePearTheme?: string }>(["activePearTheme"]);
      if (isGlassyMergeThemeActive(activePearTheme)) {
        applyGlassyBuiltInTheme();
        return;
      }

      const chunkedStyles = await loadChunkedStyles();
      if (chunkedStyles) {
        const syncCompressedData = await getSyncStorage<CSSStorageData>(["cssCompressed"]);
        let css = chunkedStyles;
        if (syncCompressedData.cssCompressed || isCompressed(css)) {
          css = decompressStyles(css);
        }
        await applyThemeSource(css);
        return;
      }

      const localData = await getLocalStorage<CSSStorageData>(["customCSS", "cssCompressed"]);
      if (localData.customCSS) {
        let css = localData.customCSS;
        if (localData.cssCompressed || isCompressed(css)) {
          css = decompressStyles(css);
        }
        await applyThemeSource(css);
        return;
      }

      const syncData = await getSyncStorage<CSSStorageData>(["customCSS", "cssCompressed"]);
      if (syncData.customCSS) {
        let css = syncData.customCSS;
        if (syncData.cssCompressed || isCompressed(css)) {
          css = decompressStyles(css);
        }
        await applyThemeSource(css);
        return;
      }

      await applyThemeSource("");

      if (retryContext && retryContext.attempt < retryContext.maxAttempts) {
        const nextAttempt = retryContext.attempt + 1;
        const delay = retryContext.delays[retryContext.attempt] || 5000;
        logCore(`All fallbacks failed (attempt ${retryContext.attempt + 1}/${retryContext.maxAttempts}), retrying in ${delay}ms`);
        setTimeout(() => {
          void getAndApplyCustomStyles({ ...retryContext, attempt: nextAttempt });
        }, delay);
      }
    } catch (fallbackError) {
      logError(fallbackError);
    }
  }
}

async function handleStoreThemeChange(key: string, change: { oldValue?: any; newValue?: any }): Promise<void> {
  const themeId = key.replace("storeTheme:", "");

  if ((await getAppliedStoreThemeId()) !== themeId) return;

  const theme = change.newValue;
  if (!theme?.css) return;

  if (change.oldValue?.css === theme.css && change.oldValue?.version === theme.version) return;

  logCore("Store theme updated:", theme.title || themeId);
  await applyThemeSource(theme.css);
}

export function subscribeToCustomStyles(): void {
  if (hasSubscribedToStyles) {
    return;
  }
  hasSubscribedToStyles = true;

  // Seed initial theme synchronously before async storage resolution so early song or PiP
  // builds pick up Glassy GPU rules (or legacy's blyrics-letter-wave = false default) immediately.
  applyCustomStyles({
    css: "",
    rules: isGlassyMergeThemeActive() ? glassyTheme.rules : [],
    stylized: playbackTheme.stylized,
  });

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === "local" && changes.activePearTheme) {
      await getAndApplyCustomStyles();
    } else if ((area === "sync" || area === "local") && changes.customCSS) {
      if (changes.customCSS.newValue) {
        let css = changes.customCSS.newValue as string;
        if (isCompressed(css)) {
          css = decompressStyles(css);
        }
        await applyThemeSource(css);
      } else {
        await getAndApplyCustomStyles();
      }
    }

    if (area === "local") {
      for (const key of Object.keys(changes)) {
        if (key.startsWith("storeTheme:")) {
          await handleStoreThemeChange(key, changes[key]);
        }
      }
    }
  });

  // Initial load with retry mechanism for Electron environments
  // where chrome.storage may not be ready immediately
  void getAndApplyCustomStyles({
    attempt: 0,
    maxAttempts: 5,
    delays: [1000, 3000, 5000, 10000, 15000],
  });
}

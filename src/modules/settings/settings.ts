import {
  DOCK_CLASS,
  DOCK_CONTROL_ORDER_DEFAULT,
  DOCK_DEFAULT_POSITION,
  FULLSCREEN_CONTROLS_DISABLED_ATTR,
  FULLSCREEN_CONTROLS_PINNED_ATTR,
  FULLSCREEN_IDLE_MS,
  LYRICS_DISABLED_ATTR,
  RENDERER_PORT,
} from "@constants";
import { AppState, refreshCurrentSong, reloadLyrics } from "@core/appState";
import { getStorage } from "@core/storage";
import { configureLogging, logContent } from "@core/logger";
import { syncKaraoke, refreshKaraokeInstrumentalStyle } from "@modules/karaoke/karaokeView";
import { loadKaraokeSettings } from "@modules/karaoke/settings";
import {
  applyInstrumentalStyleAttribute,
  INSTRUMENTAL_STYLE_ATTR,
  INSTRUMENTAL_STYLE_DEFAULT,
  type InstrumentalStyle,
  normalizeInstrumentalStyle,
} from "@modules/settings/instrumentalStyle";
import { migrateFullscreenControlsPref } from "@modules/settings/fullscreenControls";
import {
  FOOTER_SETTING_KEYS,
  FOOTER_SETTINGS_DEFAULTS,
  type FooterSettings,
  normalizeFooterSettings,
} from "@modules/settings/footerSettings";
import { applyRendererModeSettings } from "@modules/settings/rendererModeSettings";
import { readRendererMode, RENDERER_MODE_DEFAULTS } from "@modules/ui/rendererMode";
import { clearCache as clearTranslationCache } from "@modules/lyrics/translation";
import {
  mountDock,
  mountVotingSegment,
  reloadAlbumArt,
  syncAdCheckState,
  syncDockProximityMode,
  syncFooterDisplay,
  unmountDock,
  updateDockPosition,
} from "@modules/ui/dom";
import {
  AUTO_HIDE_INSTRUMENTAL_BG_ATTR,
  AUTO_HIDE_INSTRUMENTAL_BG_DEFAULTS,
  refreshActiveRevealInstrumental,
  syncActiveReveal,
} from "@modules/ui/activeReveal";
import { applyGlobalOffsets } from "@modules/ui/lyricsDock/offset";
import { observeRendererCompatibility } from "@modules/ui/lyricsRenderer";
import { mainView, retickMainView } from "@modules/ui/mainLyricsView";
import { isPlayerFullscreened, onFullscreenChange } from "@modules/ui/observer";
import { publishSecondaryViews } from "@modules/ui/secondaryViews";
import {
  applyThemeSource,
  getAndApplyCustomStyles,
  refreshAppliedTheme,
  setStylizedAnimations,
} from "@modules/ui/styleInjector";
import { resetScrollHostCache } from "@modules/ui/lyricsHost";
import { isLyricsTabSelected, requestAnimationLoopSync } from "@modules/ui/idleTickSuspension";
import { syncProgressBarOptimizationState } from "@modules/ui/playerControls/progressBar";
import { disposeVisibilityCache, invalidateViewVisibilityCache } from "@modules/ui/visibilityCache";

let hasInitializedMessageListener = false;

type EnableDisableCallback = () => void;

/**
 * Handles settings initialization and applies user preferences.
 * Sets up fullscreen behavior, animations, and other settings.
 */
export function applyLoggingSetting(): void {
  getStorage({ isLogsEnabled: true }, items => {
    configureLogging(items.isLogsEnabled !== false);
  });
}

export function handleSettings(): void {
  onFullScreenDisabled(
    () => {
      const layout = document.getElementById("layout");
      const playerPage = document.getElementById("player-page");

      if (layout && playerPage) {
        layout.setAttribute(LYRICS_DISABLED_ATTR, "");
        playerPage.setAttribute(LYRICS_DISABLED_ATTR, "");
      }
      syncKaraoke();
    },
    () => {
      const layout = document.getElementById("layout");
      const playerPage = document.getElementById("player-page");

      if (layout && playerPage) {
        layout.removeAttribute(LYRICS_DISABLED_ATTR);
        playerPage.removeAttribute(LYRICS_DISABLED_ATTR);
      }
      syncKaraoke();
    }
  );

  applyFullscreenControlsPref();

  getStorage({ isStylizedAnimationsEnabled: true }, items => {
    setStylizedAnimations(items.isStylizedAnimationsEnabled !== false);
  });

  loadLyricsBlurSetting();
  loadUnblurUpcomingLyricsSetting();
  loadAutoHideInstrumentalBgSetting();
  loadInstrumentalStyleSetting();
  loadFooterSettings();
  loadPerformanceSettings();
}

export function onAutoSwitchEnabled(enableAutoSwitch: EnableDisableCallback): void {
  getStorage({ isAutoSwitchEnabled: false }, items => {
    if (items.isAutoSwitchEnabled) {
      enableAutoSwitch();
    }
  });
}

export function onFullScreenDisabled(
  disableFullScreen: EnableDisableCallback,
  enableFullScreen: EnableDisableCallback
): void {
  getStorage({ isFullScreenDisabled: false }, items => {
    if (items.isFullScreenDisabled) {
      disableFullScreen();
    } else {
      enableFullScreen();
    }
  });
}

export function onAlbumArtEnabled(enableAlbumArt: EnableDisableCallback, disableAlbumArt: EnableDisableCallback): void {
  getStorage({ isAlbumArtEnabled: true }, items => {
    if (items.isAlbumArtEnabled) {
      enableAlbumArt();
    } else {
      disableAlbumArt();
    }
  });
}

function applyFullscreenControlsPref(): void {
  getStorage(["fullscreenControlsPref", "isFullscreenControlsEnabled"], items => {
    const pref = migrateFullscreenControlsPref(items);
    const root = document.documentElement;
    root.toggleAttribute(FULLSCREEN_CONTROLS_DISABLED_ATTR, pref === "off");
    root.toggleAttribute(FULLSCREEN_CONTROLS_PINNED_ATTR, pref === "on");
  });
}

const LYRICS_BLUR_DISABLED_ATTR = "blyrics-disable-lyrics-blur";

function applyLyricsBlurSetting(disabled: boolean): void {
  const prev = document.documentElement.hasAttribute(LYRICS_BLUR_DISABLED_ATTR);
  document.documentElement.toggleAttribute(LYRICS_BLUR_DISABLED_ATTR, disabled);
  if (prev !== disabled && readRendererMode(document)) {
    refreshAppliedTheme();
    mainView.relayout();
  }
}

function loadLyricsBlurSetting(): void {
  getStorage({ isLyricsBlurDisabled: false }, items => {
    applyLyricsBlurSetting(items.isLyricsBlurDisabled === true);
  });
}

const UNBLUR_UPCOMING_LYRICS_ATTR = "blyrics-unblur-upcoming";

function applyUnblurUpcomingLyricsSetting(enabled: boolean): void {
  const prev = document.documentElement.hasAttribute(UNBLUR_UPCOMING_LYRICS_ATTR);
  document.documentElement.toggleAttribute(UNBLUR_UPCOMING_LYRICS_ATTR, enabled);
  if (prev !== enabled && readRendererMode(document)) {
    refreshAppliedTheme();
    mainView.relayout();
  }
}

function loadUnblurUpcomingLyricsSetting(): void {
  getStorage({ isUnblurUpcomingLyricsEnabled: false }, items => {
    applyUnblurUpcomingLyricsSetting(items.isUnblurUpcomingLyricsEnabled === true);
  });
}

function applyAutoHideInstrumentalBgSetting(enabled: boolean): void {
  const prev = document.documentElement.hasAttribute(AUTO_HIDE_INSTRUMENTAL_BG_ATTR);
  document.documentElement.toggleAttribute(AUTO_HIDE_INSTRUMENTAL_BG_ATTR, enabled);
  if (prev !== enabled && !readRendererMode(document)) {
    syncActiveReveal(mainView);
    retickMainView();
  }
}

function loadAutoHideInstrumentalBgSetting(): void {
  getStorage(AUTO_HIDE_INSTRUMENTAL_BG_DEFAULTS, items => {
    applyAutoHideInstrumentalBgSetting(items.isAutoHideInstrumentalBackgroundEnabled !== false);
  });
}

function applyInstrumentalStyleSetting(style: InstrumentalStyle): void {
  const prev = document.documentElement.getAttribute(INSTRUMENTAL_STYLE_ATTR);
  applyInstrumentalStyleAttribute(document, style);
  const next = document.documentElement.getAttribute(INSTRUMENTAL_STYLE_ATTR);
  if (prev === next) return;
  mainView.refreshInstrumentalStyle?.();
  if (!readRendererMode(document)) {
    refreshActiveRevealInstrumental(mainView);
    retickMainView();
  }
  refreshKaraokeInstrumentalStyle();
}

function loadInstrumentalStyleSetting(): void {
  getStorage({ instrumentalStyle: INSTRUMENTAL_STYLE_DEFAULT }, items => {
    applyInstrumentalStyleSetting(normalizeInstrumentalStyle(items.instrumentalStyle));
  });
}

function applyFooterSettings(settings: FooterSettings): void {
  AppState.footerSettings = settings;
  syncFooterDisplay();
}

function loadFooterSettings(): void {
  getStorage({ ...FOOTER_SETTINGS_DEFAULTS }, items => {
    applyFooterSettings(normalizeFooterSettings(items));
  });
}

function applyStylizedAnimationsSetting(enabled: boolean): void {
  setStylizedAnimations(enabled);
}

function applyVisibilityCacheSetting(enabled: boolean): void {
  if (AppState.isVisibilityCacheEnabled === enabled) return;
  AppState.isVisibilityCacheEnabled = enabled;
  if (enabled) {
    invalidateViewVisibilityCache();
  } else {
    disposeVisibilityCache();
  }
}

function applyAdCheckSetting(enabled: boolean): void {
  if (AppState.isAdCheckEnabled === enabled) return;
  AppState.isAdCheckEnabled = enabled;
  syncAdCheckState();
}

function applyOptimizedScrollHostSetting(enabled: boolean): void {
  if (AppState.isOptimizedScrollHostEnabled === enabled) return;
  AppState.isOptimizedScrollHostEnabled = enabled;
  if (!enabled) {
    resetScrollHostCache();
  }
}

function applyOptimizedProgressBarSetting(enabled: boolean): void {
  if (AppState.isOptimizedProgressBarEnabled === enabled) return;
  AppState.isOptimizedProgressBarEnabled = enabled;
  syncProgressBarOptimizationState(enabled);
}

function applyFastPipArtworkSetting(enabled: boolean): void {
  if (AppState.isFastPipArtworkEnabled === enabled) return;
  AppState.isFastPipArtworkEnabled = enabled;
}

function applyIdleTickSuspensionSetting(enabled: boolean): void {
  if (AppState.isIdleTickSuspensionEnabled === enabled) return;
  AppState.isIdleTickSuspensionEnabled = enabled;
  invalidateViewVisibilityCache();
  if (enabled && AppState.areLyricsTicking && !isLyricsTabSelected()) {
    AppState.areLyricsTicking = false;
  }
  requestAnimationLoopSync();
}

function applyFastDockProximitySetting(enabled: boolean): void {
  if (AppState.isFastDockProximityEnabled === enabled) return;
  AppState.isFastDockProximityEnabled = enabled;
  syncDockProximityMode();
}

export function loadPerformanceSettings(): void {
  getStorage(
    {
      isVisibilityCacheEnabled: true,
      isAdCheckEnabled: false,
      isOptimizedScrollHostEnabled: true,
      isOptimizedProgressBarEnabled: false,
      isFastPipArtworkEnabled: true,
      isIdleTickSuspensionEnabled: true,
      isFastDockProximityEnabled: true,
      ...RENDERER_MODE_DEFAULTS,
    },
    items => {
      applyVisibilityCacheSetting(items.isVisibilityCacheEnabled !== false);
      applyAdCheckSetting(items.isAdCheckEnabled === true);
      applyOptimizedScrollHostSetting(items.isOptimizedScrollHostEnabled !== false);
      applyOptimizedProgressBarSetting(items.isOptimizedProgressBarEnabled === true);
      applyFastPipArtworkSetting(items.isFastPipArtworkEnabled !== false);
      applyIdleTickSuspensionSetting(items.isIdleTickSuspensionEnabled !== false);
      applyFastDockProximitySetting(items.isFastDockProximityEnabled !== false);
      void applyRendererModeSettings(items);
    }
  );
}

export function initPerformanceSettingsListener(): () => void {
  const storageChanged = chrome?.storage?.onChanged;
  if (!storageChanged) return () => undefined;

  const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string): void => {
    if (areaName !== "local") return;
    if ("isVisibilityCacheEnabled" in changes) {
      applyVisibilityCacheSetting(changes.isVisibilityCacheEnabled.newValue !== false);
    }
    if ("isAdCheckEnabled" in changes) {
      applyAdCheckSetting(changes.isAdCheckEnabled.newValue === true);
    }
    if ("isOptimizedScrollHostEnabled" in changes) {
      applyOptimizedScrollHostSetting(changes.isOptimizedScrollHostEnabled.newValue !== false);
    }
    if ("isOptimizedProgressBarEnabled" in changes) {
      applyOptimizedProgressBarSetting(changes.isOptimizedProgressBarEnabled.newValue === true);
    }
    if ("isFastPipArtworkEnabled" in changes) {
      applyFastPipArtworkSetting(changes.isFastPipArtworkEnabled.newValue !== false);
    }
    if ("isIdleTickSuspensionEnabled" in changes) {
      applyIdleTickSuspensionSetting(changes.isIdleTickSuspensionEnabled.newValue !== false);
    }
    if ("isFastDockProximityEnabled" in changes) {
      applyFastDockProximitySetting(changes.isFastDockProximityEnabled.newValue !== false);
    }
    if ("isStylizedAnimationsEnabled" in changes) {
      applyStylizedAnimationsSetting(changes.isStylizedAnimationsEnabled.newValue !== false);
    }
    if ("isLyricsBlurDisabled" in changes) {
      applyLyricsBlurSetting(changes.isLyricsBlurDisabled.newValue === true);
    }
    if ("isUnblurUpcomingLyricsEnabled" in changes) {
      applyUnblurUpcomingLyricsSetting(changes.isUnblurUpcomingLyricsEnabled.newValue === true);
    }
    if ("isAutoHideInstrumentalBackgroundEnabled" in changes) {
      applyAutoHideInstrumentalBgSetting(changes.isAutoHideInstrumentalBackgroundEnabled.newValue !== false);
    }
    if ("instrumentalStyle" in changes) {
      applyInstrumentalStyleSetting(normalizeInstrumentalStyle(changes.instrumentalStyle.newValue));
    }
    if (FOOTER_SETTING_KEYS.some(key => key in changes)) {
      const next = { ...AppState.footerSettings } as Record<keyof FooterSettings, unknown>;
      for (const key of FOOTER_SETTING_KEYS) {
        if (key in changes) next[key] = changes[key].newValue;
      }
      applyFooterSettings(normalizeFooterSettings(next));
    }
    if ("isWebglLyricsEnabled" in changes) {
      void applyRendererModeSettings({ isWebglLyricsEnabled: changes.isWebglLyricsEnabled.newValue }).then(() => {
        syncActiveReveal(mainView);
      });
    }
  };

  storageChanged.addListener(onStorageChanged);
  return () => storageChanged.removeListener(onStorageChanged);
}

function onAutoHideCursor(
  enableCursorAutoHide: EnableDisableCallback,
  disableCursorAutoHide: EnableDisableCallback
): void {
  getStorage({ isCursorAutoHideEnabled: true }, items => {
    if (items.isCursorAutoHideEnabled) {
      enableCursorAutoHide();
    } else {
      disableCursorAutoHide();
    }
  });
}

function trackPointerIdle(show: () => void, hide: (defer: () => void) => void) {
  let timer: number | null = null;
  let deadline = 0;

  function check(): void {
    timer = null;
    const remaining = deadline - performance.now();
    if (remaining > 0) timer = window.setTimeout(check, Math.ceil(remaining));
    else hide(defer);
  }

  function defer(): void {
    deadline = performance.now() + FULLSCREEN_IDLE_MS;
    timer ??= window.setTimeout(check, FULLSCREEN_IDLE_MS);
  }

  function wake(): void {
    show();
    defer();
  }

  function stop(): void {
    document.removeEventListener("mousemove", wake);
    if (timer !== null) window.clearTimeout(timer);
  }

  document.addEventListener("mousemove", wake);
  return { wake, stop };
}

let cursorIdle: ReturnType<typeof trackPointerIdle> | null = null;
let cursorAutoHideSettingEnabled = false;
let fullscreenCursorHandlersRegistered = false;

function detachCursorListener(): void {
  cursorIdle?.stop();
  cursorIdle = null;
  document.getElementById("layout")?.removeAttribute("cursor-hidden");
}

function attachCursorListener(): void {
  if (cursorIdle) return;
  let visible = false;
  cursorIdle = trackPointerIdle(
    () => {
      if (!visible) document.getElementById("layout")?.removeAttribute("cursor-hidden");
      visible = true;
    },
    () => {
      document.getElementById("layout")?.setAttribute("cursor-hidden", "");
      visible = false;
    }
  );
  cursorIdle.wake();
}

function syncCursorListener(): void {
  if (cursorAutoHideSettingEnabled && isPlayerFullscreened()) {
    attachCursorListener();
  } else {
    detachCursorListener();
  }
}

export function hideCursorOnIdle(): void {
  if (!fullscreenCursorHandlersRegistered) {
    fullscreenCursorHandlersRegistered = true;
    onFullscreenChange(syncCursorListener, syncCursorListener);
  }

  onAutoHideCursor(
    () => {
      cursorAutoHideSettingEnabled = true;
      syncCursorListener();
    },
    () => {
      cursorAutoHideSettingEnabled = false;
      syncCursorListener();
    }
  );
}

export function listenForPopupMessages(): void {
  if (hasInitializedMessageListener) {
    return;
  }
  hasInitializedMessageListener = true;

  chrome.runtime?.onConnect?.addListener(port => {
    if (port.name !== RENDERER_PORT) return;
    const unsubscribe = observeRendererCompatibility(active => port.postMessage(active));
    port.onDisconnect.addListener(unsubscribe);
  });

  chrome.runtime.onMessage.addListener((request, _, sendResponse) => {
    logContent("Received message:", request.action);
    if (request.action === "applyStyles") {
      logContent("Processing applyStyles, RICS length:", request.ricsSource?.length);
      if (request.ricsSource) {
        logContent("Compiling RICS and applying styles");
        void applyThemeSource(request.ricsSource).then(() => mainView.relayout());
      } else {
        logContent("Loading styles from storage");
        getAndApplyCustomStyles().then(() => {
          mainView.relayout();
          logContent("Styles loaded from storage and applied");
        });
      }
    } else if (request.action === "updateSettings") {
      clearTranslationCache();
      applyLoggingSetting();
      hideCursorOnIdle();
      handleSettings();
      loadTranslationSettings();
      loadLyricOffsetSettings();
      loadPassiveScrollSetting();
      loadKaraokeSettings(syncKaraoke);
      loadDockSettings(() => {
        syncDock();
        hideDockOnIdleInFullscreen();
      });
      AppState.shouldInjectAlbumArt = "Unknown";
      onAlbumArtEnabled(
        () => {
          AppState.shouldInjectAlbumArt = true;
          reloadAlbumArt();
        },
        () => {
          AppState.shouldInjectAlbumArt = false;
          reloadAlbumArt();
        }
      );
      getAndApplyCustomStyles();
      if (request.settings && FOOTER_SETTING_KEYS.some(key => key in request.settings)) {
        applyFooterSettings(normalizeFooterSettings({ ...AppState.footerSettings, ...request.settings }));
      }
      if (request.settings && "instrumentalStyle" in request.settings) {
        applyInstrumentalStyleSetting(normalizeInstrumentalStyle(request.settings.instrumentalStyle));
      }
      if (request.settings && "isWebglLyricsEnabled" in request.settings) {
        void applyRendererModeSettings(request.settings).then(() => {
          syncActiveReveal(mainView);
          reloadLyrics();
        });
      } else {
        reloadLyrics();
      }
    } else if (request.action === "reloadLyrics") {
      reloadLyrics();
      sendResponse({ success: true });
    } else if (request.action === "refreshLyrics") {
      refreshCurrentSong().then(
        () => sendResponse({ success: true }),
        error => {
          logContent("refreshLyrics failed:", error);
          sendResponse({ success: false });
        }
      );
      return true;
    }
  });
}

export function loadPassiveScrollSetting(): void {
  getStorage({ isPassiveScrollEnabled: true }, items => {
    AppState.isPassiveScrollEnabled = items.isPassiveScrollEnabled;
    // The side panel reads this off AppState every tick. The floating window only sees the copy
    // that rode over on the last payload, so a change reaches it on a republish or not at all.
    publishSecondaryViews();
  });
}

// Keeps only known control keys, drops duplicates, and appends any missing ones so the
// dock always has the full set regardless of stale or partial stored orders.
function normalizeDockControlsOrder(stored: unknown): string[] {
  const known = DOCK_CONTROL_ORDER_DEFAULT as readonly string[];
  const order = Array.isArray(stored) ? stored.filter(key => typeof key === "string" && known.includes(key)) : [];
  const unique = [...new Set(order)];
  for (const key of known) {
    if (!unique.includes(key)) unique.push(key);
  }
  return unique;
}

export function loadDockSettings(callback?: () => void): void {
  getStorage(
    [
      "isControlsDockEnabled",
      "isControlsDockAutoHideInFullscreenEnabled",
      "isUnisonPinnedDockEnabled",
      "isUnisonAutoHideInFullscreenEnabled",
      "isDockSourceEnabled",
      "isDockTranslateEnabled",
      "isDockRomanizeEnabled",
      "isDockOffsetEnabled",
      "isDockRefreshEnabled",
      "isDockPictureInPictureEnabled",
      "dockControlsOrder",
    ],
    items => {
      AppState.isControlsDockEnabled = items.isControlsDockEnabled ?? items.isUnisonPinnedDockEnabled ?? true;
      AppState.controlsDockPosition = DOCK_DEFAULT_POSITION;
      AppState.isControlsDockAutoHideInFullscreenEnabled =
        items.isControlsDockAutoHideInFullscreenEnabled ?? items.isUnisonAutoHideInFullscreenEnabled ?? true;
      AppState.isDockSourceEnabled = items.isDockSourceEnabled ?? true;
      AppState.isDockTranslateEnabled = items.isDockTranslateEnabled ?? true;
      AppState.isDockRomanizeEnabled = items.isDockRomanizeEnabled ?? true;
      AppState.isDockOffsetEnabled = items.isDockOffsetEnabled ?? true;
      AppState.isDockRefreshEnabled = items.isDockRefreshEnabled ?? true;
      AppState.isDockPictureInPictureEnabled = items.isDockPictureInPictureEnabled ?? true;
      AppState.dockControlsOrder = normalizeDockControlsOrder(items.dockControlsOrder);
      callback?.();
    }
  );
}

function syncDock(): void {
  if (!AppState.isControlsDockEnabled) {
    unmountDock();
    return;
  }
  mountDock(AppState.controlsDockPosition);
  updateDockPosition(AppState.controlsDockPosition);
  if (AppState.currentUnisonData) {
    mountVotingSegment(AppState.currentUnisonData);
  }
}

const DOCK_IDLE_HIDDEN_CLASS = `${DOCK_CLASS}--idle-hidden`;

let dockIdle: ReturnType<typeof trackPointerIdle> | null = null;

// Re-shows the dock and restarts the idle timer, for non-mouse interactions (keyboard
// offset shortcuts) that should keep the dock visible in fullscreen.
export function wakeDockIdle(): void {
  dockIdle?.wake();
}

function setDockIdleHidden(hidden: boolean): void {
  for (const dock of Array.from(document.getElementsByClassName(DOCK_CLASS))) {
    dock.classList.toggle(DOCK_IDLE_HIDDEN_CLASS, hidden);
  }
}

export function hideDockOnIdleInFullscreen(): void {
  dockIdle?.stop();
  dockIdle = null;
  setDockIdleHidden(false);
  if (!AppState.isControlsDockAutoHideInFullscreenEnabled) return;

  let visible = true;
  dockIdle = trackPointerIdle(
    () => {
      if (!visible) setDockIdleHidden(false);
      visible = true;
    },
    defer => {
      if (!document.getElementById("layout")?.hasAttribute("player-fullscreened")) return;
      if (document.getElementsByClassName(`${DOCK_CLASS}__inner--expanded`)[0]) {
        defer();
        return;
      }
      setDockIdleHidden(true);
      visible = false;
    }
  );
}

/**
 * Loads translation and romanization settings from storage and updates AppState.
 */
export function loadTranslationSettings(): void {
  getStorage(
    {
      isTranslateEnabled: false,
      isRomanizationEnabled: false,
      translationLanguage: "en",
      romanizationDisabledLanguages: [],
      translationDisabledLanguages: [],
    },
    items => {
      AppState.isTranslateEnabled = items.isTranslateEnabled;
      AppState.isRomanizationEnabled = items.isRomanizationEnabled;
      AppState.translationLanguage = items.translationLanguage || "en";
      AppState.romanizationDisabledLanguages = items.romanizationDisabledLanguages || [];
      AppState.translationDisabledLanguages = items.translationDisabledLanguages || [];
    }
  );
}

export function loadEndTimeModeSetting(): void {
  getStorage({ endTimeMode: "total" }, items => {
    AppState.endTimeMode = items.endTimeMode === "remaining" ? "remaining" : "total";
  });
}

/**
 * Loads the global and per-sync-type lyric offsets from storage into AppState.
 */
export function loadLyricOffsetSettings(): void {
  getStorage(
    {
      globalLyricOffset: 0,
      richsyncOffsetTrim: 0,
      lineOffsetTrim: 0,
    },
    items => {
      applyGlobalOffsets({
        globalLyricOffset: items.globalLyricOffset || 0,
        richsyncOffsetTrim: items.richsyncOffsetTrim || 0,
        lineOffsetTrim: items.lineOffsetTrim || 0,
      });
    }
  );
}

import { playbackSnapshot } from "@modules/ui/playerControls/playhead";
import {
  AUTO_SWITCH_ENABLED_LOG,
  FULLSCREEN_BUTTON_SELECTOR,
  LYRICS_HOST_RECHECK_MS,
  LYRICS_TAB_CLICKED_LOG,
  LYRICS_WRAPPER_ID,
  PREFETCH_METADATA_WAIT_MS,
  SONG_SWITCHED_LOG,
  TAB_HEADER_CLASS,
  TAB_RENDERER_SELECTOR,
} from "@constants";
import { AppState, handleModifications, type PlayerDetails, reloadLyrics } from "@core/appState";
import { syncKaraoke, tickKaraoke } from "@modules/karaoke/karaokeView";
import { isKaraokeActive } from "@modules/karaoke/state";
import { refitPlayerPanel } from "@modules/ui/layout/playerRefit";
import { refreshThemeFullscreen } from "@modules/ui/lyricsRenderer";
import { setArtworkTrack } from "@modules/ui/animatedArtwork";
import { setThemeArtwork } from "@modules/ui/mediaColors";
import { preFetchLyrics, refreshInstrumentalFilter } from "@modules/lyrics/lyrics";
import {
  getArtworkMetadata,
  getPrefetchSong,
  getQueueVideoId,
  getSongAlbum,
  type VideoMetadata,
} from "@modules/lyrics/requestSniffer/requestSniffer";
import type { ThumbnailElement } from "@modules/lyrics/requestSniffer/NextResponse";
import { onAutoSwitchEnabled, onFullScreenDisabled, wakeDockIdle } from "@modules/settings/settings";
import { adjustLyricOffset, OFFSET_STEP, OFFSET_STEP_LARGE } from "@modules/ui/lyricsDock/offset";
import { registerAnimationLoopSync, shouldRunAnimationLoop } from "@modules/ui/idleTickSuspension";
import { updateDockFrost } from "@modules/ui/lyricsDock/frost";
import {
  currentPlayback,
  mainView,
  readScopedMainViewVisibility,
  runWithScopedMainViewVisibility,
  tickMainView,
} from "@modules/ui/mainLyricsView";
import { preloadArtwork } from "@modules/ui/pictureInPicture/lyricsView";
import { preloadFastPipNextArtwork } from "@modules/ui/pictureInPicture/fastArtwork";
import { revealQueueAutoplaySection } from "@modules/ui/queueAutoplay";
import {
  closePlayerPageIfOpenedForFullscreen,
  isNavigating,
  isPlayerPageOpen,
  openPlayerPageForFullscreen,
} from "@modules/ui/navigation";
import { isSongChangeReset } from "@modules/ui/lyricsHostState";
import { getResumeScrollElement } from "@modules/ui/resumeScrollButton";
import { readRendererMode } from "@modules/ui/rendererMode";
import { isLyricsWantedOffTab } from "@modules/ui/secondaryViews";
import { setupOfflineLyricsTab } from "@modules/ui/offlineLyricsTab";
import { invalidateViewVisibilityCache } from "@modules/ui/visibilityCache";
import { invalidateScrollHostMetrics } from "@modules/ui/lyricsHost";
import { logCore, logError } from "@core/logger";
import {
  addThumbnail,
  cleanup,
  getLastLoadedThumbnail,
  getNativeYtThumbnailUrl,
  injectSongAttributes,
  preloadHighResThumbnail,
  renderLoader,
  resetThumbnailState,
  showYtThumbnail,
  updateFullscreenControlsSnapshot,
  updateSongAlbum,
} from "./dom";

let wakeLock: WakeLockSentinel | null = null;

// -- Observer Storage & Init Guards --------------------------
let fullscreenObserver: MutationObserver | null = null;
let lyricsTabObserver: MutationObserver | null = null;
let inertObserver: MutationObserver | null = null;
let fullscreenExitObserver: MutationObserver | null = null;
let videoModeObserver: MutationObserver | null = null;

let hasInitializedLyricReloader = false;
let hasInitializedHomepageFullscreen = false;
let hasInitializedAltHover = false;
let hasInitializedLyrics = false;
let metadataAbortController: AbortController | null = null;

const ANIMATION_ENGINE_INTERVAL_MS = 20;
let recheck: number | undefined;

function shouldRunMainAnimationLoop(): boolean {
  const snapshot = AppState.playbackSnapshot;
  if (!snapshot) return false;
  const isDocumentVisible = document.visibilityState === "visible";
  if (!isDocumentVisible && !AppState.isPictureInPictureOpen) return false;
  const karaokeActive = isKaraokeActive();
  if (!karaokeActive && !AppState.areLyricsTicking) return false;
  if (!AppState.isIdleTickSuspensionEnabled) return true;
  return shouldRunAnimationLoop({
    idleSuspensionEnabled: true,
    isPlaying: snapshot.isPlaying,
    isDocumentVisible,
    isPictureInPictureOpen: AppState.isPictureInPictureOpen,
    areLyricsTicking: AppState.areLyricsTicking,
    isKaraokeActive: karaokeActive,
    isMainViewVisible: !karaokeActive ? readScopedMainViewVisibility() : false,
  });
}

function syncPlayback(): void {
  window.clearTimeout(recheck);
  recheck = undefined;
  updateDockFrost();
  const snapshot = AppState.playbackSnapshot;
  if (!snapshot || (document.visibilityState !== "visible" && !AppState.isPictureInPictureOpen)) return;

  runWithScopedMainViewVisibility(() => {
    const karaoke = isKaraokeActive();
    if (!karaoke && !AppState.areLyricsTicking) return;
    const playback = currentPlayback();
    const delay = karaoke ? tickKaraoke(playback) : Infinity;
    tickMainView(playback);
    if (!snapshot.isPlaying) return;
    if (AppState.isIdleTickSuspensionEnabled && !shouldRunMainAnimationLoop()) return;
    const baseInterval = readRendererMode(document) ? LYRICS_HOST_RECHECK_MS : ANIMATION_ENGINE_INTERVAL_MS;
    recheck = window.setTimeout(syncPlayback, Math.min(baseInterval, delay));
  });
}

function syncAnimationFrameLoop(): void {
  if (!hasInitializedLyrics) return;
  syncPlayback();
}

async function requestWakeLock(): Promise<void> {
  if (!("wakeLock" in navigator)) {
    logError("Wake Lock API not supported in this browser.");
    return;
  }

  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => {
      wakeLock = null;
    });
  } catch (err) {
    logError("Wake Lock request failed:", err);
  }
}

function handleVisibilityChange(): void {
  if (document.visibilityState === "visible" && wakeLock === null) {
    requestWakeLock();
  }
}

function initWakeLock(): void {
  requestWakeLock();
  document.addEventListener("visibilitychange", handleVisibilityChange);
}

function cleanupWakeLock(): void {
  if (wakeLock) {
    wakeLock.release();
    wakeLock = null;
  }
  document.removeEventListener("visibilitychange", handleVisibilityChange);
}

type FullscreenCallback = () => void;

const fullscreenEnterCallbacks: FullscreenCallback[] = [];
const fullscreenExitCallbacks: FullscreenCallback[] = [];

function refreshFullscreenThemes() {
  refreshThemeFullscreen();
  refreshInstrumentalFilter();
}

function ensureFullscreenObserver(): void {
  if (fullscreenObserver) return;

  const appLayout = document.querySelector("ytmusic-app-layout");
  if (!appLayout) {
    setTimeout(ensureFullscreenObserver, 1000);
    return;
  }

  let wasFullscreen = appLayout.hasAttribute("player-fullscreened");

  fullscreenObserver = new MutationObserver(() => {
    const isFullscreen = appLayout.hasAttribute("player-fullscreened");

    if (!wasFullscreen && isFullscreen) {
      fullscreenEnterCallbacks.forEach(cb => cb());
      if (readRendererMode(document)) mainView.relayout();
    } else if (wasFullscreen && !isFullscreen) {
      fullscreenExitCallbacks.forEach(cb => cb());
      if (readRendererMode(document)) mainView.relayout();
    }

    refreshFullscreenThemes();
    wasFullscreen = isFullscreen;
  });

  fullscreenObserver.observe(appLayout, { attributes: true, attributeFilter: ["player-fullscreened", "blyrics-dfs"] });
}

export function onFullscreenChange(onEnter: FullscreenCallback, onExit: FullscreenCallback): void {
  fullscreenEnterCallbacks.push(onEnter);
  fullscreenExitCallbacks.push(onExit);
  ensureFullscreenObserver();
}

export function isPlayerFullscreened(): boolean {
  return document.querySelector("ytmusic-app-layout")?.hasAttribute("player-fullscreened") ?? false;
}

export function setupWakeLockForFullscreen(): void {
  onFullscreenChange(
    () => initWakeLock(),
    () => cleanupWakeLock()
  );
}

/**
 * Enables the lyrics tab and prevents it from being disabled by YouTube Music.
 * Sets up a MutationObserver to watch for attribute changes.
 */
export function initOfflineLyricsTab(): () => void {
  return setupOfflineLyricsTab({
    onSelectLyrics: () => {
      invalidateViewVisibilityCache();
      invalidateScrollHostMetrics();
      currentTab = 1;
      getResumeScrollElement().classList.remove("blyrics-hidden");
      if (!isSelectingLyricsTab && !AppState.areLyricsLoaded) {
        logCore(LYRICS_TAB_CLICKED_LOG);
        cleanup();
        renderLoader();
        reloadLyrics();
      } else if (AppState.areLyricsLoaded) {
        AppState.areLyricsTicking = true;
        mainView.renderer?.setHidden(false);
        mainView.relayout();
        syncPlayback();
      }
    },
    onSelectQueue: () => {
      invalidateViewVisibilityCache();
      invalidateScrollHostMetrics();
      currentTab = 0;
      AppState.areLyricsTicking = false;
      mainView.renderer?.setHidden(true);
      getResumeScrollElement().classList.add("blyrics-hidden");
      syncPlayback();
    },
  });
}

export function enableLyricsTab(): void {
  const tabSelector = document.getElementsByClassName(TAB_HEADER_CLASS)[1] as HTMLElement;
  if (!tabSelector) {
    setTimeout(() => {
      enableLyricsTab();
    }, 1000);
    return;
  }

  if (lyricsTabObserver) {
    lyricsTabObserver.disconnect();
  }

  const enable = () => {
    tabSelector.removeAttribute("disabled");
    tabSelector.setAttribute("aria-disabled", "false");
  };
  enable();

  lyricsTabObserver = new MutationObserver(mutations => {
    let ariaSelectedChanged = false;
    for (const mutation of mutations) {
      if (mutation.attributeName === "disabled") {
        enable();
      } else if (mutation.attributeName === "aria-selected") {
        ariaSelectedChanged = true;
      }
    }
    if (ariaSelectedChanged && AppState.isIdleTickSuspensionEnabled) {
      invalidateViewVisibilityCache();
      if (tabSelector.getAttribute("aria-selected") === "true") {
        window.setTimeout(() => {
          if (tabSelector.getAttribute("aria-selected") !== "true") return;
          if (AppState.areLyricsLoaded && !AppState.areLyricsTicking) {
            AppState.areLyricsTicking = true;
            mainView.relayout();
          }
          syncPlayback();
        }, 0);
      } else if (AppState.areLyricsTicking) {
        AppState.areLyricsTicking = false;
        syncPlayback();
      }
    }
  });
  lyricsTabObserver.observe(tabSelector, { attributeFilter: ["disabled", "aria-selected"] });
}

/**
 * Disables the inert attribute on the side panel when entering fullscreen.
 * Ensures lyrics tab remains accessible in fullscreen mode.
 */
export function disableInertWhenFullscreen(): void {
  const panelElem = document.getElementById("side-panel");
  if (!panelElem) {
    setTimeout(() => {
      disableInertWhenFullscreen();
    }, 1000);
    return;
  }

  if (inertObserver) {
    inertObserver.disconnect();
  }

  inertObserver = new MutationObserver(() => {
    onFullScreenDisabled(
      () => {},
      () => {
        panelElem.removeAttribute("inert");
        const tabSelector = document.getElementsByClassName(TAB_HEADER_CLASS)[1] as HTMLElement;
        if (!tabSelector || tabSelector.getAttribute("aria-selected") === "true") return;
        selectLyricsTab(tabSelector);
        currentTab = 1;
        if (AppState.areLyricsLoaded) {
          AppState.areLyricsTicking = true;
          syncPlayback();
        }
      }
    );
  });
  inertObserver.observe(panelElem, { attributeFilter: ["inert"] });
  panelElem.removeAttribute("inert");
}

let currentTab = 0;
let scrollPositions = [0, 0, 0];
let isSelectingLyricsTab = false;

/**
 * Opens the lyrics tab for the extension itself. Its callers load and tick the lyrics on their own,
 * so this must not run what a reader's click on the tab does (see lyricReloader).
 */
function selectLyricsTab(tab: HTMLElement): void {
  isSelectingLyricsTab = true;
  tab.click();
  isSelectingLyricsTab = false;
  getResumeScrollElement().classList.remove("blyrics-hidden");
}

/**
 * Sets up tab click handlers and manages scroll positions between tabs.
 * Handles lyrics reloading when the lyrics tab is clicked.
 */
export function lyricReloader(): void {
  if (hasInitializedLyricReloader) {
    return;
  }

  // The whole tab rather than its label: a click on the padding or from the keyboard lands on the tab.
  const tabs = document.getElementsByClassName(TAB_HEADER_CLASS);

  const [tab1, tab2, tab3] = Array.from(tabs);

  if (tab1 !== undefined && tab2 !== undefined && tab3 !== undefined) {
    hasInitializedLyricReloader = true;

    // In the capture phase, to save the leaving tab's scroll before YouTube Music switches tabs.
    const onReaderClick = (tab: Element, handle: () => void) =>
      tab.addEventListener("click", () => !isSelectingLyricsTab && handle(), { capture: true });

    for (let i = 0; i < tabs.length; i++) {
      onReaderClick(tabs[i], () => {
        invalidateViewVisibilityCache();
        invalidateScrollHostMetrics();
        const tabRenderer = document.querySelector(TAB_RENDERER_SELECTOR) as HTMLElement;
        scrollPositions[currentTab] = tabRenderer.scrollTop;
        tabRenderer.scrollTop = scrollPositions[i];
        setTimeout(() => {
          invalidateScrollHostMetrics();
          tabRenderer.scrollTop = scrollPositions[i];
          // Don't start ticking until we set the height
          const nextTicking = AppState.areLyricsLoaded && i === 1;
          const becameTicking = nextTicking && !AppState.areLyricsTicking;
          AppState.areLyricsTicking = nextTicking;
          if (i === 1) {
            mainView.renderer?.setHidden(false);
            if (becameTicking && AppState.isIdleTickSuspensionEnabled) {
              mainView.relayout();
            }
            syncPlayback();
          }
        }, 0);
        currentTab = i;

        if (i !== 1) {
          AppState.areLyricsTicking = false;
          mainView.renderer?.setHidden(true);
          syncPlayback();
        }
        getResumeScrollElement().classList.toggle("blyrics-hidden", i !== 1);
      });
    }

    onReaderClick(tab2, () => {
      if (!AppState.areLyricsLoaded) {
        logCore(LYRICS_TAB_CLICKED_LOG);
        cleanup();
        renderLoader();
        reloadLyrics();
      }
    });

    onReaderClick(tab1, revealQueueAutoplaySection);
  } else {
    setTimeout(() => lyricReloader(), 1000);
  }
}

let prefetch: {
  videoId: string;
  firstSeen: number;
  next?: VideoMetadata;
  controller?: AbortController;
  artworkWarmed?: boolean;
} | null = null;

export function getPrefetchedNextSong(): VideoMetadata | null {
  return prefetch?.next ?? null;
}

function updatePrefetch(detail: PlayerDetails): void {
  const nextId = getQueueVideoId(detail.nextQueueItem);
  if (prefetch && prefetch.videoId !== nextId) {
    prefetch.controller?.abort();
    prefetch = null;
  }
  if (!nextId || nextId === detail.videoId || !AppState.areLyricsLoaded) return;

  if (!AppState.areLyricsTicking && !isLyricsWantedOffTab() && AppState.lastLoadedVideoId !== detail.videoId) return;
  prefetch ??= { videoId: nextId, firstSeen: performance.now() };

  if (prefetch.controller && (!AppState.isPictureInPictureOpen || prefetch.artworkWarmed)) return;

  const fallback =
    performance.now() - prefetch.firstSeen >= PREFETCH_METADATA_WAIT_MS ? detail.nextQueueItem : undefined;
  const next = getPrefetchSong(nextId, fallback);
  if (!next || !next.artist || next.id === detail.videoId || next.counterpartVideoId === detail.videoId) return;
  prefetch.next = next;

  if (AppState.isPictureInPictureOpen && !prefetch.artworkWarmed) {
    if (AppState.isFastPipArtworkEnabled && AppState.lastVideoId) {
      void preloadFastPipNextArtwork({
        currentVideoId: AppState.lastVideoId,
        prefetchedNext: next,
        getArtworkMetadata,
        isPipOpen: () => AppState.isPictureInPictureOpen,
      });
      prefetch.artworkWarmed = true;
    } else if (next.thumbnail?.url) {
      preloadArtwork(next.thumbnail.url);
      prefetch.artworkWarmed = true;
    }
  }
  if (prefetch.controller) return;
  prefetch.controller = new AbortController();
  preloadHighResThumbnail(next.smallThumbnail);
  void preFetchLyrics(next, prefetch.controller.signal).catch(logError);
}

/**
 * Initializes the main player time event listener.
 * Handles video changes, lyric injection, and player state updates.
 */
export function initializeLyrics(): void {
  if (hasInitializedLyrics) {
    return;
  }
  hasInitializedLyrics = true;

  document.addEventListener("fullscreenchange", refreshFullscreenThemes);
  document.addEventListener("braccato:dynamic-range", event => {
    refreshInstrumentalFilter({ hdr: (event as CustomEvent<{ hdr: boolean }>).detail.hdr });
  });
  document.addEventListener("visibilitychange", () => {
    invalidateViewVisibilityCache();
    mainView.noteVisibilityChange?.();
    syncPlayback();
  });

  registerAnimationLoopSync(syncAnimationFrameLoop);
  syncPlayback();

  // @ts-ignore
  document.addEventListener("blyrics-send-player-time", (event: CustomEvent<PlayerDetails>) => {
    const detail = event.detail;
    if ((AppState.playbackSnapshot?.isPlaying ?? false) !== detail.playing) {
      refreshInstrumentalFilter({ isPlaying: detail.playing });
    }
    AppState.playbackSnapshot = playbackSnapshot(detail);
    updateFullscreenControlsSnapshot(AppState.playbackSnapshot);

    const currentVideoId = detail.videoId;
    const currentVideoDetails = detail.song + " " + detail.artist;

    if (currentVideoId !== AppState.lastVideoId || currentVideoDetails !== AppState.lastVideoDetails) {
      AppState.areLyricsTicking = false;
      syncAnimationFrameLoop();
      // Metadata can lag the actual song change. Stop the old providers immediately.
      if (currentVideoId !== AppState.lastVideoId) AppState.lyricAbortController?.abort("Player changed songs");
      AppState.lastVideoId = currentVideoId;
      AppState.lastVideoDetails = currentVideoDetails;
      resetThumbnailState();
      setThemeArtwork();
      setArtworkTrack();
      if (!detail.song || !detail.artist) {
        logCore("Lyrics switched: Still waiting for metadata ", detail.videoId);
        return;
      }
      logCore(SONG_SWITCHED_LOG, detail.videoId);

      AppState.queueLyricInjection = true;
      AppState.queueSongDetailsInjection = true;
      prefetch?.controller?.abort();
      prefetch = null;

      metadataAbortController?.abort();
      const abortController = new AbortController();
      metadataAbortController = abortController;

      const videoIdAtStart = detail.videoId;
      console.info(`[Image] Song changed to videoId: ${detail.videoId}`);

      const applyArtworkTrack = (
        songMetadata: { title?: string; artist?: string; album?: string; durationMs?: number } | null
      ): void => {
        setArtworkTrack({
          title: songMetadata?.title || detail.song,
          artist: songMetadata?.artist || detail.artist,
          album: songMetadata?.album || "",
          duration: Math.round(songMetadata?.durationMs ? songMetadata.durationMs / 1000 : Number(detail.duration)),
        });
      };

      const tryApplyThumbnail = (smallThumb: ThumbnailElement | null): boolean => {
        if (smallThumb?.url) {
          console.info(`[Image] Using sniffed metadata thumbnail for ${detail.videoId}: ${smallThumb.url}`);
          setThemeArtwork(smallThumb.url);
          addThumbnail(smallThumb);
          return true;
        }
        const nativeUrl = getNativeYtThumbnailUrl();
        const lastThumb = getLastLoadedThumbnail();
        // Check if native DOM URL has actually updated (different from previous song's loaded thumbnail)
        if (nativeUrl && (!lastThumb || nativeUrl !== lastThumb.url)) {
          console.info(`[Image] Using YouTube DOM native thumbnail for ${detail.videoId}: ${nativeUrl}`);
          setThemeArtwork(nativeUrl);
          addThumbnail({ url: nativeUrl, width: 544, height: 544 });
          return true;
        }
        return false;
      };
      // 1. Instant check: if metadata is already available in RAM cache
      getArtworkMetadata(detail.videoId, 1, abortController.signal).then(songMetadata => {
        if (abortController.signal.aborted || AppState.lastVideoId !== videoIdAtStart) return;

        if (songMetadata) {
          applyArtworkTrack(songMetadata);
          if (tryApplyThumbnail(songMetadata.smallThumbnail)) {
            return;
          }
        }

        // 2. Fast path: try applying native DOM thumbnail immediately (if already updated)
        let resolved = tryApplyThumbnail(null);

        // 3. Polling for DOM image update on slow networks (e.g. 3G)
        let pollInterval: ReturnType<typeof setInterval> | null = null;
        if (!resolved) {
          pollInterval = setInterval(() => {
            if (AppState.lastVideoId !== videoIdAtStart || abortController.signal.aborted) {
              if (pollInterval) clearInterval(pollInterval);
              return;
            }
            if (tryApplyThumbnail(null)) {
              resolved = true;
              if (pollInterval) clearInterval(pollInterval);
            }
          }, 100);
        }

        // 4. Poll getArtworkMetadata in background (up to 10s for slow network)
        getArtworkMetadata(detail.videoId, 500, abortController.signal).then(delayedMetadata => {
          if (pollInterval) clearInterval(pollInterval);
          if (abortController.signal.aborted || AppState.lastVideoId !== videoIdAtStart) return;

          applyArtworkTrack(delayedMetadata);
          if (!tryApplyThumbnail(delayedMetadata?.smallThumbnail || null) && !resolved) {
            console.warn(`[Image] Failed to resolve any new thumbnail for ${detail.videoId}, falling back to showYtThumbnail`);
            setThemeArtwork(showYtThumbnail());
          }
        });
      });
    }

    updatePrefetch(detail);

    if (AppState.queueSongDetailsInjection && detail.song && detail.artist && document.getElementById("main-panel")) {
      AppState.queueSongDetailsInjection = false;
      injectSongAttributes(detail.song, detail.artist);
      void getSongAlbum(detail.videoId).then(album => {
        if (album && document.getElementById("blyrics-title")?.textContent === detail.song) {
          updateSongAlbum(detail.song, album);
        }
      });
    }

    if (AppState.lyricInjectionFailed && !isLyricsWantedOffTab()) {
      const tabSelector = document.getElementsByClassName(TAB_HEADER_CLASS)[1];
      if (tabSelector && tabSelector.getAttribute("aria-selected") !== "true") {
        return; // wait to resolve until tab is visible
      }
    }

    if (AppState.queueLyricInjection || AppState.lyricInjectionFailed) {
      const tabSelector = document.getElementsByClassName(TAB_HEADER_CLASS)[1] as HTMLElement;
      if (tabSelector) {
        AppState.queueLyricInjection = false;
        AppState.lyricInjectionFailed = false;
        if (tabSelector.getAttribute("aria-selected") !== "true") {
          onAutoSwitchEnabled(() => {
            selectLyricsTab(tabSelector);
            logCore(AUTO_SWITCH_ENABLED_LOG);
          });
        }
        handleModifications(detail);
      }
    }

    syncPlayback();
  });
}

/**
 * Handles scroll events on the tab renderer.
 * Manages autoscroll pause/resume functionality.
 */
export function scrollEventHandler(this: HTMLElement): void {
  updateDockFrost();
  const tabSelector = AppState.lyricData?.tabSelector;
  if (!tabSelector || tabSelector.getAttribute("aria-selected") !== "true" || !AppState.areLyricsTicking) {
    return;
  }
  if (isSongChangeReset(this.scrollTop, window.location.search, AppState.lastVideoId)) return;

  mainView.noteUserScroll();
}

/**
 * Sets up a keyboard handler to intercept 'f' key presses on non-player pages.
 * When pressed, navigates to the player page first, then triggers fullscreen.
 * This ensures Better Lyrics can display properly in fullscreen mode.
 * Also sets up a listener to return to the previous view when exiting fullscreen.
 */
export function setupHomepageFullscreenHandler(): void {
  if (hasInitializedHomepageFullscreen) {
    return;
  }
  hasInitializedHomepageFullscreen = true;

  document.addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (event.key !== "f" && event.key !== "F") {
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }

      const target = event.target as HTMLElement;
      const isTypingInInput = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;

      if (isTypingInInput) {
        return;
      }

      interceptFullscreenAction(event);
    },
    { capture: true }
  );

  setupFullscreenExitListener();
  setupMiniplayerFullscreenHandler();
}

function interceptFullscreenAction(event: Event): void {
  if (isPlayerPageOpen()) {
    return;
  }

  if (!AppState.lastVideoId) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();

  if (event instanceof KeyboardEvent) {
    event.stopImmediatePropagation();
  }

  if (isNavigating()) {
    return;
  }

  openPlayerPageForFullscreen().then(() => {
    triggerFullscreen();
  });
}

function setupFullscreenExitListener(): void {
  const appLayout = document.querySelector("ytmusic-app-layout");
  if (!appLayout) {
    setTimeout(setupFullscreenExitListener, 1000);
    return;
  }

  if (fullscreenExitObserver) {
    fullscreenExitObserver.disconnect();
  }

  let wasFullscreen = false;

  fullscreenExitObserver = new MutationObserver(() => {
    const currentState = appLayout.getAttribute("player-ui-state");
    const isFullscreen = currentState === "FULLSCREEN";

    if (wasFullscreen && !isFullscreen) {
      closePlayerPageIfOpenedForFullscreen();
    }

    wasFullscreen = isFullscreen;
  });

  fullscreenExitObserver.observe(appLayout, { attributes: true, attributeFilter: ["player-ui-state"] });
}

function triggerFullscreen(): void {
  const fullscreenButton = document.querySelector(FULLSCREEN_BUTTON_SELECTOR) as HTMLElement;

  if (fullscreenButton) {
    fullscreenButton.click();
  } else {
    const keyEvent = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      keyCode: 70,
      which: 70,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(keyEvent);
  }
}

function setupMiniplayerFullscreenHandler(): void {
  const fullscreenButton = document.querySelector("#song-media-window .fullscreen-button") as HTMLElement;
  if (!fullscreenButton) {
    setTimeout(setupMiniplayerFullscreenHandler, 1000);
    return;
  }

  fullscreenButton.addEventListener("click", interceptFullscreenAction, { capture: true });
}

export function setupAltHoverHandler(): void {
  if (hasInitializedAltHover) {
    return;
  }
  hasInitializedAltHover = true;

  const updateAltState = (isAltPressed: boolean) => {
    const lyricsWrapper = document.getElementById(LYRICS_WRAPPER_ID);
    if (!lyricsWrapper) return;

    if (isAltPressed) {
      lyricsWrapper.setAttribute("blyrics-alt-hover", "");
    } else {
      lyricsWrapper.removeAttribute("blyrics-alt-hover");
    }
  };

  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Alt") {
      updateAltState(true);
    }

    if (e.altKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
      const tabSelector = document.getElementsByClassName(TAB_HEADER_CLASS)[1];
      const isLyricsTabActive = tabSelector?.getAttribute("aria-selected") === "true";
      const isFullscreen = document.querySelector("ytmusic-app-layout")?.hasAttribute("player-fullscreened");
      if ((isLyricsTabActive || isFullscreen) && AppState.isDockOffsetEnabled) {
        const step = e.shiftKey ? OFFSET_STEP_LARGE : OFFSET_STEP;
        adjustLyricOffset(e.code === "BracketLeft" ? -step : step);
        wakeDockIdle();
        e.preventDefault();
      }
    }
  });

  document.addEventListener("keyup", (e: KeyboardEvent) => {
    if (e.key === "Alt") {
      updateAltState(false);
    }
  });

  window.addEventListener("blur", () => {
    updateAltState(false);
  });
}

export function setUpVideoModeListener(): void {
  const playerPage = document.querySelector("#player-page");
  if (!playerPage) {
    setTimeout(setUpVideoModeListener, 1000);
    return;
  }

  videoModeObserver?.disconnect();
  let wasVideo = playerPage.hasAttribute("video-mode");

  const syncVideoMode = () => {
    const isVideo = playerPage.hasAttribute("video-mode");
    playerPage.toggleAttribute("blyrics-video-mode", isVideo);
    document.querySelector("ytmusic-app-layout")?.toggleAttribute("blyrics-video-mode", isVideo);
    syncKaraoke();
    if (wasVideo && !isVideo) refitPlayerPanel();
    wasVideo = isVideo;
  };

  videoModeObserver = new MutationObserver(mutations => {
    let videoModeChanged = false;
    let playerUiStateChanged = false;
    for (const mutation of mutations) {
      if (mutation.attributeName === "video-mode") videoModeChanged = true;
      else if (mutation.attributeName === "player-ui-state") playerUiStateChanged = true;
    }
    if (videoModeChanged) syncVideoMode();
    if (playerUiStateChanged && AppState.isIdleTickSuspensionEnabled) {
      invalidateViewVisibilityCache();
      syncPlayback();
    }
  });
  videoModeObserver.observe(playerPage, { attributes: true, attributeFilter: ["video-mode", "player-ui-state"] });
  syncVideoMode();
  logCore("Set up video mode observer");
}

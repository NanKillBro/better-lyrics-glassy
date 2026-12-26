import { CUSTOM_THEME_STYLE_ID } from "@braccato/core/constants";
import { FOOTER_CLASS, LYRICS_HOST_RECHECK_MS, PLAYBACK_WAKE_LEAD_MS, PLAYER_TIME_EVENT } from "@constants";
import { FOOTER_EMPTY_ATTR } from "@modules/settings/footerSettings";
import {
  applyInstrumentalStyleAttribute,
  INSTRUMENTAL_STYLE_ATTR,
  readInstrumentalStyle,
} from "@modules/settings/instrumentalStyle";
import {
  AUTO_HIDE_INSTRUMENTAL_BG_ATTR,
  initActiveReveal,
  refreshActiveRevealInstrumental,
  syncActiveReveal,
} from "@modules/ui/activeReveal";
import {
  readRendererMode,
  registerPipBaseProperties,
  syncPipRendererMode,
  WEBGL_LYRICS_ATTR,
} from "@modules/ui/rendererMode";
import { translateContributorCreditLabels } from "@modules/lyrics/contributorCredit";
import type { PlayerDetails } from "@core/appState";
import { applyLyricDecorations } from "@modules/lyrics/lyricDecorations";
import type { Lyric } from "@braccato/core";
import { createLyricsView, type LyricsView } from "@modules/ui/lyricsRenderer";
import { setVideoQualityBoost } from "@modules/settings/videoQuality";
import { shouldShowWindowStage } from "@modules/karaoke/gate";
import { createKaraokeStage, type KaraokeStage } from "@modules/karaoke/stage";
import { lyricTime } from "@modules/ui/playerControls/playhead";
import { getPlayerVideo, isAdPlaying, isVideoModeShown } from "@modules/ui/playerControls/playerBarControls";
import {
  onLyrics,
  onLyricsSynced,
  type PictureInPictureLyricsPayload,
  type PictureInPictureLyricsSynced,
} from "@modules/ui/pictureInPicture/bridge";
import { PictureInPictureController } from "@modules/ui/pictureInPicture/controller";
import { PictureInPictureLyricsView } from "@modules/ui/pictureInPicture/lyricsView";
import { createPictureInPictureLyricsHost } from "@modules/ui/pictureInPicture/pipLyricsHost";
import type { PictureInPictureHostEnvironment } from "@modules/ui/pictureInPicture/types";
import { createVideoMirror, type VideoMirror } from "@modules/ui/pictureInPicture/videoMirror";
import {
  expectsSyncedLyrics,
  fitWindowSize,
  formatWindowFrame,
  measureWindowFrame,
  parseWindowFrame,
  type WindowSize,
  withWindowFrame,
} from "@modules/ui/pictureInPicture/windowSize";

const PIP_OPEN_ATTRIBUTE = "blyrics-pip-open";
const PIP_VISIBLE_ATTRIBUTE = "blyrics-pip-visible";
const FOOTER_SOURCE_LINK_ID = "betterLyricsFooterLink";
const STYLESHEET_REVEAL_TIMEOUT_MS = 1000;
const WINDOW_FRAME_STORAGE_KEY = "blyrics-pip-window-frame";
const NO_WINDOW_FRAME: WindowSize = { width: 0, height: 0 };
const WINDOW_FRAME_SETTLE_MS = 1000;

// Lines cross the bridge as JSON, so the array is new every time and only its contents can say
// whether the song changed. Start time and text are enough: nothing else about a line moves without
// one of them moving too.
function hasSameLines(left: readonly Lyric[] | null, right: readonly Lyric[] | null): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every(
    (line, index) => line.startTimeMs === right[index].startTimeMs && line.words === right[index].words
  );
}

function hasTimedLyrics(payload: PictureInPictureLyricsPayload | null): boolean {
  return payload !== null && !payload.noLyrics && payload.syncType !== "none" && (payload.lyrics?.length ?? 0) > 0;
}

function suitsStage(payload: PictureInPictureLyricsPayload | null): boolean {
  return hasTimedLyrics(payload) || payload?.noLyrics === true;
}

function hasSameNames(left: readonly string[] = [], right: readonly string[] = []): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

const stylesheetSettlements = new WeakMap<HTMLLinkElement, Promise<void>>();

function whenStylesheetSettled(link: HTMLLinkElement): Promise<void> {
  if (link.sheet) return Promise.resolve();
  let settlement = stylesheetSettlements.get(link);
  if (!settlement) {
    settlement = new Promise(resolve => {
      const finish = (): void => {
        link.removeEventListener("load", finish);
        link.removeEventListener("error", finish);
        resolve();
      };
      link.addEventListener("load", finish, { once: true });
      link.addEventListener("error", finish, { once: true });
    });
    stylesheetSettlements.set(link, settlement);
  }
  return settlement;
}

async function revealWhenStyled(pipWindow: Window, onStyled: () => void): Promise<void> {
  const links = Array.from(pipWindow.document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
  const timeout = new Promise<void>(resolve => pipWindow.setTimeout(resolve, STYLESHEET_REVEAL_TIMEOUT_MS));
  let revealedBeforeStyles = false;
  const styled = Promise.all(
    links.map(async link => {
      await whenStylesheetSettled(link);
      if (revealedBeforeStyles) onStyled();
    })
  );
  const isStyled = await Promise.race([styled.then(() => true), timeout.then(() => false)]);
  pipWindow.document.documentElement.style.removeProperty("visibility");
  onStyled();
  revealedBeforeStyles = !isStyled;
  if (!isStyled) await styled;
}

/**
 * Copies the side panel's attribution into the floating document, keeping only the container the
 * source link sits in. Cloned rather than rebuilt: `addFooter` is host chrome the page world cannot
 * run, and a hand built stand-in would drift from the real footer the first time it changes. Nothing
 * in the copy is wired to anything, so every focusable comes out of the tab order.
 */
function importSourceFooter(source: Element, targetDocument: Document): HTMLElement | null {
  const footer = targetDocument.importNode(source, true) as HTMLElement;
  const sourceContainer = footer.querySelector(`#${FOOTER_SOURCE_LINK_ID}`)?.closest(`.${FOOTER_CLASS}__container`);
  if (!sourceContainer) return null;

  footer.removeAttribute(FOOTER_EMPTY_ATTR);
  footer.replaceChildren(sourceContainer);
  for (const focusable of footer.querySelectorAll("a, button, [tabindex]")) {
    focusable.setAttribute("tabindex", "-1");
  }
  return footer;
}

// Everything here touches only the page document and the Picture-in-Picture document, so it runs
// unchanged in either world. Extension APIs and the ISOLATED module singletons arrive through the
// environment, which is the only thing that differs between the two callers.
export function createPictureInPictureHost(
  environment: PictureInPictureHostEnvironment
): PictureInPictureController<Window> {
  let activeView: PictureInPictureLyricsView | null = null;
  let activeRenderer: LyricsView | null = null;
  let activeStage: KaraokeStage | null = null;
  let pendingStage: PictureInPictureLyricsPayload | null = null;
  let isStageShown = false;
  let isRescrollPending = false;
  let activeMirror: VideoMirror | null = null;
  let activeWindow: Window | null = null;
  let rendererStylesReady = false;
  let lyricsPayload: PictureInPictureLyricsPayload | null = null;
  let builtLines: readonly Lyric[] | null = null;
  let builtSongwriters: readonly string[] | undefined;
  let clonedFooterSource: Element | null = null;
  let buildCount = 0;
  let syncFrame: number | null = null;
  let rootAttrObserver: MutationObserver | null = null;
  let appliedTheme: PictureInPictureLyricsPayload["theme"] | undefined;
  let recheck: number | undefined;
  let syncedLyricsFlag: PictureInPictureLyricsSynced | null = null;
  let playerVideoId: string | null = null;
  let windowFrame = readStoredWindowFrame();
  let requestedSize: WindowSize | null = null;

  function contentWindowSize(syncedLyrics: boolean): WindowSize {
    const video = getPlayerVideo(document);
    return fitWindowSize({
      layout: environment.windowLayout(),
      videoEnabled: environment.videoEnabled() !== false,
      videoMode: isVideoModeShown(document),
      adPlaying: isAdPlaying(document),
      videoWidth: video?.videoWidth ?? 0,
      videoHeight: video?.videoHeight ?? 0,
      karaokeEnabled: environment.karaokeEnabled() !== false,
      syncedLyrics,
    });
  }

  function openingWindowSize(): WindowSize {
    return contentWindowSize(
      expectsSyncedLyrics({
        flag: syncedLyricsFlag,
        currentVideoId: playerVideoId,
        karaokeEnabled: environment.karaokeEnabled() !== false,
        videoMode: isVideoModeShown(document),
      })
    );
  }

  const liveWindowSize = (): WindowSize => contentWindowSize(suitsStage(lyricsPayload));

  // -- Window frame --------------------------------------------

  function readStoredWindowFrame(): WindowSize {
    try {
      return parseWindowFrame(window.localStorage.getItem(WINDOW_FRAME_STORAGE_KEY)) ?? NO_WINDOW_FRAME;
    } catch (error) {
      environment.view.log("floating window frame could not be read", error);
      return NO_WINDOW_FRAME;
    }
  }

  function requestWindowSize(): WindowSize {
    requestedSize = withWindowFrame(openingWindowSize(), windowFrame);
    return requestedSize;
  }

  function storeWindowFrame(frame: WindowSize): void {
    windowFrame = frame;
    try {
      window.localStorage.setItem(WINDOW_FRAME_STORAGE_KEY, formatWindowFrame(frame));
    } catch (error) {
      environment.view.log("floating window frame could not be stored", error);
    }
  }

  function learnWindowFrame(pipWindow: Window): void {
    if (!requestedSize) return;
    const requested: WindowSize = requestedSize;
    requestedSize = null;

    const deadline = pipWindow.performance.now() + WINDOW_FRAME_SETTLE_MS;
    let frameRequest: number | null = null;
    const stop = (): void => {
      pipWindow.removeEventListener("resize", check);
      if (frameRequest !== null) pipWindow.cancelAnimationFrame(frameRequest);
      frameRequest = null;
    };
    function check(): void {
      if (activeWindow !== pipWindow) {
        stop();
        return;
      }
      const frame = measureWindowFrame(
        requested,
        { width: pipWindow.innerWidth, height: pipWindow.innerHeight },
        { width: pipWindow.screen.availWidth, height: pipWindow.screen.availHeight }
      );
      if (frame && (frame.width > 0 || frame.height > 0)) {
        stop();
        storeWindowFrame(frame);
        return;
      }
      if (pipWindow.performance.now() >= deadline) {
        stop();
        return;
      }
      if (frameRequest !== null) pipWindow.cancelAnimationFrame(frameRequest);
      frameRequest = pipWindow.requestAnimationFrame(check);
    }
    pipWindow.addEventListener("resize", check);
    frameRequest = pipWindow.requestAnimationFrame(check);
  }

  function setQualityBoost(next: boolean): void {
    setVideoQualityBoost("pip", next);
  }

  const DISABLE_STYLIZED_ANIMATIONS_ATTR = "blyrics-disable-stylized-animations";
  const LEGACY_PIP_TICK_INTERVAL_MS = 20;

  function stopRootAttrMirror(): void {
    rootAttrObserver?.disconnect();
    rootAttrObserver = null;
  }

  function syncTheme() {
    const theme = lyricsPayload?.theme;
    if (!activeRenderer || !activeWindow || !theme) return false;
    let changed = theme.css !== appliedTheme?.css || theme.stylized !== appliedTheme?.stylized;
    for (const name of ["primary", "secondary", "dominant", "brightness"]) {
      const key = `--blyrics-album-${name}`;
      const value = theme.albumColors?.[key];
      if (value === appliedTheme?.albumColors?.[key]) continue;
      activeWindow.document.documentElement.style.setProperty(key, value ?? "");
      changed = true;
    }
    if (!changed) return false;
    const rebuild = activeRenderer.applyProgram(theme);
    activeStage?.setTheme(theme);
    activeView?.syncStageTextScale();
    appliedTheme = theme;
    return rebuild;
  }

  function mirrorRootAttrs(pipWindow: Window, renderer: LyricsView): void {
    stopRootAttrMirror();
    const syncRootAttrs = (): void => {
      const modeSync = syncPipRendererMode(
        pipWindow,
        document,
        environment.lyricsStylesheetUrl(),
        CUSTOM_THEME_STYLE_ID
      );
      const disabledStylized = document.documentElement.hasAttribute(DISABLE_STYLIZED_ANIMATIONS_ATTR);
      pipWindow.document.documentElement.toggleAttribute(DISABLE_STYLIZED_ANIMATIONS_ATTR, disabledStylized);
      const enabled = document.documentElement.hasAttribute(AUTO_HIDE_INSTRUMENTAL_BG_ATTR);
      const autoHideChanged =
        pipWindow.document.documentElement.hasAttribute(AUTO_HIDE_INSTRUMENTAL_BG_ATTR) !== enabled;
      pipWindow.document.documentElement.toggleAttribute(AUTO_HIDE_INSTRUMENTAL_BG_ATTR, enabled);
      const nextStyle = readInstrumentalStyle(document);
      const styleChanged = readInstrumentalStyle(pipWindow.document) !== nextStyle;
      applyInstrumentalStyleAttribute(pipWindow.document, nextStyle);
      if (modeSync.changed) {
        appliedTheme = undefined;
        syncTheme();
        if (modeSync.settled) {
          void modeSync.settled.then(() => {
            if (activeWindow === pipWindow) buildLyrics();
          });
        } else {
          buildLyrics();
        }
        return;
      }
      if (styleChanged) {
        renderer.refreshInstrumentalStyle?.();
        activeStage?.refreshInstrumentalStyle?.();
      }
      if (autoHideChanged) {
        syncActiveReveal(renderer);
      } else if (styleChanged) {
        refreshActiveRevealInstrumental(renderer);
      }
      if (autoHideChanged || styleChanged) {
        tickLyrics(false);
      }
    };
    syncRootAttrs();
    rootAttrObserver = new MutationObserver(syncRootAttrs);
    rootAttrObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        WEBGL_LYRICS_ATTR,
        AUTO_HIDE_INSTRUMENTAL_BG_ATTR,
        INSTRUMENTAL_STYLE_ATTR,
        DISABLE_STYLIZED_ANIMATIONS_ATTR,
      ],
    });
  }

  function injectLyricStyles(pipWindow: Window): void {
    const link = pipWindow.document.createElement("link");
    link.rel = "stylesheet";
    link.href = environment.lyricsStylesheetUrl();
    void whenStylesheetSettled(link);
    pipWindow.document.head.appendChild(link);
    syncPipRendererMode(pipWindow, document, environment.lyricsStylesheetUrl(), CUSTOM_THEME_STYLE_ID);
  }

  function applySettings(view: PictureInPictureLyricsView): void {
    view.setTransition(environment.artworkTransition());
    view.setTextTransition(environment.textTransition());
    view.setMarqueeEnabled(environment.marqueeEnabled());
    view.setProgressBarEnabled(environment.progressBarEnabled());
  }

  // -- Lyrics --------------------------------------------

  /**
   * Builds the window's own lyrics DOM from the lines that crossed the bridge.
   */
  function buildLyrics(animate = false): void {
    const view = activeView;
    const renderer = activeRenderer;
    if (!view || !renderer || !rendererStylesReady) return;

    const lines = lyricsPayload?.lyrics ?? null;
    builtLines = lines;
    builtSongwriters = lyricsPayload?.songwriters;
    const build = ++buildCount;

    const showLoader = (transition = false): void => {
      view.showSearching(transition);
      renderer.clear();
      pendingStage = null;
      activeStage?.clear();
    };
    if (!lines || lines.length === 0) {
      clonedFooterSource = null;
      if (!animate || !view.holdLyrics(() => showLoader(animate))) showLoader(animate);
      return;
    }

    const videoId = view.videoId;
    const mount = view.prepareLyricsMount(animate);
    const mountLyrics = (): void => {
      if (build !== buildCount || activeView !== view) return;
      if (videoId !== null && view.videoId !== videoId) {
        builtLines = null;
        showLoader();
        return;
      }
      // The container the copy hung off is about to go, so the next sync makes a fresh one.
      const payload = lyricsPayload;
      clonedFooterSource = null;
      renderer.setLyrics([...lines], {
        mount,
        loaderVisible: false,
        noLyrics: payload?.noLyrics === true,
        language: payload?.language,
        songwriters: payload?.songwriters,
      });
      prepareStage(payload);
      applyDecorations();
      syncSourceFooter();
      // The decorations and the footer both land after the build measured itself, and both add height.
      activeRenderer?.relayout();
      requestSync();
      if (animate) {
        tickLyrics(false);
        view.revealLyrics(renderer.container);
      }
    };

    if (animate) view.afterNextFrame(mountLyrics);
    else mountLyrics();
  }

  function prepareStage(payload: PictureInPictureLyricsPayload | null): void {
    pendingStage = hasTimedLyrics(payload) ? payload : null;
    if (
      pendingStage &&
      (isStageShown ||
        (environment.karaokeEnabled() !== false && environment.videoEnabled() !== false && isVideoModeShown(document)))
    ) {
      buildStage();
    } else {
      activeStage?.clear();
    }
  }

  function buildStage(): void {
    const stage = activeStage;
    const payload = pendingStage;
    if (!stage || !payload?.lyrics) return;
    pendingStage = null;
    stage.build({
      lyrics: [...payload.lyrics],
      language: payload.language,
      songwriters: payload.songwriters,
      contributors: payload.contributors,
      title: payload.title,
      artist: payload.artist,
      providerKey: payload.providerKey,
    });
    stage.setVisible(isStageShown, relayoutStage);
  }

  function revealPendingStage(): void {
    const payload = pendingStage;
    if (!payload) return;
    buildStage();
    if (payload.decorations) activeStage?.applyDecorations(payload.decorations, () => tickLyrics(false));
  }

  function relayoutStage(): void {
    activeStage?.relayout();
  }

  function syncStageVisibility(view: PictureInPictureLyricsView): void {
    const shown = shouldShowWindowStage({
      enabled: environment.karaokeEnabled() !== false,
      videoState: activeMirror?.state ?? "off",
      synced: suitsStage(lyricsPayload),
    });
    if (shown === isStageShown) return;
    isStageShown = shown;
    if (!shown) isRescrollPending = true;
    view.setStageActive(shown);
    if (shown) revealPendingStage();
    activeStage?.setVisible(shown, relayoutStage);
  }

  /**
   * @returns Whether the lyrics changed height and want measuring again
   */
  function syncSourceFooter(): boolean {
    const container = activeRenderer?.container;
    if (!container || clonedFooterSource?.isConnected) return false;

    const source = document.querySelector<HTMLElement>(`.${FOOTER_CLASS}`);
    if (source === clonedFooterSource) return false;
    clonedFooterSource = source;

    const previous = container.querySelector(`.${FOOTER_CLASS}`);
    previous?.remove();
    if (!source) return previous !== null;

    const footer = importSourceFooter(source, container.ownerDocument);
    if (footer) container.appendChild(footer);
    return true;
  }

  /**
   * Run after every build rather than only when the payload changes, because a theme change rebuilds
   * the lyrics from scratch and would otherwise drop them.
   */
  function applyDecorations(): void {
    const decorations = lyricsPayload?.decorations;
    if (!activeRenderer || !decorations) return;
    applyLyricDecorations(activeRenderer, decorations);
    if (!pendingStage && hasTimedLyrics(lyricsPayload))
      activeStage?.applyDecorations(decorations, () => tickLyrics(false));
  }

  function tickLyrics(smoothScroll = true): number {
    const view = activeView;
    const renderer = activeRenderer;
    if (!view || !renderer) return Infinity;
    applySettings(view);
    activeMirror?.refresh();
    let countdownDelay = Infinity;
    if (activeMirror?.state === "ad") {
      const remaining = activeMirror.adRemainingS();
      view.setIntermission(remaining);
      const playback = view.playbackSnapshot;
      if (remaining !== null && remaining > 0 && playback?.isPlaying && playback.playbackRate > 0) {
        const untilChange = remaining - (Math.ceil(remaining) - 1);
        countdownDelay = Math.max(0, (1000 * untilChange) / playback.playbackRate - PLAYBACK_WAKE_LEAD_MS);
      }
    }
    syncStageVisibility(view);

    const payload = lyricsPayload;
    const snapshot = view.playbackSnapshot;
    if (!payload?.lyrics || !snapshot) return countdownDelay;

    const wallTime = Date.now();
    const currentTime = lyricTime(snapshot, wallTime);
    // A reload reports zero before it reports the real time, and taking that at face value throws
    // the window to the first line and back. The side panel's driver drops the same frames.
    if (currentTime === 0 && wallTime < payload.suppressZeroTimeUntil) return countdownDelay;

    const tickOptions = {
      eventCreationTime: wallTime,
      isPlaying: snapshot.isPlaying,
      playbackRate: snapshot.playbackRate,
      smoothScroll,
      globalLyricOffset: payload.globalLyricOffset,
      lyricOffset: payload.lyricOffset,
      richsyncOffsetTrim: payload.richsyncOffsetTrim,
      lineOffsetTrim: payload.lineOffsetTrim,
      passiveScrollEnabled: payload.passiveScrollEnabled,
    };
    if (!rendererStylesReady) return countdownDelay;
    const delay = isStageShown && activeStage ? activeStage.tick(currentTime, tickOptions) : Infinity;
    if (isRescrollPending) {
      isRescrollPending = false;
      activeRenderer?.relayout();
      tickOptions.smoothScroll = false;
    }
    renderer.tick(currentTime, tickOptions);
    return Math.min(delay, countdownDelay);
  }

  function requestSync(): void {
    const win = activeWindow;
    if (!win || syncFrame !== null) return;
    win.clearTimeout(recheck);
    recheck = undefined;
    syncFrame = win.requestAnimationFrame(() => {
      if (win !== activeWindow) return;
      syncFrame = null;
      let delay = Infinity;
      try {
        if (syncSourceFooter()) activeRenderer?.relayout();
        delay = tickLyrics();
      } catch (error) {
        environment.reportFailure("Document Picture-in-Picture sync failed", error);
      }
      if (win !== activeWindow || syncFrame !== null) return;
      const baseInterval = readRendererMode(win.document) ? LYRICS_HOST_RECHECK_MS : LEGACY_PIP_TICK_INTERVAL_MS;
      if (delay <= 0) requestSync();
      else recheck = win.setTimeout(requestSync, Math.min(baseInterval, delay));
    });
  }

  const unsubscribeLyricsSynced = onLyricsSynced(flag => {
    syncedLyricsFlag = flag;
  });

  const trackPlayerVideo = (event: Event): void => {
    const videoId = (event as CustomEvent<PlayerDetails | null>).detail?.videoId;
    if (videoId) playerVideoId = videoId;
  };
  document.addEventListener(PLAYER_TIME_EVENT, trackPlayerVideo);

  const unsubscribeLyrics = onLyrics(payload => {
    lyricsPayload = payload;
    requestSync();
    if (
      syncTheme() ||
      !hasSameLines(builtLines, payload.lyrics) ||
      !hasSameNames(builtSongwriters, payload.songwriters)
    ) {
      buildLyrics(activeView?.isSwitchingMode !== true);
      return;
    }
    activeRenderer?.setLanguage(payload.language);
    if (pendingStage) pendingStage = hasTimedLyrics(payload) ? payload : null;
    else activeStage?.setLanguage(payload.language);
    // A translation or romanization batch lands on the same lines, so nothing above rebuilds and
    // the new text has to be hung off the DOM that is already up. The lines grow, so re-measure.
    applyDecorations();
    activeRenderer?.relayout();
  });

  function syncWindowVisibility(): void {
    if (!activeWindow) return;
    document.documentElement.toggleAttribute(PIP_VISIBLE_ATTRIBUTE, !activeWindow.document.hidden);
    activeMirror?.refresh();
  }

  function renderLoadingShell(pipWindow: Window): void {
    activeWindow = pipWindow;
    rendererStylesReady = false;
    learnWindowFrame(pipWindow);
    pipWindow.document.documentElement.style.visibility = "hidden";
    document.documentElement.setAttribute(PIP_OPEN_ATTRIBUTE, "");
    pipWindow.document.addEventListener("visibilitychange", syncWindowVisibility);
    syncWindowVisibility();
    environment.onOpened();
    pipWindow.document.title = environment.windowTitle();
    registerPipBaseProperties(pipWindow);
    injectLyricStyles(pipWindow);
    activeView = new PictureInPictureLyricsView(pipWindow, document, environment.view, liveWindowSize);
    const view = activeView;
    activeMirror = createVideoMirror({
      sourceDocument: document,
      isEnabled: () => !pipWindow.document.hidden && environment.videoEnabled() !== false,
      onChange: (state, track) => {
        view.setVideo(state, track);
        requestSync();
      },
      onModeFlip: expectsVideo => {
        view.noteModeFlip(expectsVideo);
        if (expectsVideo && environment.karaokeEnabled() !== false) revealPendingStage();
      },
      onQualityBoost: setQualityBoost,
      get log() {
        return environment.view.log;
      },
    });
    const mirror = activeMirror;
    view.onVideoStall(() => mirror.recapture());
    view.onStageTextScaleChange(relayoutStage);
    pipWindow.document.fonts.addEventListener("loadingdone", relayoutStage);
    activeStage = createKaraokeStage({
      doc: pipWindow.document,
      win: pipWindow,
      stageScale: () => view.stageScale,
      overlay: {
        doc: pipWindow.document,
        mountParent: view.stageParent,
        writtenByLabel: environment.view.translate("lyrics_writtenBy"),
        bar: view.stageBar,
        onCardChange: (card, heightPx) => view.setStageCard(card, heightPx),
      },
      contributorLabels: translateContributorCreditLabels(key => environment.view.translate(key)),
      isVisible: () => isStageShown,
      isAdPlaying: () => isAdPlaying(document),
      get log() {
        return environment.view.log;
      },
    });
    activeRenderer = createLyricsView({
      document: pipWindow.document,
      window: pipWindow,
      pip: true,
      creditsLabel: environment.view.translate("lyrics_writtenBy"),
      host: createPictureInPictureLyricsHost(activeView, environment.view, () => isStageShown),
    });
    initActiveReveal(activeRenderer, {
      document: pipWindow.document,
      isViewVisible: () => !isStageShown,
      getScrollElement: () => activeView?.scrollElement ?? null,
    });
    mirrorRootAttrs(pipWindow, activeRenderer);
    syncTheme();
    applySettings(activeView);
    document.addEventListener(PLAYER_TIME_EVENT, requestSync);
    requestSync();
  }

  // A closed window's pagehide can arrive after its successor opened; only the owner may tear down.
  function teardownWindow(pipWindow: Window): void {
    if (activeWindow !== pipWindow) return;
    pipWindow.document.removeEventListener("visibilitychange", syncWindowVisibility);
    document.documentElement.removeAttribute(PIP_VISIBLE_ATTRIBUTE);
    document.documentElement.removeAttribute(PIP_OPEN_ATTRIBUTE);
    environment.onClosed();
    document.removeEventListener(PLAYER_TIME_EVENT, requestSync);
    stopRootAttrMirror();
    if (syncFrame !== null) pipWindow.cancelAnimationFrame(syncFrame);
    pipWindow.clearTimeout(recheck);
    recheck = undefined;
    syncFrame = null;
    appliedTheme = undefined;
    activeMirror?.destroy();
    activeMirror = null;
    setQualityBoost(false);
    activeStage?.destroy();
    activeStage = null;
    pendingStage = null;
    isStageShown = false;
    isRescrollPending = false;
    activeRenderer?.destroy();
    activeRenderer = null;
    activeView = null;
    lyricsPayload = null;
    builtLines = null;
    builtSongwriters = undefined;
    clonedFooterSource = null;
    activeWindow = null;
    rendererStylesReady = false;
  }

  return new PictureInPictureController<Window>({
    host: window,
    windowSize: requestWindowSize,
    loadStylesheet: environment.loadStylesheet,
    renderLoadingShell,
    injectStylesheet: async (pipWindow, stylesheet) => {
      await environment.injectStylesheet(pipWindow, stylesheet);
      if (activeWindow !== pipWindow) return;
      await revealWhenStyled(pipWindow, () => {
        if (activeWindow !== pipWindow) return;
        const renderer = activeRenderer;
        if (!renderer) return;
        appliedTheme = undefined;
        syncTheme();
        rendererStylesReady = true;
        buildLyrics();
        activeView?.syncStageTextScale();
        activeRenderer?.relayout();
        tickLyrics(false);
      });
    },
    closeWindow: pipWindow => {
      teardownWindow(pipWindow);
      pipWindow.close();
    },
    observePageHide: (pipWindow, listener) =>
      pipWindow.addEventListener(
        "pagehide",
        () => {
          teardownWindow(pipWindow);
          listener();
        },
        { once: true }
      ),
    reportFailure: environment.reportFailure,
    dispose: () => {
      unsubscribeLyrics();
      unsubscribeLyricsSynced();
      document.removeEventListener(PLAYER_TIME_EVENT, trackPlayerVideo);
    },
  });
}

import { LYRICS_PAGE_TYPE, TAB_HEADER_CLASS, TAB_RENDERER_SELECTOR } from "@constants";
import { t } from "@core/i18n";

const OFFLINE_TAB_ATTR = "data-blyrics-offline-tab";
const OFFLINE_LYRICS_ACTIVE_ATTR = "data-blyrics-offline-lyrics-active";
const TABS_CONTAINER_SELECTOR = "#side-panel tp-yt-paper-tabs.tab-header-container #tabsContent";

export interface OfflineLyricsTabCallbacks {
  onSelectLyrics: () => void;
  onSelectQueue: () => void;
}

export function isOfflineEnvironment(doc: Document = document): boolean {
  return !navigator.onLine || Boolean(doc.querySelector("ytmusic-app[is-network-banner-visible]"));
}

export function hasNativeLyricsTab(doc: Document = document): boolean {
  const tabs = doc.getElementsByClassName(TAB_HEADER_CLASS);
  let nativeCount = 0;
  for (let i = 0; i < tabs.length; i++) {
    if (!tabs[i].hasAttribute(OFFLINE_TAB_ATTR)) nativeCount++;
  }
  return nativeCount >= 2;
}

export function isSyntheticLyricsTab(el: Element | null | undefined): boolean {
  return Boolean(el?.hasAttribute(OFFLINE_TAB_ATTR));
}

function getLyricsTabLabel(): string {
  const translated = t("options_tab_lyrics");
  return translated && translated !== "options_tab_lyrics" ? translated : "Lyrics";
}

/**
 * YouTube Music omits the Lyrics/Related tabs in offline queues (rendering only Up Next).
 * Inject a synthetic Lyrics tab whenever YTM renders a single tab, and remove it immediately
 * once YTM restores its native tabs.
 */
export function setupOfflineLyricsTab(callbacks: OfflineLyricsTabCallbacks): () => void {
  let tabsObserver: MutationObserver | null = null;
  let retryTimer: number | null = null;
  let attachedQueueTab: HTMLElement | null = null;
  let syntheticTab: HTMLElement | null = null;
  let queueScrollTop = 0;
  let lyricsScrollTop = 0;
  let prevPageType: string | null = null;
  let lyricsSelected = false;

  const getTabRenderer = (): HTMLElement | null => document.querySelector<HTMLElement>(TAB_RENDERER_SELECTOR);

  const activateLyrics = (queueTab: HTMLElement, lyricsTab: HTMLElement) => {
    const tabRenderer = getTabRenderer();
    if (!lyricsSelected && tabRenderer) {
      queueScrollTop = tabRenderer.scrollTop;
      prevPageType = tabRenderer.getAttribute("page-type");
    }
    lyricsSelected = true;

    queueTab.setAttribute("aria-selected", "false");
    queueTab.classList.remove("iron-selected");
    lyricsTab.setAttribute("aria-selected", "true");
    lyricsTab.classList.add("iron-selected");

    if (tabRenderer) {
      tabRenderer.setAttribute("page-type", LYRICS_PAGE_TYPE);
      tabRenderer.setAttribute(OFFLINE_LYRICS_ACTIVE_ATTR, "true");
      tabRenderer.scrollTop = lyricsScrollTop;
    }

    callbacks.onSelectLyrics();
  };

  const deactivateLyrics = (queueTab: HTMLElement | null, lyricsTab: HTMLElement | null, notifyQueue: boolean) => {
    const tabRenderer = getTabRenderer();
    if (lyricsSelected && tabRenderer) {
      lyricsScrollTop = tabRenderer.scrollTop;
    }
    const wasSelected = lyricsSelected;
    lyricsSelected = false;

    if (lyricsTab) {
      lyricsTab.setAttribute("aria-selected", "false");
      lyricsTab.classList.remove("iron-selected");
    }
    if (queueTab) {
      queueTab.setAttribute("aria-selected", "true");
      queueTab.classList.add("iron-selected");
    }

    if (tabRenderer) {
      tabRenderer.removeAttribute(OFFLINE_LYRICS_ACTIVE_ATTR);
      if (tabRenderer.getAttribute("page-type") === LYRICS_PAGE_TYPE) {
        if (prevPageType !== null && prevPageType !== LYRICS_PAGE_TYPE) {
          tabRenderer.setAttribute("page-type", prevPageType);
        } else {
          tabRenderer.removeAttribute("page-type");
        }
      }
      if (wasSelected) {
        tabRenderer.scrollTop = queueScrollTop;
      }
    }

    if (notifyQueue && wasSelected) {
      callbacks.onSelectQueue();
    }
  };

  const onQueueTabClick = () => {
    if (!syntheticTab || !lyricsSelected) return;
    deactivateLyrics(attachedQueueTab, syntheticTab, true);
  };

  const detachQueueListener = () => {
    if (attachedQueueTab) {
      attachedQueueTab.removeEventListener("click", onQueueTabClick, { capture: true });
      attachedQueueTab = null;
    }
  };

  const removeSyntheticTab = (notifyQueue: boolean) => {
    if (syntheticTab) {
      deactivateLyrics(attachedQueueTab, syntheticTab, notifyQueue);
      syntheticTab.remove();
      syntheticTab = null;
    }
    detachQueueListener();
  };

  const reconcile = () => {
    const container = document.querySelector<HTMLElement>(TABS_CONTAINER_SELECTOR);
    if (!container) return;

    const allTabs = Array.from(container.getElementsByClassName(TAB_HEADER_CLASS)) as HTMLElement[];
    const nativeTabs = allTabs.filter(tab => !tab.hasAttribute(OFFLINE_TAB_ATTR));

    if (nativeTabs.length !== 1) {
      removeSyntheticTab(true);
      return;
    }

    const queueTab = nativeTabs[0];
    if (attachedQueueTab !== queueTab) {
      detachQueueListener();
      attachedQueueTab = queueTab;
      queueTab.addEventListener("click", onQueueTabClick, { capture: true });
    }

    if (syntheticTab && syntheticTab.isConnected && syntheticTab.parentElement === container) {
      return;
    }

    const tab = document.createElement("tp-yt-paper-tab");
    tab.className = TAB_HEADER_CLASS;
    tab.setAttribute(OFFLINE_TAB_ATTR, "true");
    tab.setAttribute("role", "tab");
    tab.setAttribute("tabindex", "0");
    tab.setAttribute("aria-selected", "false");
    tab.setAttribute("aria-disabled", "false");

    const label = document.createElement("div");
    label.className = "tab-content style-scope tp-yt-paper-tab";
    label.textContent = getLyricsTabLabel();
    tab.appendChild(label);

    // Stop propagation so Polymer's tp-yt-paper-tabs does not attempt an out-of-bounds tab index.
    tab.addEventListener("click", event => {
      event.stopPropagation();
      event.stopImmediatePropagation();
      activateLyrics(queueTab, tab);
    });

    queueTab.insertAdjacentElement("afterend", tab);
    syntheticTab = tab;
  };

  const attachObserver = () => {
    const container = document.querySelector<HTMLElement>(TABS_CONTAINER_SELECTOR);
    if (!container) {
      retryTimer = window.setTimeout(attachObserver, 1000);
      return;
    }
    retryTimer = null;
    tabsObserver?.disconnect();
    tabsObserver = new MutationObserver(() => reconcile());
    tabsObserver.observe(container, { childList: true });
    reconcile();
  };

  attachObserver();

  return () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    tabsObserver?.disconnect();
    tabsObserver = null;
    removeSyntheticTab(false);
  };
}

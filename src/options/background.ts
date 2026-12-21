import "@/options/lyricFontCache";
/**
 * Handles runtime messages from extension components.
 * Processes style updates for YouTube Music tabs and settings updates.
 *
 * @param {Object} request - The message request object
 * @param {string} request.action - The action type ('applyStyles' or 'updateSettings')
 * @param {string} [request.ricsSource] - RICS source code for applyStyles action
 * @param {Object} [request.settings] - Settings object for updateSettings action
 */

import { buildStoreThemeContent, saveCustomCss } from "@core/customCss";
import { getAppliedStoreThemeId, getLocalStorage, getSyncStorage } from "@core/storage";
import { isThemeCompatible } from "@/options/store/themeBuildResolver";
import { defaultTheme, getCustomThemes } from "@/options/themes";
import { initBackgroundAuth } from "@modules/auth/backgroundAuth";
import {
  getInstalledStoreThemes,
  getInstalledTheme,
  clearActiveStoreTheme,
  performSilentUpdates,
  performUrlThemeUpdates,
} from "@/options/store/themeStoreManager";
import { initIdentityBackupWatcher, initIdentityFileDownloads } from "@/options/identityBackup";
import { fetchAllStoreThemes } from "@/options/store/themeStoreService";
import { logBackground, warnBackground } from "@core/logger";

const THEME_UPDATE_ALARM = "theme-update-check";
const UPDATE_INTERVAL_MINUTES = 360; // 6 hours

const retiredThemes = new Set([
  "Material Pulse",
  "Sunset FM",
  "Minimal",
  "Dynamic Background",
  "Apple Music",
  "Spotlight",
  "Even Better Lyrics Plus",
]);

async function migrateThemeSelection(): Promise<void> {
  const { themeName } = await getSyncStorage<{ themeName?: string }>(["themeName"]);
  if (!themeName) return;
  if (themeName.startsWith("store:")) {
    const installed = await getInstalledTheme(themeName.slice(6));
    if (!installed || isThemeCompatible(installed)) return;
  } else if (!retiredThemes.has(themeName) || (await getCustomThemes()).some(theme => theme.name === themeName)) {
    return;
  }
  const result = await saveCustomCss("");
  if (!result.success) {
    warnBackground("Failed to restore Default", result.error);
    return;
  }
  await chrome.storage.local.set({ themeName: defaultTheme.name });
  await clearActiveStoreTheme();
}

// -- Applied Theme CSS Resync --------------------------

const THEME_CSS_RESYNC_KEY = "appliedThemeCssResyncVersion";
const THEME_CSS_RESYNC_VERSION = 1;

/** Heals installs that auto-updated before the write path was fixed. */
async function resyncAppliedThemeCss(): Promise<void> {
  try {
    const stored = await getLocalStorage<{ [THEME_CSS_RESYNC_KEY]?: number }>([THEME_CSS_RESYNC_KEY]);
    if ((stored[THEME_CSS_RESYNC_KEY] ?? 0) >= THEME_CSS_RESYNC_VERSION) return;

    const themeId = await getAppliedStoreThemeId();
    const theme = themeId ? await getInstalledTheme(themeId) : null;

    if (theme?.css && isThemeCompatible(theme)) {
      const result = await saveCustomCss(buildStoreThemeContent(theme.title, theme.creators, theme.css));
      if (!result.success) {
        warnBackground(`Failed to resync applied theme: ${theme.title}`, result.error);
        return;
      }
      logBackground(`Resynced applied theme: ${theme.title} v${theme.version}`);
    }

    await chrome.storage.local.set({ [THEME_CSS_RESYNC_KEY]: THEME_CSS_RESYNC_VERSION });
  } catch (err) {
    warnBackground("Applied theme resync failed:", err);
  }
}

// -- High Resolution Video Default --------------------------

const HIGH_RESOLUTION_DEFAULT_KEY = "highResolutionDefaultMigrationVersion";
const HIGH_RESOLUTION_DEFAULT_VERSION = 1;

/** Applies the >1080p-off default once to profiles that saved the old default on. */
async function migrateHighResolutionVideoDefault(): Promise<void> {
  try {
    const stored = await getLocalStorage<{
      [HIGH_RESOLUTION_DEFAULT_KEY]?: number;
      isHighResolutionVideoEnabled?: boolean;
    }>([HIGH_RESOLUTION_DEFAULT_KEY, "isHighResolutionVideoEnabled"]);
    if ((stored[HIGH_RESOLUTION_DEFAULT_KEY] ?? 0) >= HIGH_RESOLUTION_DEFAULT_VERSION) return;

    if (stored.isHighResolutionVideoEnabled === true) {
      await chrome.storage.local.set({ isHighResolutionVideoEnabled: false });
      logBackground("Disabled high resolution video (new default)");
    }
    await chrome.storage.local.set({ [HIGH_RESOLUTION_DEFAULT_KEY]: HIGH_RESOLUTION_DEFAULT_VERSION });
  } catch (err) {
    warnBackground("High resolution video migration failed:", err);
  }
}

// -- Active-Only Instrumental & Background Default --------------------------

const AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_KEY = "autoHideInstrumentalBgDefaultMigrationVersion";
const AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_VERSION = 1;

/** Enables active-only instrumental & background reveal once for profiles holding the prior off default. */
async function migrateAutoHideInstrumentalBgDefault(): Promise<void> {
  try {
    const stored = await getLocalStorage<{
      [AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_KEY]?: number;
      isAutoHideInstrumentalBackgroundEnabled?: boolean;
    }>([AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_KEY, "isAutoHideInstrumentalBackgroundEnabled"]);
    if ((stored[AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_KEY] ?? 0) >= AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_VERSION) return;

    if (stored.isAutoHideInstrumentalBackgroundEnabled === false) {
      await chrome.storage.local.set({ isAutoHideInstrumentalBackgroundEnabled: true });
      logBackground("Enabled active-only instrumental & background reveal (new default)");
    }
    await chrome.storage.local.set({
      [AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_KEY]: AUTO_HIDE_INSTRUMENTAL_BG_DEFAULT_VERSION,
    });
  } catch (err) {
    warnBackground("Active-only instrumental & background migration failed:", err);
  }
}

async function checkAndApplyThemeUpdates(): Promise<void> {
  try {
    const installed = await getInstalledStoreThemes();
    if (installed.length === 0) return;

    logBackground("Checking for theme updates...");
    const storeThemes = await fetchAllStoreThemes();
    const marketplaceUpdatedIds = await performSilentUpdates(storeThemes);
    const urlUpdatedIds = await performUrlThemeUpdates();
    const updatedIds = [...marketplaceUpdatedIds, ...urlUpdatedIds];

    if (updatedIds.length > 0) {
      logBackground(`Updated ${updatedIds.length} theme(s):`, updatedIds.join(", "));
    }
  } catch (err) {
    warnBackground("Theme update check failed:", err);
  }
}

function setupThemeUpdateAlarm(): void {
  chrome.alarms.get(THEME_UPDATE_ALARM, existingAlarm => {
    if (!existingAlarm) {
      chrome.alarms.create(THEME_UPDATE_ALARM, {
        delayInMinutes: 1,
        periodInMinutes: UPDATE_INTERVAL_MINUTES,
      });
      logBackground("Theme update alarm created");
    }
  });
}

async function initializeThemes(): Promise<void> {
  setupThemeUpdateAlarm();
  try {
    await migrateThemeSelection();
  } catch (error) {
    warnBackground("Theme selection migration failed", error);
  }
  await resyncAppliedThemeCss();
  await migrateHighResolutionVideoDefault();
  await migrateAutoHideInstrumentalBgDefault();
  await checkAndApplyThemeUpdates();
}

chrome.runtime.onInstalled.addListener(initializeThemes);
chrome.runtime.onStartup.addListener(initializeThemes);

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === THEME_UPDATE_ALARM) {
    checkAndApplyThemeUpdates();
  }
});

chrome.runtime.onMessage.addListener(request => {
  if (request.action === "applyStyles") {
    chrome.tabs.query({ url: "*://music.youtube.com/*" }, tabs => {
      tabs.forEach(tab => {
        if (tab.id != null) {
          chrome.tabs.sendMessage(tab.id, { action: "applyStyles", ricsSource: request.ricsSource }).catch(err => {
            warnBackground(`Failed to send message to tab ${tab.id}:`, err);
          });
        }
      });
    });
  }
});

// Electron does not emit onInstalled/onStartup for unpacked extensions.
setupThemeUpdateAlarm();
void migrateAutoHideInstrumentalBgDefault();
initBackgroundAuth();
initIdentityBackupWatcher(error => warnBackground("Identity backup watcher failed:", error));
initIdentityFileDownloads(error => warnBackground("Identity download failed:", error));

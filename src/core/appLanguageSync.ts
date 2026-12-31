export const GLASSY_APP_LANGUAGE_KEY = "glassy-app-language";
export const GLASSY_UI_LANGUAGE_ATTR = "data-glassy-language";
export const GLASSY_TRANSLATION_LANGUAGE_ATTR = "data-glassy-translation-language";
export const GLASSY_LANGUAGE_EVENT = "glassy:language-changed";

export interface SyncedLanguagePayload {
  appLanguage: string;
  uiLanguage: string;
  translationLanguage: string | null;
}

export interface TranslationSyncStorage {
  uiLanguage?: string;
  translationLanguage?: string;
  translationLanguageManualOverride?: boolean;
  translationLanguageSyncedFromApp?: string | null;
}

export function readPublishedGlassyLanguage(): SyncedLanguagePayload | null {
  try {
    const raw = localStorage.getItem(GLASSY_APP_LANGUAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SyncedLanguagePayload>;
      if (typeof parsed.appLanguage === "string" && typeof parsed.uiLanguage === "string") {
        return {
          appLanguage: parsed.appLanguage,
          uiLanguage: parsed.uiLanguage,
          translationLanguage: typeof parsed.translationLanguage === "string" ? parsed.translationLanguage : null,
        };
      }
    }
  } catch {
    // Fall back to DOM attributes below.
  }

  const root = document.documentElement;
  if (!root) return null;
  const uiLanguage = root.getAttribute(GLASSY_UI_LANGUAGE_ATTR);
  if (!uiLanguage) return null;
  return {
    appLanguage: uiLanguage,
    uiLanguage,
    translationLanguage: root.getAttribute(GLASSY_TRANSLATION_LANGUAGE_ATTR),
  };
}

export function computeLanguageSyncPatch(
  payload: SyncedLanguagePayload,
  current: TranslationSyncStorage
): Partial<TranslationSyncStorage> | null {
  const patch: Partial<TranslationSyncStorage> = {};

  const currentUi = current.uiLanguage ?? "auto";
  if (currentUi !== payload.uiLanguage) {
    patch.uiLanguage = payload.uiLanguage;
  }

  const targetTranslation = payload.translationLanguage;
  if (targetTranslation) {
    const currentTranslation = current.translationLanguage;
    const syncedFromApp = current.translationLanguageSyncedFromApp ?? null;
    let manualOverride = current.translationLanguageManualOverride === true;

    // First-run migration: preserve an existing non-default custom choice.
    if (
      !manualOverride &&
      syncedFromApp === null &&
      currentTranslation &&
      currentTranslation !== "en" &&
      currentTranslation !== targetTranslation
    ) {
      manualOverride = true;
      patch.translationLanguageManualOverride = true;
    }

    if (!manualOverride) {
      if (currentTranslation !== targetTranslation) {
        patch.translationLanguage = targetTranslation;
      }
      if (syncedFromApp !== targetTranslation) {
        patch.translationLanguageSyncedFromApp = targetTranslation;
      }
    }
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

export async function applyGlassyLanguagePayload(payload: SyncedLanguagePayload): Promise<boolean> {
  const current = (await chrome.storage.local.get({
    uiLanguage: "auto",
    translationLanguage: "en",
    translationLanguageManualOverride: false,
    translationLanguageSyncedFromApp: null,
  })) as TranslationSyncStorage;

  const patch = computeLanguageSyncPatch(payload, current);
  if (!patch) return false;
  await chrome.storage.local.set(patch);
  return true;
}

export async function syncGlassyLanguageFromPage(): Promise<boolean> {
  const payload = readPublishedGlassyLanguage();
  if (!payload) return false;
  return await applyGlassyLanguagePayload(payload);
}

export function subscribeToGlassyLanguageEvents(signal?: AbortSignal): () => void {
  const onLanguageChanged = (event: Event) => {
    const detail = (event as CustomEvent<SyncedLanguagePayload>).detail;
    if (detail && typeof detail.uiLanguage === "string") {
      void applyGlassyLanguagePayload(detail);
    } else {
      void syncGlassyLanguageFromPage();
    }
  };
  window.addEventListener(GLASSY_LANGUAGE_EVENT, onLanguageChanged);
  const cleanup = () => window.removeEventListener(GLASSY_LANGUAGE_EVENT, onLanguageChanged);
  signal?.addEventListener("abort", cleanup, { once: true });
  return cleanup;
}

import { AppState } from "@core/appState";
import { versionedStylesheetUrl } from "@core/extensionStylesheet";
import {
  LEGACY_RENDERER_CSS_PATH,
  LEGACY_RENDERER_STYLE_ID,
  syncRendererModeStylesheets,
  WEBGL_LYRICS_ATTR,
} from "@modules/ui/rendererMode";

/**
 * Ensures the legacy `braccato-core-glassy` stylesheet is attached on `doc`.
 */
export async function syncRendererModeDocument(doc: Document, _webgl = false): Promise<void> {
  await syncRendererModeStylesheets(doc, false, versionedStylesheetUrl(LEGACY_RENDERER_CSS_PATH));
}

/**
 * Initializes Legacy renderer mode in `AppState` and synchronizes stylesheets on `doc`.
 */
export async function syncRendererModeFromStorage(doc: Document): Promise<void> {
  AppState.isWebglLyricsEnabled = false;
  await syncRendererModeDocument(doc, false);
}

/**
 * Keeps `AppState` and DOM synchronized to Legacy mode.
 */
export async function applyRendererModeSettings(_partial: {
  readonly isWebglLyricsEnabled?: unknown;
}): Promise<void> {
  AppState.isWebglLyricsEnabled = false;
  const root = document.documentElement;
  if (root.hasAttribute(WEBGL_LYRICS_ATTR) || !document.getElementById(LEGACY_RENDERER_STYLE_ID)) {
    await syncRendererModeDocument(document, false);
  }
}

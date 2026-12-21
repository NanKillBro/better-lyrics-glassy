import type { PlaybackTheme } from "@core/lyricsTheme/program";
import { defaultTheme } from "@theme-compiler/defaultTheme";
import { glassyTheme as compiledGlassyTheme } from "@theme-compiler/glassyTheme";

export const DEFAULT_THEME_FILE = "Default.rics";

/**
 * Compiled `@lyrics` rules matching Glassy's built-in `mergetheme.js` look for GPU mode.
 * `css` stays empty so legacy mode keeps `mergetheme.js` as its sole stylesheet.
 */
export const glassyTheme: PlaybackTheme = {
  css: "",
  rules: compiledGlassyTheme.rules,
};

const starter =
  /^\s*\/\* Default, a theme for BetterLyrics by BetterLyrics (?:undefined)? \*\/\s*\/\* Start with @lyrics (?:(?!\*\/)[\s\S])*\*\/\s*$/;

export function editableTheme(source: string): string {
  return !source.trim() || starter.test(source) ? defaultTheme.source : source;
}

export async function compileForPlayback(
  source: string,
  compile: (source: string) => Promise<PlaybackTheme | null>
): Promise<PlaybackTheme | null> {
  const theme = editableTheme(source);
  return theme === defaultTheme.source ? { css: defaultTheme.css, rules: defaultTheme.rules } : compile(theme);
}

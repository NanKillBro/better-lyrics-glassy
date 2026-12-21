import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const legacyLyricsCssPath = require.resolve("@braccato/core-legacy/styles/lyrics.css");
const legacyInstrumentalCssPath = require.resolve("@braccato/core-legacy/styles/instrumental.css");
const legacyImageHighlightsCssPath = require.resolve("@braccato/core-legacy/styles/image-highlights.css");
const LEGACY_CSS_START = "@property --lyric-transition-amount-start {";
const LEGACY_CSS_END = "/* text-decoration skips inline-block letters";
const LEGACY_OUTPUT_PATH = "css/blyrics/lyrics-legacy.css";
const INSTRUMENTAL_OUTPUT_PATH = "css/blyrics/instrumental.css";
const IMAGE_HIGHLIGHTS_OUTPUT_PATH = "css/blyrics/image-highlights.css";

function extractLegacyRendererStyles() {
  const css = readFileSync(legacyLyricsCssPath, "utf8");
  const start = css.indexOf(LEGACY_CSS_START);
  const end = start === -1 ? -1 : css.indexOf(LEGACY_CSS_END, start);
  if (start === -1 || end === -1) {
    throw new Error(
      "[BetterLyrics] Failed to extract legacy word-highlight CSS slice from @braccato/core-legacy/styles/lyrics.css"
    );
  }
  return Buffer.from(css.slice(start, end), "utf8");
}

function emitRawAsset(compilation, name, contents) {
  const asset = {
    source: () => contents,
    size: () => contents.length,
  };
  if (compilation.getAsset(name)) compilation.updateAsset(name, asset);
  else compilation.emitAsset(name, asset);
}

export const emitLegacyRendererCss = {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap("EmitLegacyRendererCss", compilation => {
      compilation.fileDependencies.add(legacyLyricsCssPath);
      compilation.fileDependencies.add(legacyInstrumentalCssPath);
      compilation.fileDependencies.add(legacyImageHighlightsCssPath);
    });

    compiler.hooks.emit.tap("EmitLegacyRendererCss", compilation => {
      emitRawAsset(compilation, LEGACY_OUTPUT_PATH, extractLegacyRendererStyles());
      emitRawAsset(compilation, INSTRUMENTAL_OUTPUT_PATH, readFileSync(legacyInstrumentalCssPath));
      emitRawAsset(compilation, IMAGE_HIGHLIGHTS_OUTPUT_PATH, readFileSync(legacyImageHighlightsCssPath));
    });
  },
};

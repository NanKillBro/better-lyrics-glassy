import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dedupePopupBundle } from "./tooling/dedupePopupBundle.mjs";
import { emitLegacyRendererCss } from "./tooling/legacyRendererCss.mjs";

const require = createRequire(import.meta.url);
const projectRoot = dirname(fileURLToPath(import.meta.url));
const localCore = process.env.BL_LOCAL_CORE;
const rendererRequire = localCore ? createRequire(join(localCore, "package.json")) : require;

const compilerRequire = localCore ? createRequire(join(localCore, "../theme-compiler/package.json")) : require;
const rendererStyles = ["variables.css", "lyrics.css", "stage.css"].map(name => {
  const output = `css/blyrics/${name}`;
  if (existsSync(join(projectRoot, "public", output))) throw new Error(`Duplicate renderer style: ${output}`);
  return [output, rendererRequire.resolve(`@braccato/core/styles/${name}`)];
});
const rendererAssets = [
  ["wasm/theme.wasm", compilerRequire.resolve("@braccato/theme-compiler/lyrics_theme_bg.wasm")],
];
const defaultThemePath = join(projectRoot, "public/css/themes/Default.rics");

// Emitted from the emit hook rather than from a processAssets stage so the CSS minimizer leaves
// them byte for byte as authored, which is how the copies under public/ arrive too.
const emitRendererStyles = {
  apply: compiler => {
    new compiler.webpack.DefinePlugin({
      __BL_GPU_BACKGROUND__: JSON.stringify(false),
    }).apply(compiler);
    compiler.hooks.thisCompilation.tap("EmitRendererStyles", compilation => {
      for (const [, path] of rendererAssets) compilation.fileDependencies.add(path);
      compilation.hooks.processAssets.tap(
        { name: "EmitRendererBinaries", stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL },
        () => {
          for (const [name, path] of rendererAssets) {
            compilation.emitAsset(name, new compiler.webpack.sources.RawSource(readFileSync(path)));
          }
        }
      );
      compilation.fileDependencies.add(defaultThemePath);
      for (const [, path] of rendererStyles) compilation.fileDependencies.add(path);
    });

    compiler.hooks.emit.tap("EmitRendererStyles", compilation => {
      for (const [name, path] of rendererStyles) {
        compilation.emitAsset(name, new compiler.webpack.sources.RawSource(readFileSync(path)));
      }
      const contents = readFileSync(defaultThemePath);
      const asset = { source: () => contents, size: () => contents.length };
      const path = "css/themes/Default.rics";
      if (compilation.getAsset(path)) compilation.updateAsset(path, asset);
      else compilation.emitAsset(path, asset);
    });
  },
};

const versionStylesheetImports = {
  apply: compiler => {
    compiler.hooks.emit.tap("VersionStylesheetImports", compilation => {
      const { version, version_name } = JSON.parse(compilation.getAsset("manifest.json").source.source().toString());
      const cacheKey = encodeURIComponent(version_name ?? version);
      for (const { name, source } of compilation.getAssets()) {
        if (!name.endsWith(".css")) continue;
        const css = source.source().toString();
        const versioned = css.replace(
          /@import\s+(url\(\s*)?(["'])([^"']+)\2/g,
          (_, url = "", quote, path) => `@import ${url}${quote}${path}?v=${cacheKey}${quote}`
        );
        if (versioned === css) continue;
        compilation.updateAsset(name, new compiler.webpack.sources.RawSource(versioned));
      }
    });
  },
};

const linuxChromeSandbox = "/opt/google/chrome/chrome-sandbox";
if (process.platform === "linux" && existsSync(linuxChromeSandbox)) {
  process.env.CHROME_DEVEL_SANDBOX ??= linuxChromeSandbox;
}

const chromiumBrowser = {
  preferences: { theme: "dark" },
  persistProfile: true,
  excludeBrowserFlags: ["--hide-scrollbars", "--disable-component-extensions-with-background-pages"],
  startingUrl: "https://music.youtube.com/",
};

/** @type {import("extension").FileConfig} */
const config = {
  browser: {
    chrome: chromiumBrowser,
    // `--chromium-binary` selects this target, including the Brave development script.
    chromium: chromiumBrowser,
    firefox: {
      preferences: { theme: "dark" },
      persistProfile: true,
      excludeBrowserFlags: ["--hide-scrollbars", "--disable-component-extensions-with-background-pages"],
      startingUrl: "https://music.youtube.com/",
    },
  },
  commands: {
    dev: {
      browser: "chrome",
      polyfill: true,
    },
    start: {
      // Google rejects new sign-ins while `dev` holds the remote-debugging transport. `start` has no
      // CDP transport, so run it once per browser to authenticate that browser's persistent profile,
      // which `dev` then reuses. Target and profile stay unset here so `--browser` / `--chromium-binary`
      // pick the target and its matching managed profile (chrome-profile/dev, chromium-profile/dev).
      polyfill: true,
    },
    build: {
      polyfill: true,
    },
  },
  config: rspackConfig => {
    if (localCore) {
      const { name, exports } = rendererRequire("./package.json");
      if (name !== "@braccato/core") throw new Error("BL_LOCAL_CORE must point to packages/core-rs");
      const aliases = (rspackConfig.resolve.alias ??= {});
      aliases["@braccato/theme-compiler/web$"] = compilerRequire.resolve("@braccato/theme-compiler/web");
      for (const [key, entry] of Object.entries(exports)) {
        if (entry.import) aliases[name + key.slice(1) + "$"] = join(localCore, entry.import);
      }
    }
    const isCanaryRelease = process.env.RELEASE_TYPE === "canary";
    const isDevelopment = rspackConfig.mode !== "production";
    const shouldBuildSourcemaps = isDevelopment || process.env.SOURCEMAPS_ENABLED === "true";

    rspackConfig.module.rules.push({ test: /[\\/]js[\\/](?:fallback|fonts)\.js$/, parser: { url: false } });
    rspackConfig.module.rules.push({ test: /lyricFontCache\.ts$/, parser: { dynamicImportMode: "eager" } });
    rspackConfig.plugins.push(emitRendererStyles, emitLegacyRendererCss, versionStylesheetImports);
    rspackConfig.module.rules.push({ test: /(?:braccato_core_rs|lyrics_theme)\.js$/, parser: { url: false } });

    if (!isDevelopment) {
      console.log(
        "\x1b[31m[BetterLyrics]\x1b[0m Building for",
        isCanaryRelease ? "canary release" : "standard release"
      );

      // Keep translator notes and examples in the source catalogs only. The browser
      // and our locale override both read the message and placeholder content.
      rspackConfig.plugins.push({
        apply: compiler => {
          compiler.hooks.emit.tap("MinifyLocales", compilation => {
            for (const { name, source } of compilation.getAssets()) {
              if (!name.startsWith("_locales/") || !name.endsWith("/messages.json")) continue;
              const messages = JSON.parse(source.source());
              for (const entry of Object.values(messages)) {
                delete entry.description;
                for (const placeholder of Object.values(entry.placeholders ?? {})) delete placeholder.example;
              }
              compilation.updateAsset(name, new compiler.webpack.sources.RawSource(JSON.stringify(messages)));
            }
          });
        },
      });

      rspackConfig.plugins.push(dedupePopupBundle);
    }

    rspackConfig.devtool = shouldBuildSourcemaps ? "source-map" : false;
    return rspackConfig;
  },
};

export default config;

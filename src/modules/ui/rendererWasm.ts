// Old engine uses braccato-core-glassy (DOM) only; GPU WASM loading is removed.
export function loadLyricsRenderer(): Promise<void> {
  return Promise.resolve();
}

export function rendererWasmDataUrl(): Promise<string> {
  return Promise.resolve("");
}

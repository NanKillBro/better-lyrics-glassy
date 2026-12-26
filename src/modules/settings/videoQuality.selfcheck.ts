import { strict as assert } from "node:assert";
import { JSDOM } from "jsdom";
import {
  DEFAULT_VIDEO_QUALITY_SETTINGS,
  normalizeVideoQualitySettings,
  selectVideoQuality,
  VIDEO_QUALITY_BOOST_EVENT,
  VIDEO_QUALITY_SETTINGS_EVENT,
} from "@modules/settings/videoQuality";
import type { VideoQualityPlayer } from "@modules/settings/videoQualityPlayer";
import { videoQualityControlState } from "@/options/videoQualityState";

import { VIDEO_QUALITY_REQUEST_EVENT } from "@modules/settings/videoQuality";

const warnings: unknown[][] = [];
const originalWarn = console.warn;
console.warn = (...args) => warnings.push(args);
const { patchVideoQualityPlayer, startVideoQualityPlayer } = await import("@modules/settings/videoQualityPlayer");
const { startVideoQualitySettingsBridge } = await import("@modules/settings/videoQualityBridge");
console.warn = originalWarn;
const warningCount = (context: string) =>
  warnings.filter(args => args.some(arg => String(arg).includes(context))).length;

const defaults = { ...DEFAULT_VIDEO_QUALITY_SETTINGS };
assert.deepEqual(normalizeVideoQualitySettings({}), defaults);
assert.equal(normalizeVideoQualitySettings({ preferredVideoQuality: "toString" }).preferredVideoQuality, "auto");
assert.equal(
  normalizeVideoQualitySettings({ isHighResolutionVideoEnabled: false }).isHighResolutionVideoEnabled,
  false
);
assert.equal(selectVideoQuality(defaults, ["hd2160", "hd1080"]), "auto");
assert.equal(
  selectVideoQuality(
    { ...defaults, isHighResolutionVideoEnabled: true, preferredVideoQuality: "hd2160" },
    ["hd1440", "hd1080", "auto"]
  ),
  "hd1440"
);
assert.equal(
  selectVideoQuality({ isHighResolutionVideoEnabled: false, preferredVideoQuality: "hd4320" }, ["hd2160", "hd1080"]),
  "hd1080"
);
assert.equal(selectVideoQuality({ ...defaults, preferredVideoQuality: "tiny" }, ["hd720", "large"]), "large");
assert.equal(
  selectVideoQuality({ isHighResolutionVideoEnabled: false, preferredVideoQuality: "hd2160" }, ["hd2160"]),
  "auto",
  "never explicitly select a disabled quality"
);
assert.equal(selectVideoQuality(defaults, ["hd2160", "hd1080", "auto"], true), "hd1080", "boost stops at 1080p");
assert.equal(
  selectVideoQuality(defaults, ["hd720", "large", "auto"], true),
  "hd720",
  "boost takes the top level under 1080p"
);
assert.equal(
  selectVideoQuality(
    { isHighResolutionVideoEnabled: false, preferredVideoQuality: "auto" },
    ["hd2160", "hd1080"],
    true
  ),
  "hd1080",
  "boost stays inside the high resolution setting"
);
assert.equal(
  selectVideoQuality({ ...defaults, preferredVideoQuality: "hd720" }, ["hd2160", "hd720", "large"], true),
  "hd720",
  "an explicit choice wins over the boost"
);
assert.equal(selectVideoQuality(defaults, ["auto"], true), "auto", "boost with no levels stays on auto");

let enabled = true;
let received: unknown[] = [];
let receiver: unknown;
const result = Promise.resolve("native return");
const original = function (this: unknown, ...args: unknown[]) {
  receiver = this;
  received = args;
  return result;
};
const api = { loadVideoByPlayerVars: original, preloadVideoByPlayerVars: original, queueNextVideo: original };
const cleanup = patchVideoQualityPlayer(api, () => ({ ...defaults, isHighResolutionVideoEnabled: enabled }));
const vars = { video_id: "video", prefer_gapless: true, aac_high: true, player_params: "opaque", pause_at_start: true };
assert.equal(api.loadVideoByPlayerVars(vars, 1, "remaining args"), result);
assert.equal(receiver, api);
assert.deepEqual(received, [{ ...vars, prefer_gapless: false }, 1, "remaining args"]);
assert.equal(vars.prefer_gapless, true, "must not mutate cached Music arguments");
for (const audio_only of [true, 1, "1", "True"]) {
  const audio = { ...vars, audio_only };
  api.preloadVideoByPlayerVars(audio);
  assert.equal(received[0], audio, "album audio retains gapless and the original object");
}
enabled = false;
api.queueNextVideo(vars);
assert.equal(received[0], vars, "disabling restores native arguments without reloading the bridge");
const otherWrapper = () => {};
api.preloadVideoByPlayerVars = otherWrapper as typeof original;
cleanup();
assert.equal(api.loadVideoByPlayerVars, original);
assert.equal(api.preloadVideoByPlayerVars, otherWrapper, "cleanup must not overwrite another owner");
const frozenApi = Object.freeze({ loadVideoByPlayerVars: original });
assert.doesNotThrow(() => patchVideoQualityPlayer(frozenApi, () => defaults)());

{
  const all = ["auto", "hd2160", "hd1080"];
  const off = videoQualityControlState(false, "hd2160", all);
  assert.equal(off.value, "hd1080", "a >1080 choice falls back to 1080p when high resolution is off");
  assert.deepEqual(off.allowed, ["auto", "hd1080"], "4K is not selectable when high resolution is off");
  assert.equal(off.showLimitHint, true, "limit hint shows when high resolution is off");
  const on = videoQualityControlState(true, "hd2160", all);
  assert.equal(on.value, "hd2160", "value is kept when high resolution is on");
  assert.deepEqual(on.allowed, all, "every quality is selectable when high resolution is on");
  assert.equal(on.showLimitHint, false, "limit hint hides when high resolution is on");
  assert.equal(videoQualityControlState(false, "auto", all).value, "auto", "auto survives high resolution off");
  assert.deepEqual(videoQualityControlState(false, "hd1080", []).allowed, [], "empty list stays empty");
}

const dom = new JSDOM(`<ytmusic-player><video></video></ytmusic-player><video id="unrelated-video"></video>`);
const doc = dom.window.document;
const video = doc.querySelector("ytmusic-player video")!;
Object.assign(globalThis, { MutationObserver: dom.window.MutationObserver, Event: dom.window.Event });
let qualityCalls: string[] = [];
let qualities = ["hd2160", "hd1080", "auto"];
let nextApi: VideoQualityPlayer = {
  loadVideoByPlayerVars: original,
  cueVideoByPlayerVars: original,
  preloadVideoByPlayerVars: original,
  queueNextVideo: original,
  enqueueVideoByPlayerVars: original,
  getVideoData: () => ({ video_id: "video" }),
  getAvailableQualityLevels: () => qualities,
  setPlaybackQualityRange: quality => {
    qualityCalls.push(quality);
  },
};
const host = doc.querySelector("ytmusic-player")!;
Object.assign(host, { getPlayer: () => Promise.resolve(nextApi) });
const stop = startVideoQualityPlayer(doc, dom.window as unknown as Window);
const settle = async () => {
  await new Promise(resolve => setTimeout(resolve, 0));
};
const settings = (preferredVideoQuality: string, isHighResolutionVideoEnabled = true) =>
  doc.dispatchEvent(
    new dom.window.CustomEvent(VIDEO_QUALITY_SETTINGS_EVENT, {
      detail: JSON.stringify({ preferredVideoQuality, isHighResolutionVideoEnabled }),
    })
  );
settings("hd2160");
await settle();
assert.deepEqual(qualityCalls, ["hd2160"]);
doc.dispatchEvent(new dom.window.Event("yt-navigate-finish"));
await settle();
assert.equal(qualityCalls.length, 1, "do not force the same preference on every tick");
for (const name of ["preloadVideoByPlayerVars", "queueNextVideo", "enqueueVideoByPlayerVars"]) {
  (nextApi[name] as typeof original)(vars);
  doc.dispatchEvent(new dom.window.Event("yt-navigate-finish"));
  await settle();
  assert.equal(qualityCalls.length, 1, "preloading must not reset the current playback preference");
}
for (const name of ["loadVideoByPlayerVars", "cueVideoByPlayerVars"]) {
  const before: number = qualityCalls.length;
  (nextApi[name] as typeof original)(vars);
  doc.dispatchEvent(new dom.window.Event("yt-navigate-finish"));
  await settle();
  assert.equal(qualityCalls.length, before + 1, "replaying the same ID reapplies quality without new formats");
  assert.equal(qualityCalls.at(-1), "hd2160");
}
const beforeMetadata = qualityCalls.length;
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(qualityCalls.length, beforeMetadata + 1, "native repeat metadata reapplies the quality preference");
doc.getElementById("unrelated-video")!.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(qualityCalls.length, beforeMetadata + 1, "unrelated media must not reset player quality");
const beforeFallback = qualityCalls.length;
qualities = ["hd1080", "auto"];
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(qualityCalls.at(-1), "hd1080");
qualities = ["auto"];
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(qualityCalls.length, beforeFallback + 1, "audio-only playback must not be pinned");
qualities = ["hd2160", "hd1080"];
doc.querySelector("ytmusic-player")?.classList.add("ad-showing");
settings("hd1080");
await settle();
assert.equal(qualityCalls.length, beforeFallback + 1, "ads keep native quality selection");
doc.querySelector("ytmusic-player")?.classList.remove("ad-showing");
const oldApi = nextApi;
nextApi = { ...nextApi, loadVideoByPlayerVars: original };
doc.dispatchEvent(new dom.window.Event("yt-navigate-finish"));
await settle();
assert.equal(oldApi.loadVideoByPlayerVars, original, "replacement restores old API");
assert.notEqual(nextApi.loadVideoByPlayerVars, original);
settings("auto");
await settle();
assert.equal(qualityCalls.at(-1), "auto");
qualities = ["hd1080", "auto"];
let refreshes = 0;
nextApi.getPlayerResponse = () => ({ streamingData: { adaptiveFormats: [{ height: 2160 }] } });
nextApi.updateVideoData = (vars, refresh) => {
  assert.deepEqual(vars, { prefer_gapless: false }, "initial refresh preserves all other current video data");
  assert.equal(refresh, true, "request format refiltering, not a metadata-only update");
  refreshes++;
  qualities = ["hd2160", "hd1080", "auto"];
};
settings("hd2160");
await settle();
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(refreshes, 1);
assert.equal(qualityCalls.at(-1), "hd2160", "first playback unlocks high resolution without a second load");
qualities = ["hd1080", "auto"];
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(refreshes, 1, "a failed/filtered initial refresh must not retry forever");
(nextApi.loadVideoByPlayerVars as typeof original)(vars);
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(refreshes, 2, "replaying also resets the one-time format refresh guard");
nextApi.getPlayerResponse = undefined;
const boost = (detail: string) => doc.dispatchEvent(new dom.window.CustomEvent(VIDEO_QUALITY_BOOST_EVENT, { detail }));
qualities = ["hd2160", "hd1080", "large", "auto"];
settings("auto");
await settle();
assert.equal(qualityCalls.at(-1), "auto");
boost("true");
await settle();
assert.equal(qualityCalls.at(-1), "hd1080", "boost on pins 1080p");
boost("false");
await settle();
assert.equal(qualityCalls.at(-1), "auto", "boost off restores the setting at once");
settings("large");
await settle();
boost("true");
await settle();
assert.equal(qualityCalls.at(-1), "large", "boost leaves an explicit choice alone");
settings("auto");
await settle();
boost("false");
await settle();
const beforeAdBoost = qualityCalls.length;
doc.querySelector("ytmusic-player")?.classList.add("ad-showing");
boost("true");
await settle();
assert.equal(qualityCalls.length, beforeAdBoost, "boost waits out an ad");
doc.querySelector("ytmusic-player")?.classList.remove("ad-showing");
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(qualityCalls.at(-1), "hd1080", "boost lands after the ad");
const beforeMalformed = qualityCalls.length;
for (const detail of ["{", "1", '"on"']) boost(detail);
await settle();
assert.equal(qualityCalls.length, beforeMalformed, "malformed boost changes nothing");
assert.equal(warningCount("Failed to read video quality boost"), 1, "malformed boost logs once");
boost("false");
await settle();
const playbackError = new Error("player unavailable");
Object.assign(host, { getPlayer: () => Promise.reject(playbackError) });
for (let i = 0; i < 2; i++) {
  doc.dispatchEvent(new dom.window.Event("yt-navigate-finish"));
  await settle();
}
assert.equal(warningCount("Failed to connect to Music player"), 1, "polling failures log once per context");
assert(
  warnings.some(args => args.includes(playbackError)),
  "connection warning retains the cause"
);
Object.assign(host, {
  getPlayer: () => {
    throw playbackError;
  },
});
doc.dispatchEvent(new dom.window.Event("yt-navigate-finish"));
assert.equal(warningCount("Failed to connect to Music player"), 1);
nextApi.getVideoData = () => {
  throw playbackError;
};
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
video.dispatchEvent(new dom.window.Event("loadedmetadata"));
assert.equal(warningCount("Failed to apply playback quality"), 1);
for (let i = 0; i < 2; i++) {
  doc.dispatchEvent(new dom.window.CustomEvent(VIDEO_QUALITY_SETTINGS_EVENT, { detail: "{" }));
}
assert.equal(warningCount("Failed to read video quality settings"), 1);
stop();
assert.equal(nextApi.loadVideoByPlayerVars, original);
qualityCalls = [];
settings("hd2160");
await settle();
assert.deepEqual(qualityCalls, [], "disposed bridges ignore settings and async callbacks");

{
  const optDom = new JSDOM(
    `<ytmusic-player-bar></ytmusic-player-bar><div id="movie_player"></div><ytmusic-player><video></video></ytmusic-player><video id="unrelated-video"></video>`
  );
  const optDoc = optDom.window.document;
  const optVideo = optDoc.querySelector("ytmusic-player video")!;
  Object.defineProperty(optDoc, "hidden", { value: false, configurable: true });
  const optPlayerBar = optDoc.querySelector("ytmusic-player-bar")!;
  const optMoviePlayer = optDoc.getElementById("movie_player")!;
  let optHost = optDoc.querySelector("ytmusic-player")!;
  let optQualities = ["hd2160", "hd1080", "auto"];
  let optQualityCalls: string[] = [];
  let optAdState = 0;
  let optPlayerGets = 0;
  let optApi: VideoQualityPlayer = {
    loadVideoByPlayerVars: original,
    getVideoData: () => ({ video_id: "opt-video" }),
    getAvailableQualityLevels: () => optQualities,
    getAdState: () => optAdState,
    setPlaybackQualityRange: quality => {
      optQualityCalls.push(quality);
    },
  };
  Object.assign(optHost, {
    getPlayer: () => {
      optPlayerGets++;
      return Promise.resolve(optApi);
    },
  });

  let querySelectorCalls = 0;
  const origQuerySelector = optDoc.querySelector.bind(optDoc);
  optDoc.querySelector = ((selector: string) => {
    querySelectorCalls++;
    return origQuerySelector(selector);
  }) as typeof optDoc.querySelector;

  let pollCallback: (() => void) | undefined;
  let clearedInterval = false;
  const fakeWin = {
    setInterval: (cb: () => void) => {
      pollCallback = cb;
      return 123 as unknown as number;
    },
    clearInterval: (id: number) => {
      if (id === 123) clearedInterval = true;
    },
  } as unknown as Window;

  const stopOpt = startVideoQualityPlayer(optDoc, fakeWin);
  assert.ok(pollCallback, "registers interval poll callback");
  const triggerPoll = pollCallback as () => void;
  optDoc.dispatchEvent(
    new optDom.window.CustomEvent(VIDEO_QUALITY_SETTINGS_EVENT, {
      detail: JSON.stringify({
        isHighResolutionVideoEnabled: true,
        isOptimizedVideoQualityEnabled: true,
        preferredVideoQuality: "hd2160",
      }),
    })
  );
  await settle();
  assert.equal(optQualityCalls.length, 1);
  assert.equal(optQualityCalls[0], "hd2160");

  const queriesAfterConnect = querySelectorCalls;
  const getsAfterConnect = optPlayerGets;
  for (let i = 0; i < 5; i++) {
    triggerPoll();
  }
  await settle();
  assert.equal(querySelectorCalls, queriesAfterConnect, "optimized poll skips DOM queries once hooked");
  assert.equal(optPlayerGets, getsAfterConnect, "optimized poll skips getPlayer calls once hooked");

  // Repeat metadata events stay cached with zero extra full-DOM querySelector calls
  optQualityCalls = [];
  optVideo.dispatchEvent(new optDom.window.Event("loadedmetadata"));
  optVideo.dispatchEvent(new optDom.window.Event("loadedmetadata"));
  assert.equal(optQualityCalls.length, 2);
  assert.equal(querySelectorCalls, queriesAfterConnect, "optimized loadedmetadata + applyQuality avoid querySelector");

  optDoc.getElementById("unrelated-video")!.dispatchEvent(new optDom.window.Event("loadedmetadata"));
  assert.equal(optQualityCalls.length, 2, "unrelated video still ignored via cached host.contains");

  // Cached ad detection works across #movie_player, ytmusic-player-bar, and api.getAdState()
  optMoviePlayer.classList.add("ad-showing");
  optVideo.dispatchEvent(new optDom.window.Event("loadedmetadata"));
  assert.equal(optQualityCalls.length, 2, "detects #movie_player.ad-showing without querySelector");
  optMoviePlayer.classList.remove("ad-showing");

  optPlayerBar.setAttribute("is-advertisement", "");
  optVideo.dispatchEvent(new optDom.window.Event("loadedmetadata"));
  assert.equal(optQualityCalls.length, 2, "detects ytmusic-player-bar[is-advertisement] without querySelector");
  optPlayerBar.removeAttribute("is-advertisement");

  optAdState = 1;
  optVideo.dispatchEvent(new optDom.window.Event("loadedmetadata"));
  assert.equal(optQualityCalls.length, 2, "detects api.getAdState() === 1");
  optAdState = 0;

  assert.equal(querySelectorCalls, queriesAfterConnect, "steady-state ad checks perform zero extra querySelector scans");

  // Replacing a disconnected host recovers on the next poll
  optHost.remove();
  const replacementHost = optDom.window.document.createElement("ytmusic-player");
  const replacementApi: VideoQualityPlayer = {
    loadVideoByPlayerVars: original,
    getVideoData: () => ({ video_id: "opt-video-2" }),
    getAvailableQualityLevels: () => ["hd1080", "auto"],
    setPlaybackQualityRange: quality => {
      optQualityCalls.push(quality);
    },
  };
  Object.assign(replacementHost, { getPlayer: () => Promise.resolve(replacementApi) });
  optDom.window.document.body.appendChild(replacementHost);
  triggerPoll();
  await settle();
  assert.equal(optQualityCalls.at(-1), "hd1080", "poll reconnects when cached ytmusic-player disconnects");

  stopOpt();
  assert.equal(clearedInterval, true);
  optDom.window.close();
}

{
  const recoveryDom = new JSDOM(
    `<ytmusic-player><video id="artwork"></video><div id="movie_player"><video class="video-stream html5-main-video"></video></div></ytmusic-player>`
  );
  const recoveryDoc = recoveryDom.window.document;
  Object.defineProperty(recoveryDoc, "hidden", { value: false, configurable: true });
  const recoveryVideo = recoveryDoc.querySelector<HTMLVideoElement>("#movie_player video")!;
  const artwork = recoveryDoc.getElementById("artwork")!;
  let paused = false;
  let playCalls = 0;
  const seeks: number[] = [];
  let poll: (() => void) | undefined;
  let now = 100000;
  const originalNow = Date.now;
  const recoveryApi: VideoQualityPlayer = {
    loadVideoByPlayerVars: () => {},
    getVideoData: () => ({ video_id: "stalled-video" }),
    getAvailableQualityLevels: () => ["hd2160", "hd1080", "auto"],
    getPlayerState: () => 5,
    getCurrentTime: () => 0,
    seekTo: seconds => seeks.push(seconds),
    playVideo: () => {
      playCalls++;
    },
  };
  Object.assign(recoveryDoc.querySelector("ytmusic-player")!, { getPlayer: () => recoveryApi });
  Object.defineProperty(recoveryVideo, "paused", { get: () => paused });
  Object.defineProperty(artwork, "paused", { get: () => false });
  const recoveryWindow = {
    setInterval: (callback: () => void) => {
      poll = callback;
      return 1;
    },
    clearInterval: () => {},
  } as unknown as Window;
  Date.now = () => now;
  const stopRecovery = startVideoQualityPlayer(recoveryDoc, recoveryWindow);
  try {
    recoveryDoc.dispatchEvent(
      new recoveryDom.window.CustomEvent(VIDEO_QUALITY_SETTINGS_EVENT, {
        detail: JSON.stringify({ isHighResolutionVideoEnabled: true }),
      })
    );
    await settle();
    const tick = async () => {
      now += 1000;
      poll!();
      await settle();
    };
    const pause = () => {
      paused = true;
      recoveryVideo.dispatchEvent(new recoveryDom.window.Event("pause"));
    };
    recoveryVideo.pause = pause;
    await tick();
    await tick();
    recoveryVideo.pause();
    artwork.dispatchEvent(new recoveryDom.window.Event("loadedmetadata"));
    for (let i = 0; i < 4; i++) await tick();
    assert.deepEqual(seeks, [], "disable-autoplay pause must not be mistaken for a frozen startup");
    assert.equal(playCalls, 0, "stale cued state and playing artwork must not override the main video's pause");

    (recoveryApi.loadVideoByPlayerVars as () => void)();
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(playCalls, 0, "a new load must not resume media that has no playback request");

    paused = false;
    (recoveryApi.loadVideoByPlayerVars as () => void)();
    await tick();
    await tick();
    await tick();
    pause();
    paused = false;
    await tick();
    assert.equal(playCalls, 0, "pause followed by resume between polls must cancel previous frozen samples");
    artwork.dispatchEvent(new recoveryDom.window.Event("pause"));
    await tick();
    await tick();
    assert.deepEqual(seeks, [0], "an intended playback attempt with frozen time still recovers");
    assert.equal(playCalls, 1, "unrelated artwork pauses must not cancel real playback recovery");
    await tick();
    assert.equal(playCalls, 1, "recovery remains limited to one attempt per load");
  } finally {
    stopRecovery();
    Date.now = originalNow;
    recoveryDom.window.close();
  }
}

const reads: ((value: unknown) => void)[] = [];
const storageListeners = new Set<(changes: Record<string, unknown>, area: string) => void>();
Object.assign(globalThis, {
  document: doc,
  CustomEvent: dom.window.CustomEvent,
  chrome: {
    storage: {
      local: { get: () => new Promise(resolve => reads.push(resolve)) },
      onChanged: {
        addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => storageListeners.add(fn),
        removeListener: (fn: (changes: Record<string, unknown>, area: string) => void) => storageListeners.delete(fn),
      },
    },
  },
});
const published: unknown[] = [];
doc.addEventListener(VIDEO_QUALITY_SETTINGS_EVENT, event => {
  published.push(JSON.parse((event as CustomEvent<string>).detail));
});
const stopStorage = startVideoQualitySettingsBridge();
doc.dispatchEvent(new dom.window.Event(VIDEO_QUALITY_REQUEST_EVENT));
reads[1]({ preferredVideoQuality: "hd2160" });
await settle();
reads[0]({ preferredVideoQuality: "hd720" });
await settle();
assert.deepEqual(published, [{ ...defaults, preferredVideoQuality: "hd2160" }]);
for (const fn of storageListeners) fn({ otherSetting: {} }, "local");
assert.equal(reads.length, 2);
for (const fn of storageListeners) fn({ preferredVideoQuality: {} }, "local");
assert.equal(reads.length, 3);
stopStorage();
reads[2]({});
await settle();
assert.equal(published.length, 1);
assert.equal(storageListeners.size, 0);
Object.assign(chrome.storage.local, { get: () => Promise.reject(new Error("storage unavailable")) });
const stopFailedStorage = startVideoQualitySettingsBridge();
await settle();
doc.dispatchEvent(new dom.window.Event(VIDEO_QUALITY_REQUEST_EVENT));
await settle();
assert.equal(warningCount("Failed to publish stored settings"), 1);
stopFailedStorage();
dom.window.close();
console.log("videoQuality selfcheck passed");

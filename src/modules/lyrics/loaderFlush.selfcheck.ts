import { strict as assert } from "node:assert";
import {
  cancelScheduledLoaderFlush,
  type LoaderFlushRuntime,
  scheduleLoaderFlush,
} from "@modules/lyrics/loaderFlush";

function createFakeRuntime(visibilityState: DocumentVisibilityState = "visible") {
  let nextId = 1;
  const rafs = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { fn: () => void; ms: number }>();

  const runtime: LoaderFlushRuntime = {
    get visibilityState() {
      return visibilityState;
    },
    requestAnimationFrame(callback) {
      const id = nextId++;
      rafs.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
    setTimeout(callback, ms) {
      const id = nextId++;
      timers.set(id, { fn: callback, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  return {
    runtime,
    rafs,
    timers,
    setVisibility(next: DocumentVisibilityState) {
      visibilityState = next;
    },
    fireNextRaf() {
      const first = rafs.entries().next();
      assert.equal(first.done, false, "expected a pending rAF");
      const [id, cb] = first.value;
      rafs.delete(id);
      cb(16);
    },
    fireNextTimer() {
      const first = timers.entries().next();
      assert.equal(first.done, false, "expected a pending timer");
      const [id, entry] = first.value;
      timers.delete(id);
      entry.fn();
    },
  };
}

// 1. Hidden document flushes synchronously with zero timers or rAFs
{
  const fake = createFakeRuntime("hidden");
  let count = 0;
  scheduleLoaderFlush(() => {
    count += 1;
  }, undefined, fake.runtime);
  assert.equal(count, 1, "hidden document should flush immediately");
  assert.equal(fake.rafs.size, 0, "hidden document should not schedule rAF");
  assert.equal(fake.timers.size, 0, "hidden document should not schedule fallback timer");
}

// 2. Visible document waits for rAF, flushes once, and clears fallback timer
{
  const fake = createFakeRuntime("visible");
  let count = 0;
  scheduleLoaderFlush(() => {
    count += 1;
  }, undefined, fake.runtime, 64);
  assert.equal(count, 0, "visible document should wait for next animation frame");
  assert.equal(fake.rafs.size, 1);
  assert.equal(fake.timers.size, 1);

  fake.fireNextRaf();
  assert.equal(count, 1, "rAF should trigger flush once");
  assert.equal(fake.timers.size, 0, "rAF should cancel fallback timer");
}

// 3. Occluded document (visibilityState === "visible" with stalled rAF) flushes via fallback timer and cancels rAF
{
  const fake = createFakeRuntime("visible");
  let count = 0;
  scheduleLoaderFlush(() => {
    count += 1;
  }, undefined, fake.runtime, 64);
  assert.equal(fake.rafs.size, 1);
  assert.equal(fake.timers.size, 1);

  fake.fireNextTimer();
  assert.equal(count, 1, "fallback timer should flush when rAF stalls");
  assert.equal(fake.rafs.size, 0, "fallback timer should cancel stalled rAF");
}

// 4. Aborting the signal cancels both rAF and fallback timer without flushing
{
  const fake = createFakeRuntime("visible");
  const controller = new AbortController();
  let count = 0;
  scheduleLoaderFlush(() => {
    count += 1;
  }, controller.signal, fake.runtime, 64);
  assert.equal(fake.rafs.size, 1);
  assert.equal(fake.timers.size, 1);

  controller.abort();
  assert.equal(count, 0, "abort should prevent flush");
  assert.equal(fake.rafs.size, 0, "abort should cancel pending rAF");
  assert.equal(fake.timers.size, 0, "abort should cancel pending fallback timer");
}

// 5. Rescheduling or explicit cancel drops the previous pending flush
{
  const fake = createFakeRuntime("visible");
  let firstCount = 0;
  let secondCount = 0;
  scheduleLoaderFlush(() => {
    firstCount += 1;
  }, undefined, fake.runtime, 64);
  scheduleLoaderFlush(() => {
    secondCount += 1;
  }, undefined, fake.runtime, 64);
  assert.equal(fake.rafs.size, 1, "rescheduling should replace previous rAF");
  assert.equal(fake.timers.size, 1, "rescheduling should replace previous timer");

  fake.fireNextRaf();
  assert.equal(firstCount, 0, "superseded flush must not run");
  assert.equal(secondCount, 1, "latest flush must run");

  scheduleLoaderFlush(() => {
    secondCount += 1;
  }, undefined, fake.runtime, 64);
  cancelScheduledLoaderFlush();
  assert.equal(fake.rafs.size, 0, "explicit cancel should clear rAF");
  assert.equal(fake.timers.size, 0, "explicit cancel should clear timer");
}

console.log("loaderFlush self-check passed");

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  decideCrashAction,
  createRenderProcessGoneHandler,
  CRASH_HISTORY_KEY,
  CRASH_WINDOW_MS,
  MAX_RELAUNCHES_IN_WINDOW,
} = require("../../app/utils/crashRecovery");

const NOW = 1_000_000_000_000;

describe("decideCrashAction", () => {
  it("relaunches on a first genuine crash", () => {
    for (const reason of ["crashed", "oom", "abnormal-exit"]) {
      const result = decideCrashAction(reason, [], NOW);
      assert.strictEqual(result.shouldRelaunch, true, reason);
      assert.strictEqual(result.rationale, "relaunch");
      assert.deepStrictEqual(result.recentCrashes, [NOW]);
    }
  });

  it("does not relaunch on deliberate terminations or startup failures", () => {
    for (const reason of ["clean-exit", "killed", "launch-failed", "integrity-failure"]) {
      const result = decideCrashAction(reason, [], NOW);
      assert.strictEqual(result.shouldRelaunch, false, reason);
      assert.strictEqual(result.rationale, "not-relaunchable");
    }
  });

  it("does not record a crash for non-relaunchable reasons", () => {
    const result = decideCrashAction("killed", [NOW - 1000], NOW);
    assert.deepStrictEqual(result.recentCrashes, [NOW - 1000]);
  });

  it("stops relaunching once the cap is exceeded within the window", () => {
    let history = [];
    for (let i = 0; i < MAX_RELAUNCHES_IN_WINDOW; i++) {
      const result = decideCrashAction("crashed", history, NOW + i);
      assert.strictEqual(result.shouldRelaunch, true, `crash ${i + 1}`);
      history = result.recentCrashes;
    }

    const overCap = decideCrashAction("crashed", history, NOW + MAX_RELAUNCHES_IN_WINDOW);
    assert.strictEqual(overCap.shouldRelaunch, false);
    assert.strictEqual(overCap.rationale, "crash-loop");
  });

  it("relaunches again once old crashes fall outside the window", () => {
    const stale = [NOW - CRASH_WINDOW_MS, NOW - CRASH_WINDOW_MS - 5000];
    const result = decideCrashAction("crashed", stale, NOW);
    assert.strictEqual(result.shouldRelaunch, true);
    assert.deepStrictEqual(result.recentCrashes, [NOW]);
  });

  it("discards malformed persisted history instead of throwing", () => {
    for (const bad of [null, undefined, "not-an-array", { 0: NOW }, [NaN, "x", null, Infinity]]) {
      const result = decideCrashAction("crashed", bad, NOW);
      assert.strictEqual(result.shouldRelaunch, true);
      assert.deepStrictEqual(result.recentCrashes, [NOW]);
    }
  });

  it("drops future timestamps from clock skew", () => {
    const result = decideCrashAction("crashed", [NOW + 60_000], NOW);
    assert.deepStrictEqual(result.recentCrashes, [NOW]);
  });
});

function makeHarness({ withMainWindow = true, profileSurfaces = [] } = {}) {
  const calls = [];
  const store = new Map();
  const mainWindow = withMainWindow
    ? { webContents: { id: 1 }, isDestroyed: () => false, close: () => calls.push("close-main") }
    : null;
  const windowsByContents = new Map();
  const handler = createRenderProcessGoneHandler({
    app: {
      relaunch: () => calls.push("relaunch"),
      exit: () => calls.push("exit"),
      quit: () => calls.push("quit"),
    },
    BrowserWindow: {
      fromWebContents: (wc) => (wc === mainWindow?.webContents ? mainWindow : windowsByContents.get(wc) ?? null),
    },
    getMainWindow: () => mainWindow,
    getProfileViewManager: () =>
      profileSurfaces.length
        ? { isPrimaryProfileSurface: (event) => profileSurfaces.includes(event.sender) }
        : null,
    settingsStore: {
      get: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
      set: (key, value) => store.set(key, value),
    },
    now: () => NOW,
  });
  const auxWindow = (id) => {
    const wc = { id };
    const win = { isDestroyed: () => false, close: () => calls.push(`close-${id}`) };
    windowsByContents.set(wc, win);
    return wc;
  };
  return { handler, calls, store, mainWindow, auxWindow };
}

describe("createRenderProcessGoneHandler", () => {
  it("relaunches when the main window's renderer crashes", () => {
    const { handler, calls, store, mainWindow } = makeHarness();
    handler({}, mainWindow.webContents, { reason: "crashed" });
    assert.deepStrictEqual(calls, ["relaunch", "exit"]);
    assert.deepStrictEqual(store.get(CRASH_HISTORY_KEY), [NOW]);
  });

  it("quits when the main window's renderer is killed", () => {
    const { handler, calls, mainWindow } = makeHarness();
    handler({}, mainWindow.webContents, { reason: "killed" });
    assert.deepStrictEqual(calls, ["quit"]);
  });

  it("treats a multi-account profile view as Teams", () => {
    const profileView = { id: 7 };
    const { handler, calls } = makeHarness({ profileSurfaces: [profileView] });
    handler({}, profileView, { reason: "oom" });
    assert.deepStrictEqual(calls, ["relaunch", "exit"]);
  });

  it("closes only the auxiliary window when its renderer crashes", () => {
    const { handler, calls, store, auxWindow } = makeHarness();
    const toast = auxWindow(42);
    handler({}, toast, { reason: "crashed" });
    assert.deepStrictEqual(calls, ["close-42"]);
    assert.strictEqual(store.has(CRASH_HISTORY_KEY), false, "aux crashes must not count towards the loop cap");
  });

  it("does not quit the app when an auxiliary renderer exits cleanly", () => {
    const { handler, calls, auxWindow } = makeHarness();
    handler({}, auxWindow(5), { reason: "clean-exit" });
    assert.deepStrictEqual(calls, ["close-5"]);
  });

  it("leaves the app running for a gone renderer that has no window of its own", () => {
    const { handler, calls } = makeHarness();
    handler({}, { id: 99 }, { reason: "crashed" });
    assert.deepStrictEqual(calls, []);
  });

  it("falls back to Teams handling when there is no main window yet", () => {
    const { handler, calls } = makeHarness({ withMainWindow: false });
    handler({}, { id: 3 }, { reason: "crashed" });
    assert.deepStrictEqual(calls, ["relaunch", "exit"]);
  });

  it("quits instead of relaunching once the crash-loop cap is hit", () => {
    const { handler, calls, store, mainWindow } = makeHarness();
    store.set(CRASH_HISTORY_KEY, Array.from({ length: MAX_RELAUNCHES_IN_WINDOW }, (_, i) => NOW - 1000 - i));
    handler({}, mainWindow.webContents, { reason: "crashed" });
    assert.deepStrictEqual(calls, ["quit"]);
  });

  it("still acts when the settings store throws", () => {
    const { handler, calls, mainWindow, store } = makeHarness();
    store.get = () => {
      throw new Error("corrupt");
    };
    handler({}, mainWindow.webContents, { reason: "crashed" });
    assert.deepStrictEqual(calls, ["relaunch", "exit"]);
  });
});

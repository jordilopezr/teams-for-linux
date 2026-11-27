"use strict";

// Reacting to a gone renderer process (`app.on("render-process-gone")`).
//
// The event fires for every renderer the app owns, not just Teams: toasts,
// the PIN and touch prompts, the screen-share picker, the GPU info and
// documentation windows, popups. Only a gone *Teams* renderer (the main
// window's root webContents or a multi-account profile view) leaves the app
// unusable; an auxiliary window crashing should cost that window alone, not
// the user's call.
//
// For Teams itself the app must terminate either way, and the question is
// whether to relaunch a fresh instance. Only genuine crashes are relaunched;
// deliberate terminations ('clean-exit', 'killed' — shutdown, user kill, the
// OOM killer's SIGKILL) and unrecoverable startup failures ('launch-failed',
// 'integrity-failure') are not, since relaunching would either fight the
// terminator or fail again immediately.
//
// A sliding window of recent crash timestamps, persisted in the settings
// store so it survives the relaunch, caps relaunches so a renderer that dies
// on every start (e.g. broken GPU drivers) cannot loop forever.

const RELAUNCHABLE_REASONS = new Set(["crashed", "oom", "abnormal-exit"]);
const CRASH_WINDOW_MS = 5 * 60 * 1000;
const MAX_RELAUNCHES_IN_WINDOW = 3;
const CRASH_HISTORY_KEY = "crashRecovery.recentCrashes";

/**
 * Decides whether the app should relaunch after the Teams renderer went away.
 *
 * @param {string|undefined} reason - `details.reason` from `render-process-gone`.
 * @param {unknown} previousCrashes - Persisted crash timestamps (ms since epoch);
 *   non-array or non-numeric entries are discarded defensively since the
 *   value round-trips through a settings store.
 * @param {number} [now] - Current time in ms, injectable for tests.
 * @returns {{ shouldRelaunch: boolean, rationale: "relaunch"|"not-relaunchable"|"crash-loop", recentCrashes: number[] }}
 *   `recentCrashes` is the pruned history (including this crash when the
 *   reason is relaunchable) for the caller to persist.
 */
function decideCrashAction(reason, previousCrashes, now = Date.now()) {
  const history = (Array.isArray(previousCrashes) ? previousCrashes : []).filter(
    (ts) => typeof ts === "number" && Number.isFinite(ts) && ts <= now && now - ts < CRASH_WINDOW_MS
  );

  if (!RELAUNCHABLE_REASONS.has(reason)) {
    return { shouldRelaunch: false, rationale: "not-relaunchable", recentCrashes: history };
  }

  history.push(now);

  if (history.length > MAX_RELAUNCHES_IN_WINDOW) {
    return { shouldRelaunch: false, rationale: "crash-loop", recentCrashes: history };
  }

  return { shouldRelaunch: true, rationale: "relaunch", recentCrashes: history };
}

/**
 * Builds the `render-process-gone` listener. Dependencies are injected so the
 * routing can be unit-tested without Electron.
 *
 * @param {object} deps
 * @param {{ relaunch: Function, exit: Function, quit: Function }} deps.app
 * @param {{ fromWebContents: Function }} deps.BrowserWindow
 * @param {() => object|null} deps.getMainWindow - The main BrowserWindow, if any.
 * @param {() => object|null} deps.getProfileViewManager - The multi-account
 *   ProfileViewManager, or null when the feature is off.
 * @param {{ get: Function, set: Function }} deps.settingsStore
 * @param {() => number} [deps.now]
 * @returns {(event: unknown, webContents: object, details: { reason?: string, exitCode?: number }) => void}
 */
function createRenderProcessGoneHandler({
  app,
  BrowserWindow,
  getMainWindow,
  getProfileViewManager,
  settingsStore,
  now = Date.now,
}) {
  function isTeamsSurface(webContents) {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      // No main window to protect (startup or shutdown): keep the old,
      // conservative behaviour of treating the renderer as Teams.
      return true;
    }
    if (webContents === mainWindow.webContents) return true;
    const viewManager = getProfileViewManager();
    return Boolean(viewManager?.isPrimaryProfileSurface({ sender: webContents }));
  }

  function closeAuxiliaryWindow(webContents, reason) {
    let owner = null;
    try {
      owner = BrowserWindow.fromWebContents(webContents);
    } catch {
      // Contents already torn down; nothing left to close.
    }
    const mainWindow = getMainWindow();
    if (owner && owner !== mainWindow && !owner.isDestroyed()) {
      console.warn("[CrashRecovery] Auxiliary renderer gone; closing its window", { reason });
      owner.close();
      return;
    }
    // A webview guest or popup without its own window: the host stays up.
    console.warn("[CrashRecovery] Auxiliary renderer gone; leaving the app running", { reason });
  }

  return function onRenderProcessGone(_event, webContents, details) {
    const reason = details?.reason;
    console.error(`render-process-gone ${JSON.stringify(details)}`);

    if (!isTeamsSurface(webContents)) {
      closeAuxiliaryWindow(webContents, reason);
      return;
    }

    let previousCrashes = [];
    try {
      previousCrashes = settingsStore.get(CRASH_HISTORY_KEY, []);
    } catch (error) {
      console.error("[CrashRecovery] Failed to read crash history", { message: error.message });
    }

    const { shouldRelaunch, rationale, recentCrashes } = decideCrashAction(reason, previousCrashes, now());

    try {
      settingsStore.set(CRASH_HISTORY_KEY, recentCrashes);
    } catch (error) {
      console.error("[CrashRecovery] Failed to persist crash history", { message: error.message });
    }

    if (shouldRelaunch) {
      console.warn("[CrashRecovery] Teams renderer gone; relaunching app", { reason });
      app.relaunch();
      app.exit();
      return;
    }

    if (rationale === "crash-loop") {
      console.error("[CrashRecovery] Too many renderer crashes; quitting to avoid a relaunch loop", {
        crashes: recentCrashes.length,
        windowMinutes: CRASH_WINDOW_MS / 60000,
      });
    }
    app.quit();
  };
}

module.exports = {
  decideCrashAction,
  createRenderProcessGoneHandler,
  CRASH_HISTORY_KEY,
  CRASH_WINDOW_MS,
  MAX_RELAUNCHES_IN_WINDOW,
};

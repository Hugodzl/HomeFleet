/**
 * The upgrade flow: the verify-then-confirm dialog, the rollout stepper's
 * polling, the "Restarting…" banner, the page reload after the daemon
 * changed under it, and "Check for updates". The two POSTs (prepare and
 * start) always carry the per-boot token (see api.js) and are the page's only
 * mutations. All decisions live in view-model.js; this file wires them to the
 * DOM.
 */
import { getJson, postJson } from "./api.js";
import { el } from "./dom.js";
import { renderRollout } from "./rollout-ui.js";
import {
  checkSummary,
  confirmSummary,
  currentRollout,
  progressTitle,
  reloadDecision,
  restartBannerState,
  shouldKeepWatching,
  startOutcome,
} from "./view-model.js";

const PROGRESS_POLL_MS = 2000;
const RELOAD_KEY = "homefleet-last-reload-at";

function lastReloadAt() {
  try {
    return Number(sessionStorage.getItem(RELOAD_KEY)) || 0;
  } catch {
    return 0;
  }
}

/**
 * @param {{
 *   getLatest: () => ({status: any, rows: any[]} | undefined),
 *   refreshNow: () => Promise<void>,
 * }} deps
 */
export function createUpgradeUi({ getLatest, refreshNow }) {
  const dialog = () => document.getElementById("upgrade-dialog");
  const forceBox = () => document.getElementById("upgrade-force");
  const alertBanner = () => document.getElementById("banner");
  let progressTimer;
  let loadedVersion;
  let restarting = false;
  let confirmedSelfOrFleet = false;
  let confirmedAt = 0;
  let sawDown = false; // a poll failed while restarting
  let badToken = false;
  let action; // the open dialog's { kind, row, prepared, error }

  /** Reloads when the view model says so; remembers when, across the reload. */
  function maybeReload(statusVersion) {
    const now = Date.now();
    if (
      !reloadDecision({
        loadedVersion,
        statusVersion,
        badToken,
        lastReloadAt: lastReloadAt(),
        now,
      })
    ) {
      return;
    }
    try {
      sessionStorage.setItem(RELOAD_KEY, String(now));
    } catch {
      // no storage: the page may reload more often, but never loops faster
      // than the poll interval allows
    }
    location.reload();
  }

  function noteBadToken(error) {
    if (error?.code === "bad-token") {
      badToken = true;
      maybeReload(loadedVersion);
    }
  }

  function showRestarting() {
    restarting = true;
    const banner = alertBanner();
    banner.textContent = "Restarting… this page reloads when the node is back";
    banner.classList.add("info");
    banner.hidden = false;
  }

  /** Applies restartBannerState; clears a banner that no longer applies. */
  function syncRestarting(rollout, pollFailed) {
    if (restartBannerState({ confirmedSelfOrFleet, rollout, pollFailed })) {
      showRestarting();
    } else if (restarting && !sawDown) {
      restarting = false;
      const banner = alertBanner();
      banner.classList.remove("info");
      banner.hidden = true;
    }
  }

  // ---- verify-then-confirm dialog ----

  /** Redraws the dialog body from `action` (a pure view of confirmSummary). */
  function renderDialog() {
    const { status, rows } = getLatest();
    const { kind, row, prepared, error } = action;
    const peers =
      kind === "node"
        ? [row]
        : kind === "fleet"
          ? rows.filter((r) => !r.isSelf)
          : [];
    const self = {
      included: kind !== "node",
      version: status.daemonVersion,
      activeJobs: status.activeJobs,
    };
    const summary = confirmSummary({
      prepared,
      error,
      peers,
      self,
      forceSelf: forceBox().checked,
    });
    document.getElementById("upgrade-title").textContent = summary.title;
    document
      .getElementById("upgrade-lines")
      .replaceChildren(...summary.lines.map((line) => el("p", line)));
    document.getElementById("upgrade-force-row").hidden = !(
      prepared !== undefined &&
      self.included &&
      self.activeJobs > 0
    );
    document.getElementById("upgrade-confirm").disabled = !summary.canConfirm;
  }

  async function open(kind, row) {
    action = { kind, row };
    forceBox().checked = false;
    document.getElementById("upgrade-title").textContent = "Verifying…";
    document.getElementById("upgrade-lines").replaceChildren();
    document.getElementById("upgrade-force-row").hidden = true;
    document.getElementById("upgrade-confirm").disabled = true;
    if (!dialog().open) {
      dialog().showModal();
    }
    const mine = action;
    try {
      mine.prepared = await postJson("/control/upgrade/prepare", {});
    } catch (error) {
      noteBadToken(error);
      mine.error = error instanceof Error ? error.message : "request failed";
    }
    if (action === mine && dialog().open) {
      renderDialog();
    }
  }

  function startBody() {
    const version = action.prepared.target;
    const force = forceBox().checked;
    if (action.kind === "fleet") {
      return {
        targets: "fleet",
        version,
        ...(force ? { forceLocal: true } : {}),
      };
    }
    if (action.kind === "node") {
      return { targets: [action.row.fullId], includeSelf: false, version };
    }
    return { targets: "self", version, ...(force ? { force: true } : {}) };
  }

  async function confirm() {
    document.getElementById("upgrade-confirm").disabled = true;
    const includesSelf = action.kind !== "node";
    // Stamped before the POST so the new rollout record is never older than it.
    confirmedAt = Date.now();
    confirmedSelfOrFleet = false;
    try {
      await postJson("/control/upgrade", startBody());
      dialog().close();
      // This daemon may restart itself; a failing poll then means "restarting".
      confirmedSelfOrFleet = includesSelf;
      startProgress();
    } catch (error) {
      noteBadToken(error);
      const outcome = startOutcome({
        status: error?.status,
        code: error?.code,
        message: error instanceof Error ? error.message : "request failed",
      });
      if (outcome.kind === "already-running") {
        // Someone else's rollout: show it as-is, not as ours.
        confirmedAt = 0;
        dialog().close();
        startProgress();
      } else {
        action.error = outcome.message;
        renderDialog();
      }
    }
  }

  // ---- rollout progress ----

  async function pollProgress() {
    try {
      const body = await getJson("/control/upgrades");
      // The daemon may answer with the record of an old, finished rollout.
      const rollout = currentRollout(body.rollout, confirmedAt);
      document.getElementById("upgrade-progress").hidden = rollout === null;
      if (rollout) {
        document.getElementById("upgrade-progress-title").textContent =
          progressTitle(rollout);
      }
      renderRollout(document.getElementById("upgrade-progress-body"), rollout);
      syncRestarting(rollout, false);
      const keepWatching = shouldKeepWatching({
        confirmedSelfOrFleet,
        confirmedAt,
        now: Date.now(),
        rollout: body.rollout,
      });
      if (keepWatching) {
        progressTimer = setTimeout(pollProgress, PROGRESS_POLL_MS);
      } else {
        progressTimer = undefined;
        confirmedSelfOrFleet = false;
        confirmedAt = 0;
      }
    } catch {
      // The daemon is going down for its own restart, or hiccuped: keep
      // polling until the main refresh loop reloads the page or it answers.
      syncRestarting(null, true);
      progressTimer = setTimeout(pollProgress, PROGRESS_POLL_MS);
    }
  }

  function startProgress() {
    clearTimeout(progressTimer);
    pollProgress();
  }

  /**
   * "Check for updates": the uncached release lookup. The daemon stores its
   * answer behind the banner too, so the refresh right after shows it.
   */
  async function checkForUpdates() {
    const button = document.getElementById("check-updates");
    const result = document.getElementById("check-result");
    button.disabled = true;
    result.textContent = "Checking…";
    result.hidden = false;
    try {
      result.textContent = checkSummary(
        await getJson("/control/upgrade/check"),
      );
    } catch (error) {
      result.textContent = checkSummary(
        error instanceof Error ? error : new Error("request failed"),
      );
    } finally {
      button.disabled = false;
    }
    await refreshNow();
  }

  document.getElementById("upgrade-confirm").addEventListener("click", () => {
    confirm();
  });
  document.getElementById("upgrade-cancel").addEventListener("click", () => {
    dialog().close();
  });
  forceBox().addEventListener("change", () => {
    if (action?.prepared !== undefined || action?.error !== undefined) {
      renderDialog();
    }
  });
  document.getElementById("check-updates").addEventListener("click", () => {
    checkForUpdates();
  });
  document.getElementById("upgrade-all").addEventListener("click", () => {
    open("fleet");
  });

  return {
    open,
    /** A rollout may already be running (started elsewhere or before a reload). */
    watch: pollProgress,
    /**
     * Called after each successful poll. Returns whether the error banner
     * may be hidden (it may not while a restart is being waited out).
     */
    onRefreshOk(status) {
      loadedVersion ??= status.daemonVersion;
      if (restarting && sawDown) {
        // The daemon came back from a restart: its per-boot token changed even
        // if the version did not, so this page's copy is dead either way.
        badToken = true;
      }
      maybeReload(status.daemonVersion);
      return !restarting;
    },
    /** Called when a poll failed. Returns true when it is a restart, not an error. */
    onRefreshFailed() {
      if (restarting) {
        sawDown = true;
        showRestarting();
        return true;
      }
      return false;
    },
  };
}

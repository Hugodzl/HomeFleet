/**
 * Dashboard entry point: polls the control API and renders it. Read-only
 * except for the upgrade flow (upgrade-ui.js; the one POST helper lives in
 * api.js). Every value reaches the DOM through textContent, never through a
 * raw-HTML sink. Both rules are enforced by ../assets.scan.test.ts; the
 * page's CSP backs them up. All decisions live in view-model.js; the render
 * modules (fleet-ui, jobs-ui, rollout-ui) and this file only wire them to
 * the DOM.
 *
 * A poll patches the page in place (see dom.js) and skips a section while a
 * text field inside it has focus, so an edit form is never wiped mid-typing.
 */
import { getJson } from "./api.js";
import { hasFocusedFormControl } from "./dom.js";
import {
  createFleetTable,
  renderSummary,
  renderUpgradeBanner,
} from "./fleet-ui.js";
import { createJobsTable } from "./jobs-ui.js";
import { createUpgradeUi } from "./upgrade-ui.js";
import { fleetRows, helpText, jobRows } from "./view-model.js";

const POLL_MS = 3000;
let lastSuccessAt;
let timer;
let latest; // { status, rows } from the last successful poll

const upgradeUi = createUpgradeUi({
  getLatest: () => latest,
  async refreshNow() {
    await refresh();
    schedule();
  },
});
const fleetEl = document.getElementById("fleet");
const jobsEl = document.getElementById("jobs");
const fleetTable = createFleetTable(fleetEl, {
  onUpgrade: (row) => upgradeUi.open(row.isSelf ? "self" : "node", row),
});
const jobsTable = createJobsTable(jobsEl);

function render(status, nodes, jobs, now) {
  const rows = fleetRows(status, nodes);
  latest = { status, rows };
  renderSummary(rows);
  renderUpgradeBanner(rows, status.availableUpgrade);
  if (!hasFocusedFormControl(fleetEl)) {
    fleetTable.render(rows);
  }
  if (!hasFocusedFormControl(jobsEl)) {
    jobsTable.render(jobRows(jobs, now));
  }
}

async function refresh() {
  const banner = document.getElementById("banner");
  try {
    const [status, nodes, jobs] = await Promise.all([
      getJson("/control/status?dashboard=1"),
      getJson("/control/nodes"),
      getJson("/control/jobs"),
    ]);
    const now = Date.now();
    const mayHideBanner = upgradeUi.onRefreshOk(status);
    render(status, nodes.nodes, jobs, now);
    lastSuccessAt = now;
    if (mayHideBanner) {
      banner.hidden = true;
    }
    document.getElementById("updated").textContent =
      `Updated ${new Date(now).toLocaleTimeString()}`;
  } catch (error) {
    if (upgradeUi.onRefreshFailed()) {
      return;
    }
    banner.classList.remove("info");
    const last =
      lastSuccessAt === undefined
        ? "never"
        : new Date(lastSuccessAt).toLocaleTimeString();
    banner.textContent = `Daemon unreachable (${error instanceof Error ? error.message : "request failed"}). Last update: ${last}. Retrying…`;
    banner.hidden = false;
  }
}

function schedule() {
  clearTimeout(timer);
  if (!document.hidden) {
    timer = setTimeout(async () => {
      await refresh();
      schedule();
    }, POLL_MS);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearTimeout(timer);
  } else {
    refresh().then(schedule);
  }
});
document.getElementById("refresh").addEventListener("click", () => {
  refresh().then(schedule);
});
for (const node of document.querySelectorAll("[data-help]")) {
  node.title = helpText(node.dataset.help ?? "");
}
refresh().then(schedule);
upgradeUi.watch();

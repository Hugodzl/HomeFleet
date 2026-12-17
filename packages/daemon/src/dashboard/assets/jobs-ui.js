/**
 * The merged jobs table: jobs this node ran for peers (in) and jobs it sent
 * out (out), newest first. Rows patch in place like the fleet table.
 */
import {
  createTable,
  el,
  keyedList,
  markRow,
  setAttr,
  setClass,
  setText,
} from "./dom.js";
import { jobStatusKind } from "./view-model.js";

function createJobRow() {
  const tr = el("tr", undefined, "job-row");
  const cell = (label, className) => {
    const td = el("td", undefined, className);
    td.dataset.label = label;
    return td;
  };
  const dirCell = cell("Direction", "cell-dir");
  const dir = el("span", "", "dir");
  dirCell.append(dir);
  const jobCell = cell("Job", "cell-job");
  const typeCell = cell("Type", "cell-type");
  const peerCell = cell("Peer", "cell-peer");
  const repoCell = cell("Repo", "cell-repo");
  const statusCell = cell("Status", "cell-status");
  const status = el("span", "", "pill");
  const note = el("span", "", "status-note muted");
  statusCell.append(status, note);
  const whenCell = cell("When", "cell-when");
  const when = el("span", "", "when");
  const timing = el("span", "", "timing muted");
  whenCell.append(when, timing);
  const detailCell = cell("Detail", "cell-detail");
  tr.append(
    dirCell,
    jobCell,
    typeCell,
    peerCell,
    repoCell,
    statusCell,
    whenCell,
    detailCell,
  );
  markRow(tr);
  return {
    el: tr,
    /** @param {import("./view-model.js").JobRow} row */
    update(row) {
      setText(dir, row.dir === "in" ? "← in" : "→ out");
      setClass(dir, `dir dir-${row.dir}`);
      setAttr(
        dir,
        "title",
        row.dir === "in"
          ? "A peer sent this job here"
          : "This node sent this job to a peer",
      );
      setText(jobCell, row.jobId);
      setText(typeCell, row.type);
      setText(peerCell, row.peer);
      setText(repoCell, row.repoId);
      setText(status, row.status);
      setClass(status, `pill pill-${jobStatusKind(row.status)}`);
      setText(note, row.statusNote);
      note.hidden = row.statusNote === "";
      setText(when, row.when);
      setText(timing, row.timing);
      timing.hidden = row.timing === "";
      setText(detailCell, row.detail);
    },
  };
}

/** @param {Element} container */
export function createJobsTable(container) {
  const table = createTable(container, "jobs");
  const list = keyedList(table.tbody, createJobRow);
  return {
    /** @param {import("./view-model.js").JobRow[]} rows */
    render(rows) {
      table.setEmpty(
        rows.length === 0 ? "No jobs since the daemon started." : undefined,
      );
      list.sync(rows);
    },
  };
}

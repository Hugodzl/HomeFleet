/**
 * The top bar's fleet summary, the upgrade banner and the fleet table. The
 * table renders every node (this one included) with ONE row component,
 * createNodeRow, so a future node detail page can reuse it. All decisions
 * (pill text, chips, version parts) come from view-model.js.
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
import {
  fleetSummary,
  modelChips,
  upgradeBanner,
  versionParts,
} from "./view-model.js";

export function renderSummary(rows) {
  const sum = fleetSummary(rows);
  setText(document.getElementById("sum-online"), String(sum.online));
  setText(document.getElementById("sum-offline"), String(sum.offline));
  setText(document.getElementById("sum-jobs"), String(sum.jobs));
}

/**
 * The one upgrade banner. Hidden when no node can take an upgrade.
 * @param {any[]} rows fleetRows output
 * @param {string | undefined} target the available release
 */
export function renderUpgradeBanner(rows, target) {
  const banner = upgradeBanner(rows, target);
  document.getElementById("upgrade-banner").hidden = banner === null;
  if (banner !== null) {
    setText(document.getElementById("upgrade-banner-text"), banner.text);
  }
}

function pill(kind, text) {
  return el("span", text, `pill pill-${kind}`);
}

/**
 * Builds the model chips of one row. Collapsed: the first three plus a
 * "+N more" chip. Expanded: every chip with its full name and a
 * "N models · show fewer" line. The expander is a real button.
 * @param {ReturnType<typeof modelChips>} view
 * @param {{onToggle: () => void}} handlers
 */
function chipList(view, handlers) {
  const wrap = el(
    "div",
    undefined,
    view.expanded ? "models expanded" : "models",
  );
  const list = el("ul", undefined, "chips");
  for (const chip of view.chips) {
    const li = el("li", undefined, chip.warn ? "chip chip-warn" : "chip");
    const name = el("span", chip.id, "chip-name");
    name.title = chip.title;
    li.append(name);
    if (chip.note !== "") {
      li.append(el("span", chip.note, "chip-note"));
    }
    list.append(li);
  }
  let toggle;
  if (view.hidden > 0) {
    const li = el("li");
    toggle = el("button", `+${view.hidden} more`, "chip chip-more");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", `Show ${view.hidden} more models`);
    toggle.addEventListener("click", handlers.onToggle);
    li.append(toggle);
    list.append(li);
  }
  wrap.append(list);
  if (view.expanded) {
    const line = el("p", `${view.summary} · `, "chips-summary");
    toggle = el("button", "show fewer", "linklike");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "true");
    toggle.addEventListener("click", handlers.onToggle);
    line.append(toggle);
    wrap.append(line);
  }
  return { wrap, toggle };
}

/**
 * One node of the fleet table; this node and a peer are the same component.
 * `update(row, expanded)` patches in place: text only when it changed, the
 * chips only when what they show changed, so focus on the row's buttons
 * survives the poll.
 * @param {{onToggle: (key: string) => void, onUpgrade: (row: any) => void}} handlers
 */
export function createNodeRow(handlers) {
  const tr = el("tr", undefined, "node-row");
  let current;
  let chipsKey = "";
  let toggle;

  const nameCell = el("td", undefined, "cell-name");
  nameCell.dataset.label = "Node";
  const nameLine = el("div", undefined, "name-line");
  const name = el("span", "", "node-name");
  const self = el("span", "this node", "tag");
  nameLine.append(name, self);
  const detail = el("div", "", "detail muted");
  nameCell.append(nameLine, detail);

  const statusCell = el("td", undefined, "cell-status");
  statusCell.dataset.label = "Status";
  const pills = el("div", undefined, "pills");
  statusCell.append(pills);
  let pillsKey = "";

  const modelsCell = el("td", undefined, "cell-models");
  modelsCell.dataset.label = "Models";

  const versionCell = el("td", undefined, "cell-version");
  versionCell.dataset.label = "Version";
  const version = el("span", "", "version");
  const arrow = el("span", undefined, "upgrade-arrow");
  // Visually hidden words tell a screen reader what the arrow means.
  const arrowWords = el("span", "upgrade available to ", "sr-only");
  const arrowText = el("span", "");
  arrow.append(arrowWords, arrowText);
  const warn = el("span", "", "version-warn");
  const release = el("span", "", "release muted");
  versionCell.append(version, arrow, warn, release);

  const actionCell = el("td", undefined, "cell-actions");
  const upgrade = el("button", "Upgrade", "btn");
  upgrade.type = "button";
  upgrade.hidden = true;
  upgrade.addEventListener("click", () => handlers.onUpgrade(current));
  actionCell.append(upgrade);

  tr.append(nameCell, statusCell, modelsCell, versionCell, actionCell);
  markRow(tr);

  return {
    el: tr,
    /** Moves focus to the row's current expand/collapse control, if any. */
    focusToggle() {
      toggle?.focus();
    },
    /**
     * @param {any} row a fleetRows entry
     * @param {boolean} expanded
     */
    update(row, expanded) {
      current = row;
      setClass(
        tr,
        `node-row${row.online ? "" : " is-offline"}${row.isSelf ? " is-self" : ""}`,
      );
      setText(name, row.name);
      self.hidden = !row.isSelf;
      // Everything the row leaves out lives in the tooltip on the name.
      name.title = [
        `Device ID ${row.fullId}`,
        row.isSelf || row.detail === "—" ? "" : row.detail,
        row.online ? `executors ${row.executors}` : "",
      ]
        .filter((part) => part !== "")
        .join(" · ");
      setText(detail, row.isSelf ? row.detail : row.online ? row.detail : "");
      detail.hidden = detail.textContent === "";

      const nextPills = JSON.stringify(row.pills);
      if (nextPills !== pillsKey) {
        pillsKey = nextPills;
        pills.replaceChildren(...row.pills.map((p) => pill(p.kind, p.text)));
      }

      const view = modelChips(row.models, expanded);
      const nextChips = JSON.stringify([row.online, view]);
      if (nextChips !== chipsKey) {
        chipsKey = nextChips;
        // A rebuild must not drop keyboard focus from the expand control.
        const hadFocus = modelsCell.contains(document.activeElement);
        if (!row.online || row.models.length === 0) {
          toggle = undefined;
          modelsCell.replaceChildren(
            el("span", row.online ? "none" : "—", "muted"),
          );
        } else {
          const built = chipList(view, {
            onToggle: () => {
              handlers.onToggle(row.key);
            },
          });
          toggle = built.toggle;
          modelsCell.replaceChildren(built.wrap);
        }
        if (hadFocus) {
          toggle?.focus();
        }
      }

      const parts = versionParts(row);
      setText(version, parts.version);
      setText(arrowText, parts.target !== undefined ? `→ ${parts.target}` : "");
      arrow.hidden = parts.target === undefined;
      setText(warn, parts.warn ?? "");
      warn.hidden = parts.warn === undefined;
      setText(release, row.release);
      release.hidden = row.release === "";
      release.title = row.release === "" ? "" : "Release tarball hash";

      upgrade.hidden = !row.upgrade.eligible;
      setAttr(
        upgrade,
        "aria-label",
        row.isSelf ? "Upgrade this node" : `Upgrade ${row.name}`,
      );
      setText(upgrade, row.isSelf ? "Upgrade this node" : "Upgrade");
    },
  };
}

/**
 * Creates the fleet table in `container` once; `render(rows)` patches it.
 * @param {Element} container
 * @param {{onUpgrade: (row: any) => void}} handlers
 */
export function createFleetTable(container, handlers) {
  const table = createTable(container, "fleet", "Actions");
  const hint = el(
    "p",
    "No paired nodes yet. Pair one with `homefleet pair begin` / `pair connect`.",
    "muted",
  );
  hint.hidden = true;
  container.append(hint);
  const expanded = new Set();
  /** @type {any[]} */
  let lastRows = [];
  const list = keyedList(table.tbody, () =>
    createNodeRow({
      onUpgrade: handlers.onUpgrade,
      onToggle(key) {
        if (expanded.has(key)) {
          expanded.delete(key);
        } else {
          expanded.add(key);
        }
        render(lastRows);
        list.rows.get(key)?.focusToggle();
      },
    }),
  );
  function render(rows) {
    lastRows = rows;
    table.setEmpty(undefined);
    // Only this node: say how to add the first peer.
    hint.hidden = rows.some((row) => !row.isSelf);
    // An expanded flag only means something while the node has more models
    // than fit; drop it otherwise so a node that later gains models does not
    // come back expanded.
    for (const row of rows) {
      if (!modelChips(row.models, true).canExpand) {
        expanded.delete(row.key);
      }
    }
    list.sync(rows, (row) => [expanded.has(row.key)]);
    // A peer that was unpaired should not keep an expanded flag forever.
    for (const key of expanded) {
      if (!list.rows.has(key)) {
        expanded.delete(key);
      }
    }
  }
  return { render };
}

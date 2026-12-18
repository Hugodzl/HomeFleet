/**
 * Small DOM helpers shared by the dashboard's render modules. Every value
 * reaches the DOM through textContent / attribute setters, never through a
 * raw-HTML sink (enforced by ../assets.scan.test.ts, backed by the CSP).
 *
 * Rendering PATCHES in place: a row keeps its elements across polls and only
 * the text that changed is written. That keeps keyboard focus and text
 * selection on a row across the 3 s poll, and it is what lets a future form
 * (a rename or tuning field) live inside a row without being wiped.
 */
import { COLUMNS, helpText } from "./view-model.js";

/**
 * @param {string} tag
 * @param {string} [text]
 * @param {string} [className]
 */
export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) {
    node.textContent = text;
  }
  if (className !== undefined) {
    node.className = className;
  }
  return node;
}

/** Writes text only when it changed (keeps selections and avoids reflow). */
export function setText(node, text) {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

export function setAttr(node, name, value) {
  if (node.getAttribute(name) !== value) {
    node.setAttribute(name, value);
  }
}

export function setClass(node, className) {
  if (node.className !== className) {
    node.className = className;
  }
}

/**
 * True when a text-entry control inside `container` has focus. A render pass
 * must leave such a container alone: patching it mid-edit would move the
 * caret or drop what the user typed. (Buttons are fine: rows keep them.)
 * @param {Element} container
 */
export function hasFocusedFormControl(container) {
  const active = document.activeElement;
  return (
    active !== null &&
    container.contains(active) &&
    active.matches("input, select, textarea, [contenteditable]")
  );
}

/**
 * A keyed list of row components under `parent`. `create()` makes a component
 * `{ el, update(item, ...rest) }` once per key; `sync` creates, updates,
 * reorders and removes so existing rows (and their focus) survive.
 * @template T
 * @param {Element} parent
 * @param {() => {el: Element, update: (item: T, ...rest: any[]) => void}} create
 */
export function keyedList(parent, create) {
  /** @type {Map<string, {el: Element, update: (item: T, ...rest: any[]) => void}>} */
  const rows = new Map();
  return {
    rows,
    /**
     * @param {Array<T & {key: string}>} items
     * @param {(item: T) => any[]} [extra] more arguments for update()
     */
    sync(items, extra) {
      const seen = new Set();
      items.forEach((item, index) => {
        seen.add(item.key);
        let row = rows.get(item.key);
        if (row === undefined) {
          row = create();
          rows.set(item.key, row);
        }
        row.update(item, ...(extra?.(item) ?? []));
        if (parent.children[index] !== row.el) {
          parent.insertBefore(row.el, parent.children[index] ?? null);
        }
      });
      for (const [key, row] of rows) {
        if (!seen.has(key)) {
          row.el.remove();
          rows.delete(key);
        }
      }
    },
  };
}

/**
 * A table whose head comes from COLUMNS[scope] (tooltips from HELP), built
 * once. `extraHeader` names an unlabeled trailing column (visually hidden).
 * @param {Element} container
 * @param {string} scope
 * @param {string} [extraHeader]
 */
export function createTable(container, scope, extraHeader) {
  const table = el("table", undefined, `data ${scope}`);
  // Explicit roles: the narrow-screen CSS changes display, which makes some
  // screen readers drop native table semantics.
  table.setAttribute("role", "table");
  const head = el("tr");
  head.setAttribute("role", "row");
  for (const [key, header] of COLUMNS[scope] ?? []) {
    const th = el("th", header);
    th.scope = "col";
    th.setAttribute("role", "columnheader");
    th.title = helpText(`${scope}.${key}`);
    head.append(th);
  }
  if (extraHeader !== undefined) {
    const th = el("th");
    th.scope = "col";
    th.setAttribute("role", "columnheader");
    th.append(el("span", extraHeader, "sr-only"));
    head.append(th);
  }
  const thead = el("thead");
  thead.append(head);
  const tbody = el("tbody");
  thead.setAttribute("role", "rowgroup");
  tbody.setAttribute("role", "rowgroup");
  table.append(thead, tbody);
  const empty = el("p", "", "muted");
  container.replaceChildren(table, empty);
  return {
    table,
    tbody,
    /** Shows `text` instead of the table when there are no rows. */
    setEmpty(text) {
      table.hidden = text !== undefined;
      empty.hidden = text === undefined;
      setText(empty, text ?? "");
    },
  };
}

/** Gives a row and its cells explicit table roles (see createTable). */
export function markRow(tr) {
  tr.setAttribute("role", "row");
  for (const cell of tr.children) {
    cell.setAttribute("role", "cell");
  }
}

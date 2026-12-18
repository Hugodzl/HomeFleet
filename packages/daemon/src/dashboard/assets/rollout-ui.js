/**
 * The rollout stepper, used for both a rollout in progress and the "Last
 * rollout" record: peers in the order they are pushed to, this node last,
 * then the peers the rollout skipped and why.
 */
import { el } from "./dom.js";
import { rolloutSteps } from "./view-model.js";

/**
 * Replaces `container`'s children with the stepper for `rollout` (no-op when
 * nothing changed, so the page does not flicker on every progress poll).
 * @param {Element} container
 * @param {any} rollout RolloutStatus | null
 */
export function renderRollout(container, rollout) {
  const view = rolloutSteps(rollout);
  const key = JSON.stringify(view);
  if (container.dataset.key === key) {
    return;
  }
  container.dataset.key = key;
  if (view === null) {
    container.replaceChildren();
    return;
  }
  const steps = el("ol", undefined, "stepper");
  for (const step of view.steps) {
    const li = el("li", undefined, `step step-${step.kind}`);
    li.append(el("span", String(step.order), "step-num"));
    li.append(el("span", step.name, "step-name"));
    li.append(el("span", step.state, `pill pill-${step.kind}`));
    if (step.last) {
      li.append(el("span", "goes last", "step-last muted"));
    }
    if (step.reason !== "") {
      li.append(el("span", step.reason, "step-reason muted"));
    }
    steps.append(li);
  }
  const children = [steps];
  if (view.skipped.length > 0) {
    const list = el("ul", undefined, "skipped");
    for (const peer of view.skipped) {
      const li = el("li");
      li.append(
        el("strong", peer.name),
        el("span", ` skipped: ${peer.reason}`),
      );
      list.append(li);
    }
    children.push(el("h3", "Skipped"), list);
  }
  container.replaceChildren(...children);
}

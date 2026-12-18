/**
 * Types for view-model.js (plain JS so the browser loads it unmodified).
 * Keep in sync with view-model.js; view-model.test.ts exercises both.
 */

import type {
  ControlJobs,
  ControlStatus,
} from "../../control/control-server.js";
import type { NodeDirectoryEntry } from "../../mcp/node-directory.js";
import type { RolloutStatus } from "../../upgrade/rollout.js";

export function shortId(id: string): string;
export function relativeTime(
  epochMs: number | undefined,
  nowMs: number,
): string;
export type PillKind = "ok" | "busy" | "offline" | "warn" | "bad";
export interface Pill {
  kind: PillKind;
  text: string;
}
export interface ModelEntry {
  id: string;
  label?: string;
  status?: string;
}
export const COLLAPSED_CHIPS: number;
export interface ChipView {
  total: number;
  canExpand: boolean;
  expanded: boolean;
  /** Models behind "+N more"; 0 when expanded or when everything fits. */
  hidden: number;
  chips: Array<{ id: string; note: string; warn: boolean; title: string }>;
  /** "6 models" */
  summary: string;
}
export function modelChips(models: ModelEntry[], expanded: boolean): ChipView;
export function statusPills(node: {
  online: boolean;
  activeJobs: number;
  maxJobs: number;
  models: Array<{ status?: string }>;
}): Pill[];
export function versionParts(row: {
  version: string;
  skew: boolean;
  upgrade: { eligible: boolean };
  upgradeTarget?: string;
}): {
  version: string;
  target: string | undefined;
  warn: string | undefined;
};
/** One node of the fleet table; this node and a peer have the same shape. */
export interface FleetRow {
  key: string;
  isSelf: boolean;
  name: string;
  fullId: string;
  online: boolean;
  activeJobs: number;
  maxJobs: number;
  models: ModelEntry[];
  version: string;
  /** First 12 hex chars of the release tarball hash, or "". */
  release: string;
  skew: boolean;
  upgrade: UpgradeBadge;
  upgradeTarget: string | undefined;
  /** Muted line under the name: platform and ports, or the peer's address. */
  detail: string;
  executors: string;
  pills: Pill[];
}
export function fleetRows(
  status: ControlStatus,
  nodes: NodeDirectoryEntry[],
): FleetRow[];
export function fleetSummary(
  rows: Array<{ online: boolean; activeJobs: number }>,
): { online: number; offline: number; jobs: number };
export function upgradeBanner(
  rows: Array<{ upgrade: { eligible: boolean; why: string } }>,
  target: string | undefined,
): { target: string; eligible: number; total: number; text: string } | null;
export function renderIsolated(
  sections: Array<[string, () => void]>,
): Array<{ name: string; message: string }>;
export function renderErrorText(
  failures: Array<{ name: string; message: string }>,
): string;
export function jobStatusKind(status: string): PillKind;
export interface JobRow {
  key: string;
  dir: "in" | "out";
  jobId: string;
  type: string;
  peer: string;
  repoId: string;
  status: string;
  /** For out jobs: "last seen 2m ago" / "not checked yet"; "" for in jobs. */
  statusNote: string;
  when: string;
  /** In jobs: "started 1m ago · finished 1s ago"; "" for out jobs. */
  timing: string;
  detail: string;
}
export function jobRows(jobs: ControlJobs, nowMs: number): JobRow[];
export interface UpgradeBadge {
  eligible: boolean;
  label: string;
  why: string;
}
export function compareVersions(a: string, b: string): -1 | 0 | 1;
export function selfUpgrade(status: {
  daemonVersion: string;
  availableUpgrade?: string;
}): UpgradeBadge;
export interface ConfirmPeer {
  name: string;
  activeJobs: number;
  upgrade: { eligible: boolean; why: string };
}
export function confirmSummary(input: {
  prepared?: { target: string };
  error?: string;
  peers: ConfirmPeer[];
  self: { included: boolean; version: string; activeJobs: number };
  forceSelf: boolean;
}): { title: string; lines: string[]; canConfirm: boolean };
export type StepKind = PillKind;
export function stepKind(state: string): StepKind;
export interface RolloutStep {
  name: string;
  state: string;
  reason: string;
  /** This node's step: always the last one. */
  last: boolean;
  order: number;
  kind: StepKind;
}
export function rolloutSteps(rollout: RolloutStatus | null): {
  steps: RolloutStep[];
  skipped: Array<{ name: string; reason: string }>;
} | null;
export function progressTitle(rollout: { state: string }): string;
export function checkSummary(
  result: { current: string; latest: string; available: boolean } | Error,
): string;
export function startOutcome(error: {
  status?: number;
  code?: string;
  message: string;
}): { kind: "already-running" } | { kind: "error"; message: string };
export function reloadDecision(input: {
  loadedVersion: string;
  statusVersion: string;
  badToken: boolean;
  lastReloadAt: number;
  now: number;
}): boolean;
export function restartBannerState(input: {
  confirmedSelfOrFleet: boolean;
  rollout: RolloutStatus | null;
  pollFailed: boolean;
}): boolean;
export function currentRollout(
  rollout: RolloutStatus | null,
  confirmedAt: number,
): RolloutStatus | null;
export function shouldKeepWatching(input: {
  confirmedSelfOrFleet: boolean;
  confirmedAt: number;
  now: number;
  rollout: RolloutStatus | null;
}): boolean;
export const COLUMNS: Record<string, Array<[string, string]>>;
export const HELP: Record<string, Record<string, string>>;
export function helpText(key: string): string;

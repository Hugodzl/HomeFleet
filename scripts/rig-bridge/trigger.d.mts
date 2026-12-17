export const DEFAULT_BRIDGE_DIR: string;
export const DEFAULT_TASK_NAME: string;
export const DEFAULT_PICKUP_TIMEOUT_MS: number;

export function newRequestId(date?: Date): string;

export function runScheduledTask(taskName: string): {
  ok: boolean;
  output: string;
};

export interface TriggerOutcome {
  status:
    | "done"
    | "refused-locally"
    | "busy"
    | "pending-requests"
    | "trigger-failed"
    | "cancelled"
    | "cancel-failed"
    | "timeout";
  id: string | null;
  message?: string;
  // biome-ignore lint/suspicious/noExplicitAny: result.json is plain JSON
  result?: any;
  stdout?: string | null;
  stderr?: string | null;
  swept?: { file: string; reason: string }[];
}

export function cancelRequest(
  requestsDir: string,
  fileName: string,
  options?: { retryMs?: number },
): Promise<{ outcome: "cancelled" | "claimed" | "busy"; code?: string }>;

export function sweepPending(
  requestsDir: string,
  options?: { now?: () => number; cancelRetryMs?: number },
): Promise<{
  swept: { file: string; reason: string }[];
  pending: { file: string; reason: string }[];
}>;

export function trigger(options: {
  bridgeDir?: string;
  taskName?: string;
  action: string;
  args?: string[];
  timeoutMs?: number;
  pickupTimeoutMs?: number;
  cancelRetryMs?: number;
  expiryMs?: number;
  runTask?: (
    taskName: string,
  ) =>
    | { ok: boolean; output: string }
    | Promise<{ ok: boolean; output: string }>;
  pollMs?: number;
  id?: string;
}): Promise<TriggerOutcome>;

export function parseCli(argv: string[]): {
  action: string;
  args: string[];
  bridgeDir?: string;
  taskName?: string;
  timeoutMs?: number;
} | null;

export function formatDone(outcome: TriggerOutcome): {
  stdout: string;
  stderr: string;
  exitCode: number;
};

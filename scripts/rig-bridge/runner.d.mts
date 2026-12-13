export const ID_PATTERN: RegExp;
export const TAG_PATTERN: RegExp;
export const LOCK_STALE_MS: number;
export const REQUEST_MAX_AGE_MS: number;
export const FUTURE_SKEW_MS: number;

export function requestAge(input: {
  createdAtMs: number;
  mtimeMs: number;
  now: number;
}): { verdict: "fresh" | "expired" | "future-dated"; ageMs: number };
export const APPMODEL_ERROR_NO_PACKAGE: number;
export const ACTION_NAMES: string[];
export const ROLLOUT_TIMEOUT_NOTE: string;

export interface BridgeRequest {
  id: string;
  action: string;
  args: string[];
  createdAt: string;
}

export function validateRequest(
  fileId: string,
  body: unknown,
): { ok: true; request: BridgeRequest } | { ok: false; error: string };

export function resolveDataDir(
  env?: Record<string, string | undefined>,
  platform?: NodeJS.Platform,
): string;

export interface CollectReport {
  dataDir: string;
  errLog: string;
  pruneLines: string[];
  upgrades:
    | {
        name: string;
        type: string;
        size: number | null;
        mtime: string | null;
      }[]
    | null;
  releases:
    | {
        name: string;
        type: string;
        size: number | null;
        mtime: string | null;
      }[]
    | null;
  files: Record<string, boolean>;
  rolloutStatus: unknown;
  upgradeState: unknown;
}

export function collect(dataDir: string): Promise<CollectReport>;

export interface PackageAnswer {
  code: number;
  packageFullName: string | null;
}

export function queryPackage(): Promise<PackageAnswer>;

export function sha256File(file: string): string;

export function runOnce(options: {
  bridgeDir: string;
  homefleetJs: string;
  env?: Record<string, string | undefined>;
  selfPath?: string;
  expectSha256?: string;
  skipHashCheck?: boolean;
  timeoutsMs?: Record<string, number>;
  claimRetryMs?: number;
  packageQuery?: () => Promise<PackageAnswer>;
  now?: () => number;
}): Promise<{ processed: string | null; refused?: string }>;

export function parseArgs(
  argv: string[],
): Record<string, string | boolean> | null;

export function readLockState(
  lockPath: string,
  now?: () => number,
): Promise<{ state: "free" | "held" | "stale"; holder: unknown }>;

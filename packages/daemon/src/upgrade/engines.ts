/**
 * The release's own `engines.node`, checked against the running Node before
 * anything is installed. npm only WARNS on `engines`, so without this a node
 * on an old Node would install a release it cannot run (found when
 * `@peculiar/x509` 3 raised the floor to `^20.19.0 || >=22.12.0`); the
 * updater would then roll back, but only after stopping the daemon.
 *
 * The range is read from `package/package.json` INSIDE the tarball, and only
 * from a tarball that already passed `verifyRelease`: the signed bytes are
 * the only thing that says what the release needs.
 *
 * The range grammar is npm's (node-semver) minus pre-release and build tags,
 * which a Node release version never has: `||` sets, space-separated AND
 * sets, `<` `<=` `>` `>=` `=`, `~`, `^`, x-ranges and hyphen ranges. A range
 * outside that grammar FAILS CLOSED: the range comes from a signed HomeFleet
 * release, so one this version cannot read was written for a newer HomeFleet,
 * and guessing could install a release that cannot start here.
 */
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { UpgradeError } from "./errors.js";

const gunzipAsync = promisify(gunzip);

/** A release tarball is a few MB; anything near this is not one. */
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const MAX_RANGE_LENGTH = 256;
const PACKAGE_JSON = "package/package.json";

type Version = readonly [number, number, number];
type Op = "<" | "<=" | ">" | ">=";
interface Comparator {
  op: Op;
  version: Version;
}
/** Each part is a number, or undefined for a wildcard / missing part. */
type Partial = [number | undefined, number | undefined, number | undefined];

class RangeSyntaxError extends Error {}

const PARTIAL = /^v?(\*|x|X|\d+)(?:\.(\*|x|X|\d+)(?:\.(\*|x|X|\d+))?)?$/;
const OPERATOR = /^(<=|>=|<|>|=|~|\^)?(.*)$/;
const HYPHEN = /^(\S+)\s+-\s+(\S+)$/;
/**
 * The running Node, as `process.versions.node`. A pre-release or nightly
 * build adds a `-…` (and maybe `+…`) suffix, e.g. `24.0.0-rc.1` or
 * `25.0.0-nightly2026…`; it is dropped and the build judged by its X.Y.Z.
 * (So `22.12.0-rc.1` passes `>=22.12.0`, where strict semver would not: a
 * release candidate of a supported line runs the release.)
 */
const VERSION =
  /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parsePartial(text: string): Partial {
  if (text === "") {
    return [undefined, undefined, undefined];
  }
  const match = PARTIAL.exec(text);
  if (match === null) {
    throw new RangeSyntaxError(`"${text}" is not a version`);
  }
  const parts: Partial = [undefined, undefined, undefined];
  for (let i = 0; i < 3; i++) {
    const part = match[i + 1];
    if (part === undefined || part === "*" || part === "x" || part === "X") {
      break; // everything after a wildcard is a wildcard too
    }
    const value = Number(part);
    if (!Number.isSafeInteger(value)) {
      throw new RangeSyntaxError(`"${text}" is out of range`);
    }
    parts[i] = value;
  }
  return parts;
}

/** How many leading parts are numbers: 0 (`*`), 1 (`20`), 2 (`20.1`), 3. */
function precision(p: Partial): number {
  return p[0] === undefined
    ? 0
    : p[1] === undefined
      ? 1
      : p[2] === undefined
        ? 2
        : 3;
}

function floor(p: Partial): Version {
  return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
}

/** The first version past every version `p` (a partial) matches. */
function nextAfter(p: Partial): Version {
  const [major = 0, minor = 0] = p;
  return precision(p) === 1 ? [major + 1, 0, 0] : [major, minor + 1, 0];
}

const NOTHING: Comparator[] = [{ op: "<", version: [0, 0, 0] }];

function desugar(op: string, p: Partial): Comparator[] {
  const n = precision(p);
  const v = floor(p);
  switch (op) {
    case "":
    case "=":
      if (n === 0) return [];
      if (n === 3)
        return [
          { op: ">=", version: v },
          { op: "<=", version: v },
        ];
      return [
        { op: ">=", version: v },
        { op: "<", version: nextAfter(p) },
      ];
    case ">=":
      return n === 0 ? [] : [{ op: ">=", version: v }];
    case ">":
      if (n === 0) return NOTHING;
      return n === 3
        ? [{ op: ">", version: v }]
        : [{ op: ">=", version: nextAfter(p) }];
    case "<":
      return n === 0 ? NOTHING : [{ op: "<", version: v }];
    case "<=":
      if (n === 0) return [];
      return n === 3
        ? [{ op: "<=", version: v }]
        : [{ op: "<", version: nextAfter(p) }];
    case "~":
      if (n === 0) return [];
      return [
        { op: ">=", version: v },
        { op: "<", version: n === 1 ? [v[0] + 1, 0, 0] : [v[0], v[1] + 1, 0] },
      ];
    case "^": {
      if (n === 0) return [];
      const [major, minor, patch] = v;
      const upper: Version =
        major > 0 || n === 1
          ? [major + 1, 0, 0]
          : minor > 0 || n === 2
            ? [0, minor + 1, 0]
            : [0, 0, patch + 1];
      return [
        { op: ">=", version: v },
        { op: "<", version: upper },
      ];
    }
    default:
      throw new RangeSyntaxError(`unknown operator "${op}"`);
  }
}

function parseSimple(token: string): Comparator[] {
  const match = OPERATOR.exec(token);
  const op = match?.[1] ?? "";
  const rest = match?.[2] ?? "";
  if (op !== "" && rest === "") {
    throw new RangeSyntaxError(`"${token}" has no version`);
  }
  return desugar(op, parsePartial(rest));
}

function parseHyphen(low: string, high: string): Comparator[] {
  const from = parsePartial(low);
  const to = parsePartial(high);
  const comparators: Comparator[] = [];
  if (precision(from) > 0) {
    comparators.push({ op: ">=", version: floor(from) });
  }
  const n = precision(to);
  if (n === 3) {
    comparators.push({ op: "<=", version: floor(to) });
  } else if (n > 0) {
    comparators.push({ op: "<", version: nextAfter(to) });
  }
  return comparators;
}

/** One `||` alternative: a hyphen range or an AND set of simple ranges. */
function parseAlternative(text: string): Comparator[] {
  const hyphen = HYPHEN.exec(text);
  if (hyphen !== null) {
    return parseHyphen(hyphen[1] ?? "", hyphen[2] ?? "");
  }
  // `>= 20` means `>=20`.
  const tokens = text
    .replace(/(<=|>=|<|>|=|~|\^)\s+/g, "$1")
    .split(/\s+/)
    .filter((token) => token !== "");
  return tokens.flatMap(parseSimple);
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function holds(version: Version, { op, version: bound }: Comparator): boolean {
  const order = compare(version, bound);
  switch (op) {
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
  }
}

/**
 * Whether Node `version` (X.Y.Z, as `process.versions.node`; a pre-release
 * or build suffix is ignored) satisfies the npm range `range`. Throws on a
 * range outside the supported grammar.
 */
export function satisfiesNodeRange(version: string, range: string): boolean {
  const match = VERSION.exec(version);
  if (match === null) {
    throw new RangeSyntaxError(`"${version}" is not a Node version (X.Y.Z)`);
  }
  if (range.length > MAX_RANGE_LENGTH) {
    throw new RangeSyntaxError("the range is too long");
  }
  const node: Version = [Number(match[1]), Number(match[2]), Number(match[3])];
  // Parse every alternative before answering, so a bad one never hides
  // behind a good one.
  const alternatives = range
    .split("||")
    .map((part) => parseAlternative(part.trim()));
  return alternatives.some((set) => set.every((c) => holds(node, c)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The refusal for release `version` (its `package.json` already parsed) on
 * Node `nodeVersion`, or undefined when it may be installed. No `engines` or
 * no `engines.node` is allowed; anything unreadable is refused.
 */
export function checkNodeEngines(input: {
  version: string;
  packageJson: unknown;
  nodeVersion: string;
}): UpgradeError | undefined {
  const { version, packageJson, nodeVersion } = input;
  const engines = isRecord(packageJson) ? packageJson.engines : undefined;
  if (engines === undefined) {
    return undefined;
  }
  const range = isRecord(engines) ? engines.node : engines;
  if (range === undefined) {
    return undefined;
  }
  const shown = typeof range === "string" ? range : JSON.stringify(range);
  let satisfied: boolean;
  try {
    if (typeof range !== "string") {
      throw new RangeSyntaxError("not a string");
    }
    satisfied = satisfiesNodeRange(nodeVersion, range);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return new UpgradeError(
      "node-engines",
      `HomeFleet ${version} declares engines.node ${shown}, which this ` +
        `HomeFleet cannot check against Node ${nodeVersion} (${detail}); ` +
        "refusing rather than installing a release that may not run here",
    );
  }
  if (satisfied) {
    return undefined;
  }
  return new UpgradeError(
    "node-engines",
    `HomeFleet ${version} needs Node ${shown}, but this node runs Node ` +
      `${nodeVersion}. Upgrade Node on this machine to a version in that ` +
      "range, then run the upgrade again",
  );
}

function cString(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

function octal(block: Buffer, start: number, length: number): number {
  const text = cString(block, start, length).trim();
  if (!/^[0-7]+$/.test(text)) {
    throw new Error("the tarball has a malformed entry size");
  }
  return Number.parseInt(text, 8);
}

/** The `path` record of a pax extended header, if any. */
function paxPath(body: Buffer): string | undefined {
  let found: string | undefined;
  for (const line of body.toString("utf8").split("\n")) {
    const match = /^\d+ path=(.*)$/.exec(line);
    if (match !== null) {
      found = match[1];
    }
  }
  return found;
}

function stripDotSlash(name: string): string {
  return name.startsWith("./") ? name.slice(2) : name;
}

/**
 * Parses `package/package.json` out of a gzip'd tar (`npm pack` layout).
 * Throws when the tarball cannot be read or has no such file.
 */
export async function readTarballPackageJson(
  tarballPath: string,
): Promise<unknown> {
  const tar = await gunzipAsync(await readFile(tarballPath), {
    maxOutputLength: MAX_UNPACKED_BYTES,
  });
  let offset = 0;
  let nextPath: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break; // end-of-archive block
    }
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const bodyStart = offset + 512;
    if (bodyStart + size > tar.length) {
      throw new Error("the tarball is truncated");
    }
    const body = tar.subarray(bodyStart, bodyStart + size);
    offset = bodyStart + Math.ceil(size / 512) * 512;

    if (type === "x") {
      nextPath = paxPath(body) ?? nextPath;
      continue;
    }
    if (type === "L") {
      nextPath = cString(body, 0, body.length);
      continue;
    }
    if (type === "g") {
      continue;
    }
    const prefix =
      cString(header, 257, 6) === "ustar" ? cString(header, 345, 155) : "";
    const ownName = cString(header, 0, 100);
    const name = nextPath ?? (prefix !== "" ? `${prefix}/${ownName}` : ownName);
    nextPath = undefined;
    if (
      (type === "0" || type === "\0") &&
      stripDotSlash(name) === PACKAGE_JSON
    ) {
      return JSON.parse(body.toString("utf8")) as unknown;
    }
  }
  throw new Error(`the tarball has no ${PACKAGE_JSON}`);
}

/**
 * The Node check for a prepared (verified) release: reads its tarball's
 * `package.json` and refuses when this Node (default: the running one) does
 * not satisfy `engines.node`. An unreadable tarball is refused too.
 */
export async function checkReleaseNodeEngines(
  release: { version: string; tarballPath: string },
  nodeVersion: string = process.versions.node,
): Promise<UpgradeError | undefined> {
  let packageJson: unknown;
  try {
    packageJson = await readTarballPackageJson(release.tarballPath);
  } catch (error) {
    return new UpgradeError(
      "verify-failed",
      `release ${release.version} has no readable package.json in its tarball: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return checkNodeEngines({
    version: release.version,
    packageJson,
    nodeVersion,
  });
}

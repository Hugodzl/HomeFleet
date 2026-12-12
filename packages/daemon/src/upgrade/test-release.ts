/**
 * Test-only helpers for the upgrade suite: throwaway Ed25519 keys, signed
 * fake releases on disk, and an in-memory ReleaseSource. Not exported from
 * the package.
 */
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  hashFile,
  manifestFileName,
  releaseFileName,
  serializeManifest,
  signatureFileName,
} from "./manifest.js";
import {
  type FetchedRelease,
  type FetchOptions,
  ReleaseFetchError,
  type ReleaseSource,
} from "./release-source.js";

export interface TestKeys {
  /** base64 SPKI DER, the RELEASE_PUBLIC_KEYS format. */
  publicKey: string;
  privateKey: KeyObject;
}

export function makeTestKeys(): TestKeys {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
    privateKey,
  };
}

export interface WrittenRelease extends FetchedRelease {
  manifestPath: string;
  signaturePath: string;
}

function tarHeader(name: string, size: number, type: string): Buffer {
  const header = Buffer.alloc(512); // zero-filled: unwritten fields are NUL
  header.write(name.slice(0, 100), 0, "utf8");
  header.write("0000644", 100);
  header.write("0000000", 108);
  header.write("0000000", 116);
  header.write(size.toString(8).padStart(11, "0"), 124);
  header.write("00000000000", 136);
  header.write("        ", 148); // checksum placeholder: 8 spaces
  header.write(type, 156);
  header.write("ustar", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0"), 148);
  header[154] = 0; // six octal digits, NUL, space
  header[155] = 0x20;
  return header;
}

function tarEntry(name: string, body: Buffer, type = "0"): Buffer[] {
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return [tarHeader(name, body.length, type), body, padding];
}

/**
 * Writes a gzip'd tar (`npm pack` layout: entries under `package/`) holding
 * `files`. A name over 100 bytes gets a pax `path` record, as npm writes it.
 * Byte-for-byte deterministic for the same input.
 */
export async function writeTestTarball(
  tarballPath: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  const parts: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    if (Buffer.byteLength(name) > 100) {
      const record = (length: number) => `${length} path=${name}\n`;
      let length = Buffer.byteLength(record(0));
      while (Buffer.byteLength(record(length)) !== length) {
        length = Buffer.byteLength(record(length));
      }
      parts.push(
        ...tarEntry("PaxHeader/long", Buffer.from(record(length)), "x"),
      );
    }
    parts.push(...tarEntry(name, Buffer.from(content, "utf8")));
  }
  parts.push(Buffer.alloc(1024)); // two zero blocks end the archive
  await writeFile(tarballPath, gzipSync(Buffer.concat(parts)));
}

/**
 * Writes `homefleet-<v>.tgz` + a signed manifest + signature into `dir`. The
 * tarball is a real `npm pack`-shaped tgz whose `package/package.json`
 * declares `engines.node` when `engines` is given; `content` varies the
 * bytes (two builds of one version).
 */
export async function writeSignedRelease(
  dir: string,
  version: string,
  keys: TestKeys,
  options: { content?: string; hfpVersion?: string; engines?: string } = {},
): Promise<WrittenRelease> {
  await mkdir(dir, { recursive: true });
  const tarballPath = path.join(dir, releaseFileName(version));
  await writeTestTarball(tarballPath, {
    "package/package.json": JSON.stringify({
      name: "homefleet",
      version,
      ...(options.engines !== undefined
        ? { engines: { node: options.engines } }
        : {}),
    }),
    "package/content.txt": options.content ?? `fake tarball ${version}`,
  });
  const { sha256, size } = await hashFile(tarballPath);
  const manifestBytes = Buffer.from(
    serializeManifest({
      version,
      file: releaseFileName(version),
      sha256,
      size,
      hfpVersion: options.hfpVersion ?? "0.3.0",
    }),
    "utf8",
  );
  const signature = sign(null, manifestBytes, keys.privateKey).toString(
    "base64",
  );
  const manifestPath = path.join(dir, manifestFileName(version));
  const signaturePath = path.join(dir, signatureFileName(version));
  await writeFile(manifestPath, manifestBytes);
  await writeFile(signaturePath, `${signature}\n`);
  return { manifestBytes, signature, tarballPath, manifestPath, signaturePath };
}

/**
 * A ReleaseSource that "downloads" by copying from `originDir`, where tests
 * put releases with {@link writeSignedRelease}. `latest` is mutable.
 * `tagOrigins` serves other bytes per GitHub tag (a candidate's
 * `vX.Y.Z-rc.N`); a tag that is neither there nor `v<version>` is a 404.
 */
export class FakeReleaseSource implements ReleaseSource {
  fetchCount = 0;
  /** The tag each fetch asked for (`undefined` when none was given). */
  readonly tags: (string | undefined)[] = [];

  constructor(
    private readonly originDir: string,
    public latest: string,
    private readonly tagOrigins: Readonly<Record<string, string>> = {},
  ) {}

  async latestVersion(): Promise<string> {
    return this.latest;
  }

  async fetchRelease(
    version: string,
    destDir: string,
    options: FetchOptions = {},
  ): Promise<FetchedRelease> {
    this.fetchCount++;
    this.tags.push(options.tag);
    const tag = options.tag;
    const originDir =
      (tag !== undefined ? this.tagOrigins[tag] : undefined) ??
      (tag === undefined || tag === `v${version}` ? this.originDir : undefined);
    if (originDir === undefined) {
      throw new ReleaseFetchError(`no release tagged ${tag}`);
    }
    await mkdir(destDir, { recursive: true });
    const names = [
      releaseFileName(version),
      manifestFileName(version),
      signatureFileName(version),
    ];
    for (const name of names) {
      await copyFile(path.join(originDir, name), path.join(destDir, name));
    }
    return {
      manifestBytes: await readFile(
        path.join(destDir, manifestFileName(version)),
      ),
      signature: await readFile(
        path.join(destDir, signatureFileName(version)),
        "utf8",
      ),
      tarballPath: path.join(destDir, releaseFileName(version)),
    };
  }
}

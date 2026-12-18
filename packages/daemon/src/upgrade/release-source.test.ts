import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { releaseFileName } from "./manifest.js";
import {
  FallbackReleaseSource,
  GitHubReleaseSource,
  ReleaseFetchError,
  type ReleaseSource,
} from "./release-source.js";
import {
  FakeReleaseSource,
  makeTestKeys,
  writeSignedRelease,
} from "./test-release.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

function fakeFetch(routes: Record<string, () => Response>): {
  fetch: typeof fetch;
  urls: string[];
} {
  const urls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const route = routes[url];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetch: impl, urls };
}

describe("GitHubReleaseSource", () => {
  const LIST =
    "https://api.github.com/repos/Hugodzl/HomeFleet/releases?per_page=100";
  const latestOf = (releases: unknown) =>
    new GitHubReleaseSource({
      fetch: fakeFetch({ [LIST]: () => Response.json(releases) }).fetch,
    }).latestVersion();

  test("latestVersion strips the v from tag_name", async () => {
    await expect(latestOf([{ tag_name: "v0.5.1" }])).resolves.toBe("0.5.1");
  });

  test("latestVersion picks the highest version, not the newest-created", async () => {
    // GitHub lists by creation: v0.8.2 was created after v0.8.3.
    await expect(
      latestOf([
        { tag_name: "v0.8.2" },
        { tag_name: "v0.8.3" },
        { tag_name: "v0.8.1" },
      ]),
    ).resolves.toBe("0.8.3");
    await expect(
      latestOf([{ tag_name: "v0.9.0" }, { tag_name: "v0.10.0" }]),
    ).resolves.toBe("0.10.0");
  });

  test("latestVersion ignores prereleases and drafts", async () => {
    await expect(
      latestOf([
        { tag_name: "v0.9.0-rc.1", prerelease: true },
        { tag_name: "v0.9.0", draft: true },
        { tag_name: "v0.9.1", prerelease: true },
        { tag_name: "v0.8.3", prerelease: false, draft: false },
      ]),
    ).resolves.toBe("0.8.3");
  });

  test("latestVersion skips malformed tags instead of failing", async () => {
    await expect(
      latestOf([
        { tag_name: "nightly" },
        { tag_name: "v1.2" },
        { tag_name: "v1.2.3-rc.1" },
        { tag_name: "0.9.9" },
        { tag_name: 7 },
        null,
        "x",
        { tag_name: "v0.8.2" },
      ]),
    ).resolves.toBe("0.8.2");
  });

  test("latestVersion errors clearly when nothing is eligible", async () => {
    for (const list of [
      [],
      [{ tag_name: "v0.9.0-rc.1", prerelease: true }],
      [{ tag_name: "nightly" }],
    ]) {
      await expect(latestOf(list)).rejects.toThrow(/no stable vX\.Y\.Z/);
    }
    await expect(latestOf({ message: "nope" })).rejects.toThrow(
      ReleaseFetchError,
    );
  });

  test("latestVersion maps HTTP errors and bad JSON to ReleaseFetchError", async () => {
    const limited = fakeFetch({
      [LIST]: () => new Response("rate limited", { status: 403 }),
    });
    await expect(
      new GitHubReleaseSource({ fetch: limited.fetch }).latestVersion(),
    ).rejects.toThrow(/HTTP 403/);
    const garbage = fakeFetch({ [LIST]: () => new Response("<html>") });
    await expect(
      new GitHubReleaseSource({ fetch: garbage.fetch }).latestVersion(),
    ).rejects.toThrow(ReleaseFetchError);
  });

  test("fetchRelease downloads the three assets", async () => {
    const base =
      "https://github.com/Hugodzl/HomeFleet/releases/download/v0.5.1/";
    const { fetch, urls } = fakeFetch({
      [`${base}homefleet-0.5.1.tgz`]: () => new Response("tgz"),
      [`${base}homefleet-0.5.1.manifest.json`]: () => new Response("{}"),
      [`${base}homefleet-0.5.1.manifest.sig`]: () => new Response("c2ln\n"),
    });
    const dir = await mkdtemp(path.join(tmpdir(), "hf-src-"));
    dirs.push(dir);
    const fetched = await new GitHubReleaseSource({ fetch }).fetchRelease(
      "0.5.1",
      path.join(dir, "0.5.1"),
    );
    expect(urls).toHaveLength(3);
    expect(await readFile(fetched.tarballPath, "utf8")).toBe("tgz");
    expect(fetched.manifestBytes.toString()).toBe("{}");
    expect(fetched.signature).toBe("c2ln\n");
  });

  test("fetchRelease with tag downloads from that tag's URL", async () => {
    const base =
      "https://github.com/Hugodzl/HomeFleet/releases/download/v0.8.0-rc.2/";
    const { fetch, urls } = fakeFetch({
      [`${base}homefleet-0.8.0.tgz`]: () => new Response("tgz"),
      [`${base}homefleet-0.8.0.manifest.json`]: () => new Response("{}"),
      [`${base}homefleet-0.8.0.manifest.sig`]: () => new Response("c2ln\n"),
    });
    const dir = await mkdtemp(path.join(tmpdir(), "hf-src-"));
    dirs.push(dir);
    const fetched = await new GitHubReleaseSource({ fetch }).fetchRelease(
      "0.8.0",
      path.join(dir, "x"),
      { tag: "v0.8.0-rc.2" },
    );
    expect(urls.every((url) => url.startsWith(base))).toBe(true);
    expect(urls).toHaveLength(3);
    expect(await readFile(fetched.tarballPath, "utf8")).toBe("tgz");
  });

  test("an HTTP error becomes a ReleaseFetchError naming the URL", async () => {
    const { fetch } = fakeFetch({});
    const dir = await mkdtemp(path.join(tmpdir(), "hf-src-"));
    dirs.push(dir);
    await expect(
      new GitHubReleaseSource({ fetch }).fetchRelease("0.5.1", dir),
    ).rejects.toThrow(/HTTP 404/);
  });

  test("a network failure becomes a ReleaseFetchError", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    await expect(
      new GitHubReleaseSource({ fetch }).latestVersion(),
    ).rejects.toThrow(/could not reach api.github.com/);
  });
});

describe("FallbackReleaseSource", () => {
  function failing(message: string): ReleaseSource {
    return {
      latestVersion: async () => "0.0.1",
      fetchRelease: async (_version, destDir) => {
        // Leave debris, as a half-finished download would.
        await mkdir(destDir, { recursive: true });
        await writeFile(path.join(destDir, "partial.tmp"), "junk");
        throw new ReleaseFetchError(message);
      },
    };
  }

  async function origin() {
    const root = await mkdtemp(path.join(tmpdir(), "hf-fallback-"));
    dirs.push(root);
    const originDir = path.join(root, "origin");
    await writeSignedRelease(originDir, "0.5.1", makeTestKeys());
    return { root, originDir };
  }

  test("falls through to the next source and clears destDir between attempts", async () => {
    const { root, originDir } = await origin();
    const dest = path.join(root, "dest");
    const source = new FallbackReleaseSource([
      failing("peer down"),
      new FakeReleaseSource(originDir, "0.5.1"),
    ]);
    const fetched = await source.fetchRelease("0.5.1", dest);
    expect(fetched.tarballPath).toBe(path.join(dest, releaseFileName("0.5.1")));
    expect((await readdir(dest)).sort()).toEqual([
      "homefleet-0.5.1.manifest.json",
      "homefleet-0.5.1.manifest.sig",
      "homefleet-0.5.1.tgz",
    ]);
  });

  test("rejects with every source's reason, in order, when all fail", async () => {
    const { root } = await origin();
    const source = new FallbackReleaseSource([
      failing("peer: connection refused"),
      failing("GitHub: 404"),
    ]);
    const error = await source
      .fetchRelease("0.5.1", path.join(root, "dest"))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReleaseFetchError);
    expect((error as Error).message).toBe(
      "peer: connection refused; then GitHub: 404",
    );
  });

  test("a single source's error passes through unchanged", async () => {
    const { root } = await origin();
    const source = new FallbackReleaseSource([failing("only")]);
    await expect(
      source.fetchRelease("0.5.1", path.join(root, "dest")),
    ).rejects.toThrow(/^only$/);
  });

  test("latestVersion delegates to the last source", async () => {
    const { originDir } = await origin();
    const source = new FallbackReleaseSource([
      failing("x"),
      new FakeReleaseSource(originDir, "0.7.0"),
    ]);
    expect(await source.latestVersion()).toBe("0.7.0");
  });
});

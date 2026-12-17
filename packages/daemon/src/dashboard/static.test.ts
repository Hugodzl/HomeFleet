import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import {
  DASHBOARD_CSP,
  lookupStaticAsset,
  STATIC_SECURITY_HEADERS,
  staticPaths,
} from "./static.js";

const assetsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "assets",
);

test("/ serves the embedded index.html as UTF-8 HTML", () => {
  const asset = lookupStaticAsset("/");
  expect(asset?.contentType).toBe("text/html; charset=utf-8");
  expect(asset?.body).toContain("data-homefleet-dashboard");
  expect(asset?.body).toContain('id="upgrade-dialog"');
});

test("lookup is exact-match only (no traversal, no prefix matching)", () => {
  for (const path of [
    "",
    "/index.html",
    "/dashboard/",
    "/dashboard/../control/status",
    "/control/status",
    "//",
  ]) {
    expect(lookupStaticAsset(path)).toBeUndefined();
  }
});

test("security headers carry the strict CSP and anti-framing/sniffing headers", () => {
  expect(STATIC_SECURITY_HEADERS["content-security-policy"]).toBe(
    DASHBOARD_CSP,
  );
  expect(DASHBOARD_CSP).toContain("default-src 'none'");
  expect(DASHBOARD_CSP).toContain("frame-ancestors 'none'");
  expect(DASHBOARD_CSP).not.toContain("unsafe-inline");
  expect(DASHBOARD_CSP).not.toContain("unsafe-eval");
  expect(STATIC_SECURITY_HEADERS["x-frame-options"]).toBe("DENY");
  expect(STATIC_SECURITY_HEADERS["x-content-type-options"]).toBe("nosniff");
  expect(STATIC_SECURITY_HEADERS["referrer-policy"]).toBe("no-referrer");
  expect(STATIC_SECURITY_HEADERS["cache-control"]).toBe("no-store");
});

test("the page's script, view model and stylesheet are served with exact types", () => {
  expect(lookupStaticAsset("/dashboard/app.js")?.contentType).toBe(
    "text/javascript; charset=utf-8",
  );
  expect(lookupStaticAsset("/dashboard/view-model.js")?.contentType).toBe(
    "text/javascript; charset=utf-8",
  );
  expect(lookupStaticAsset("/dashboard/app.css")?.contentType).toBe(
    "text/css; charset=utf-8",
  );
  expect(lookupStaticAsset("/dashboard/app.js")?.body).toContain(
    "/control/jobs",
  );
  expect(lookupStaticAsset("/dashboard/upgrade-ui.js")?.body).toContain(
    "/control/upgrade/prepare",
  );
});

/** The served path of a file in assets/ (index.html is "/"). */
function servedPath(file: string): string {
  return file === "index.html" ? "/" : `/dashboard/${file}`;
}

async function assetFiles(): Promise<string[]> {
  return (await readdir(assetsDir)).filter(
    // .d.ts files only type view-model.js for the tests; they are not served.
    (name) => /\.(js|css|html)$/.test(name) && !name.endsWith(".d.ts"),
  );
}

test("every file in the assets dir is served, byte for byte, with the right type", async () => {
  const files = await assetFiles();
  expect(files.length).toBeGreaterThan(8);
  const types: Record<string, string> = {
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
  };
  for (const file of files) {
    const asset = lookupStaticAsset(servedPath(file));
    expect({ file, served: asset !== undefined }).toEqual({
      file,
      served: true,
    });
    expect(asset?.contentType).toBe(types[path.extname(file)]);
    // Vitest stubs `?raw` CSS imports to an empty string (the built bundle,
    // checked by the pack test, embeds the real file), so only compare the rest.
    if (file.endsWith(".css")) {
      continue;
    }
    const onDisk = await readFile(path.join(assetsDir, file), "utf8");
    // The checkout may hold CRLF; the embedded copy is whatever the bundler read.
    expect(asset?.body.replace(/\r\n/g, "\n")).toBe(
      onDisk.replace(/\r\n/g, "\n"),
    );
  }
});

test("every served path is a file that exists in the assets dir", async () => {
  const files = new Set((await assetFiles()).map(servedPath));
  for (const served of staticPaths()) {
    expect({ served, exists: files.has(served) }).toEqual({
      served,
      exists: true,
    });
  }
  expect(staticPaths().length).toBe(files.size);
});

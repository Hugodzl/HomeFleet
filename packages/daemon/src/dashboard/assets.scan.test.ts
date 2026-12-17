/**
 * Static enforcement of the dashboard's XSS/CSRF discipline (spec:
 * "XSS discipline"). The page shares an origin with the control API's
 * mutating pair/* routes, so the client must never render data as HTML and
 * must never issue a non-GET request except the two token-bearing upgrade POSTs. The CSP is the second layer; this is
 * the first.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const assetsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "assets",
);

async function assetSources(ext: string): Promise<Array<[string, string]>> {
  const names = (await readdir(assetsDir)).filter((n) => n.endsWith(ext));
  return Promise.all(
    names.map(
      async (n) =>
        [n, await readFile(path.join(assetsDir, n), "utf8")] as [
          string,
          string,
        ],
    ),
  );
}

const FORBIDDEN_JS: RegExp[] = [
  /\binnerHTML\b/,
  /\bouterHTML\b/,
  /insertAdjacentHTML/,
  /document\.write/,
  /\beval\s*\(/,
  /\bnew\s+Function\b/,
  /\bFunction\s*\(/,
  /createContextualFragment|DOMParser|srcdoc|\.submit\(/,
  /set(?:Timeout|Interval)\(\s*["'`]/,
  /XMLHttpRequest/,
  /sendBeacon/,
  /\bmethod\s*:(?!\s*"(?:GET|POST)")/,
  /\bmethod\s*=(?!\s*"(?:GET|POST)")/,
];

test("client JS contains no HTML/eval sinks and no unexpected request method", async () => {
  const sources = await assetSources(".js");
  // Every .js in the assets dir is scanned, so a new module cannot slip past.
  expect(sources.map(([n]) => n)).toEqual(
    expect.arrayContaining([
      "app.js",
      "api.js",
      "upgrade-ui.js",
      "view-model.js",
    ]),
  );
  for (const [name, source] of sources) {
    for (const pattern of FORBIDDEN_JS) {
      expect({ name, hit: pattern.test(source) }).toEqual({
        name,
        hit: false,
      });
    }
  }
});

const ALLOWED_POST_PATHS = ["/control/upgrade/prepare", "/control/upgrade"];

/**
 * The source with comments, string/template literals and import statements
 * blanked out, so identifier checks only see code.
 */
function stripNonCode(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/import\s*\{[^}]*\}\s*from\s*"[^"]*";?/g, "")
    .replace(
      /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g,
      '""',
    );
}

/** Everything wrong with a client source's fetch/POST discipline (empty = ok). */
function fetchViolations(source: string): string[] {
  const problems: string[] = [];
  const calls = source.split(/\bfetch\s*\(/).slice(1);
  let posts = 0;
  for (const part of calls) {
    // This call's options object, up to its closing `});`.
    const call = part.slice(0, part.indexOf("});") + 3);
    if (!/method:\s*"(?:GET|POST)"/.test(call)) {
      problems.push("fetch without a literal double-quoted GET/POST method");
    }
    if (/method:\s*"POST"/.test(call)) {
      posts++;
      if (!call.includes("x-homefleet-control-token")) {
        problems.push("POST fetch without the token header");
      }
    }
  }
  if (posts !== 1 || (source.match(/"POST"/g) ?? []).length !== 1) {
    problems.push("expected exactly one POST call site");
  }
  // Every `postJson(` is the definition (1) or a call whose first argument is
  // a double-quoted literal naming an allowed route.
  const mentions = (source.match(/\bpostJson\s*\(/g) ?? []).length;
  const literal = [...source.matchAll(/\bpostJson\s*\(\s*"([^"]+)"/g)].map(
    (m) => m[1] as string,
  );
  if (mentions !== literal.length + 1) {
    problems.push("postJson called with a non-literal path");
  }
  for (const p of literal) {
    if (!ALLOWED_POST_PATHS.includes(p)) {
      problems.push(`postJson to disallowed path ${p}`);
    }
  }
  // `const f = fetch` / `const p = postJson; p(x)`: any use of the names
  // that is not a direct call (import lines and comments/strings aside).
  const code = stripNonCode(source);
  if (/\bfetch\b(?!\s*\()/.test(code)) {
    problems.push("bare fetch identifier (not a direct call)");
  }
  if (/\bpostJson\b(?!\s*\()/.test(code)) {
    problems.push("bare postJson identifier (not a direct call)");
  }
  if (literal.length === 0) {
    problems.push("no postJson callers found");
  }
  return problems;
}

test("every fetch names its method; the only POSTs are the two upgrade routes, with the token", async () => {
  // One POST call site across ALL modules: scan them as one source.
  const sources = await assetSources(".js");
  expect(
    fetchViolations(sources.map(([, source]) => source).join("\n")),
  ).toEqual([]);
  // Network access lives in api.js alone.
  for (const [name, source] of sources) {
    expect({ name, hit: /\bfetch\s*\(/.test(source) }).toEqual({
      name,
      hit: name === "api.js",
    });
  }
});

test("the fetch scan flags bypass attempts", () => {
  const good = `
    async function postJson(path, body) {
      await fetch(path, { method: "POST", headers: { "x-homefleet-control-token": t }, body });
    }
    postJson("/control/upgrade", {});`;
  expect(fetchViolations(good)).toEqual([]);
  expect(
    fetchViolations(`${good}
postJson(path, {});`),
  ).toContain("postJson called with a non-literal path");
  expect(
    fetchViolations(`${good}
postJson(\`/x/\${id}\`, {});`),
  ).toContain("postJson called with a non-literal path");
  expect(
    fetchViolations(`${good}
postJson("/control/pair", {});`),
  ).toContain("postJson to disallowed path /control/pair");
  expect(
    fetchViolations(`${good}
fetch(p, { method: verb, cache: "no-store" });`),
  ).toContain("fetch without a literal double-quoted GET/POST method");
  expect(
    fetchViolations(`${good}
fetch(p, { method: 'POST', cache: "x" });`),
  ).toContain("fetch without a literal double-quoted GET/POST method");
  // Bypass shapes the first version of this scan missed.
  expect(
    fetchViolations(`${good}
postJson ("/control/pair", {});`),
  ).toContain("postJson to disallowed path /control/pair");
  expect(
    fetchViolations(`${good}
const p = postJson;
p(x);`),
  ).toContain("bare postJson identifier (not a direct call)");
  expect(
    fetchViolations(`${good}
const f = fetch;
f(p, { method: "DELETE" });`),
  ).toContain("bare fetch identifier (not a direct call)");
  expect(
    fetchViolations(`${good}
fetch (p, { method: verb, cache: "x" });`),
  ).toContain("fetch without a literal double-quoted GET/POST method");
  expect(
    fetchViolations(`${good}
await fetch (p, { method: "POST", headers: {} });`),
  ).toContain("POST fetch without the token header");
  // Names inside comments, strings and import lines are not code.
  expect(
    fetchViolations(`import { getJson, postJson } from "./api.js";
// we fetch data; postJson is the one POST helper
${good}
const label = "fetch";`),
  ).toEqual([]);
  expect(
    FORBIDDEN_JS.some((re) => re.test(`fetch(p, { method: 'POST' });`)),
  ).toBe(true);
  expect(FORBIDDEN_JS.some((re) => re.test(`{ method: verb }`))).toBe(true);
  expect(FORBIDDEN_JS.some((re) => re.test(`{ method: "POST" }`))).toBe(false);
});

test("no module embeds a 64-hex literal (the token comes from the page meta)", async () => {
  for (const [name, source] of await assetSources(".js")) {
    expect({ name, hit: /[0-9a-f]{64}/i.test(source) }).toEqual({
      name,
      hit: false,
    });
  }
});

test("every module the page imports is served, and nothing else is imported", async () => {
  const served = new Set(
    (await assetSources(".js")).map(([name]) => `./${name}`),
  );
  for (const [name, source] of await assetSources(".js")) {
    for (const match of source.matchAll(/from "([^"]+)"/g)) {
      expect({
        name,
        import: match[1],
        ok: served.has(match[1] as string),
      }).toEqual({ name, import: match[1], ok: true });
    }
  }
});

test("the stylesheet has no remote url() and no @import (CSP: self only)", async () => {
  const css = (await assetSources(".css"))
    .map(([, source]) => source)
    .join("\n");
  expect(css).not.toMatch(/url\(|@import/);
});

test("index.html has no inline script, inline handlers, or inline styles", async () => {
  const html = await readFile(path.join(assetsDir, "index.html"), "utf8");
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  expect(html).not.toMatch(/\sstyle\s*=/i);
  expect(html).toContain('<dialog id="upgrade-dialog"');
});

test("dashboard assets never send a candidate field: candidates are CLI-only", async () => {
  for (const [name, source] of await assetSources(".js")) {
    expect({ name, hit: /\bcandidate\b/.test(source) }).toEqual({
      name,
      hit: false,
    });
  }
});

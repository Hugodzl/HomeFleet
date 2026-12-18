/**
 * The dashboard's static assets, embedded into the daemon bundle as strings
 * (`?raw` imports — see ./raw.d.ts) and served by the control server by
 * EXACT path lookup. There is no filesystem access and no path derived from
 * the request beyond a Map lookup, so there is no traversal surface.
 *
 * WHY the headers are this strict: the page shares an origin with the
 * control API's mutating `pair/*` routes, so script injection into this
 * page would be a real escalation. The CSP forbids inline script/style and
 * eval, and only lets the page talk to its own origin; the client code's
 * own discipline (textContent-only rendering; every fetch names its method and
 * the only POSTs are the two token-bearing upgrade routes) is enforced
 * separately by assets.scan.test.ts.
 */
import apiJs from "./assets/api.js?raw";
import appCss from "./assets/app.css?raw";
import appJs from "./assets/app.js?raw";
import domJs from "./assets/dom.js?raw";
import fleetUiJs from "./assets/fleet-ui.js?raw";
import indexHtml from "./assets/index.html?raw";
import jobsUiJs from "./assets/jobs-ui.js?raw";
import rolloutUiJs from "./assets/rollout-ui.js?raw";
import upgradeUiJs from "./assets/upgrade-ui.js?raw";
import viewModelJs from "./assets/view-model.js?raw";

export interface StaticAsset {
  body: string;
  contentType: string;
}

export const DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Sent on every static response (never on the JSON data routes). */
export const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": DASHBOARD_CSP,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const ASSETS: ReadonlyMap<string, StaticAsset> = new Map([
  ["/", { body: indexHtml, contentType: "text/html; charset=utf-8" }],
  [
    "/dashboard/app.js",
    { body: appJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/view-model.js",
    { body: viewModelJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/api.js",
    { body: apiJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/dom.js",
    { body: domJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/fleet-ui.js",
    { body: fleetUiJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/jobs-ui.js",
    { body: jobsUiJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/rollout-ui.js",
    { body: rolloutUiJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/upgrade-ui.js",
    { body: upgradeUiJs, contentType: "text/javascript; charset=utf-8" },
  ],
  [
    "/dashboard/app.css",
    { body: appCss, contentType: "text/css; charset=utf-8" },
  ],
]);

/** Every path the dashboard serves (for tests that compare it to the files). */
export function staticPaths(): string[] {
  return [...ASSETS.keys()];
}

/** The asset served at exactly `pathname`, or `undefined`. */
export function lookupStaticAsset(pathname: string): StaticAsset | undefined {
  return ASSETS.get(pathname);
}

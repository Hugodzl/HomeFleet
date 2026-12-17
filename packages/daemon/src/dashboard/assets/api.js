/**
 * The dashboard's only network access. getJson is read-only; postJson is the
 * one mutating call, used only for /control/upgrade/prepare and
 * /control/upgrade, and it always sends the per-boot token from the page
 * meta. Both rules are enforced by ../assets.scan.test.ts.
 */
export const token =
  document
    .querySelector('meta[name="homefleet-control-token"]')
    ?.getAttribute("content") ?? "";

export async function getJson(path) {
  const response = await fetch(path, {
    method: "GET",
    headers: { "x-homefleet-control": "1" },
    cache: "no-store",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const reason =
      typeof payload.error === "string" ? ` (${payload.error})` : "";
    throw new Error(`${path}: HTTP ${response.status}${reason}`);
  }
  return response.json();
}

/** The only mutating call. Rejects with an Error carrying status and code. */
export async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: {
      "x-homefleet-control": "1",
      "x-homefleet-control-token": token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error ?? `HTTP ${response.status}`);
    error.status = response.status;
    error.code = payload.code;
    throw error;
  }
  return payload;
}

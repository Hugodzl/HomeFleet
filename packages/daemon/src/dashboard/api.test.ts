import { afterEach, expect, test, vi } from "vitest";
import { assertPostPath, postJson } from "./assets/api.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("postJson refuses any path but the two upgrade routes, before touching the network", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  for (const bad of [
    "/control/pair/begin",
    "/control/unpair",
    "/control/upgrade/",
    "/control/upgrade?x=1",
    "http://evil.example/control/upgrade",
    "",
  ]) {
    await expect(postJson(bad, {})).rejects.toThrow(/refusing to POST/);
  }
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(() => assertPostPath("/control/upgrade")).not.toThrow();
  expect(() => assertPostPath("/control/upgrade/prepare")).not.toThrow();
});

test("an allowed path is sent as a POST with the token header", async () => {
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "t".repeat(64) }),
  });
  const fetchSpy = vi.fn(async () => ({
    ok: true,
    json: async () => ({ ok: 1 }),
  }));
  vi.stubGlobal("fetch", fetchSpy);
  await expect(postJson("/control/upgrade", { a: 1 })).resolves.toEqual({
    ok: 1,
  });
  const [, init] = fetchSpy.mock.calls[0] as unknown as [
    string,
    { method: string; headers: Record<string, string> },
  ];
  expect(init.method).toBe("POST");
  expect(init.headers["x-homefleet-control-token"]).toBe("t".repeat(64));
});

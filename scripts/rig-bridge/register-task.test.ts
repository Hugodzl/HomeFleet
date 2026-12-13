/**
 * Static checks on the registration scripts. They are never RUN here:
 * registering a task is Hugo's step (docs/reference/rig-bridge.md).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const register = readFileSync(path.join(here, "register-task.ps1"), "utf8");

describe("register-task.ps1", () => {
  test("runs as the logged-on user, without highest privileges or a stored password", () => {
    expect(register).toMatch(/-LogonType Interactive/);
    expect(register).toMatch(/-RunLevel Limited/);
    expect(register).not.toMatch(/-Password\b/);
    expect(register).not.toMatch(/RunLevel Highest/);
  });

  test("runs the installed copy with the recorded hash, never the repo copy", () => {
    expect(register).toMatch(/install\.mjs/);
    expect(register).toMatch(/\$installed\.runner/);
    expect(register).toMatch(/'--expect-sha256', \$installed\.sha256/);
    expect(register).not.toMatch(/Join-Path \$PSScriptRoot 'runner\.mjs'/);
  });

  test("has no trigger: on demand only", () => {
    expect(register).not.toMatch(/New-ScheduledTaskTrigger/);
  });

  test
    .runIf(process.platform === "win32")
    .each(["register-task.ps1", "unregister-task.ps1"])("%s parses", (file) => {
    const script = `$e = $null; [System.Management.Automation.Language.Parser]::ParseFile('${path.join(here, file)}', [ref]$null, [ref]$e) | Out-Null; $e.Count`;
    const proc = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8" },
    );
    expect(proc.stdout.trim()).toBe("0");
  });

  test("normalizes -BridgeDir and refuses quotes or a trailing backslash in task arguments (review finding 6)", () => {
    expect(register).toMatch(
      /\. \(Join-Path \$PSScriptRoot 'bridge-path\.ps1'\)/,
    );
    expect(register).toMatch(/\$BridgeDir = Resolve-BridgeDir \$BridgeDir/);
    expect(register).toMatch(/\$value\.EndsWith\('\\'\)/);
  });
});

describe.runIf(process.platform === "win32")("Resolve-BridgeDir", () => {
  function resolve(input: string): { out: string; err: string } {
    const script = `. '${path.join(here, "bridge-path.ps1")}'; Resolve-BridgeDir '${input}'`;
    const proc = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8" },
    );
    return { out: proc.stdout.trim(), err: proc.stderr };
  }

  test.each([
    ["D:\\HomeFleetRig\\", "D:\\HomeFleetRig"],
    ["D:\\HomeFleetRig", "D:\\HomeFleetRig"],
    ["D:\\HomeFleetRig\\\\", "D:\\HomeFleetRig"],
    ["D:/HomeFleetRig/", "D:\\HomeFleetRig"],
    ["D:\\a\\..\\HomeFleetRig", "D:\\HomeFleetRig"],
  ])("%s → %s", (input, expected) => {
    expect(resolve(input).out).toBe(expected);
  });

  test.each(["D:\\", "D:", "relative\\dir"])("%s is refused", (input) => {
    const { out, err } = resolve(input);
    expect(out).toBe("");
    expect(err).toMatch(/bridge dir/i);
  });
});

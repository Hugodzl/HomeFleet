/**
 * Holds a file open from a separate PowerShell process WITHOUT delete
 * sharing, so renames of it fail (EBUSY/EPERM) until released. Windows only:
 * this is how the re-review of PR 47 reproduced findings A and C.
 */
import { spawn } from "node:child_process";

export async function holdFile(
  file: string,
  maxHoldMs = 20_000,
): Promise<() => Promise<void>> {
  const literal = file.replaceAll("'", "''");
  const script = `$f = [IO.File]::Open('${literal}', 'Open', 'Read', 'Read'); 'held'; [Console]::Out.Flush(); $null = [Console]::In.ReadLine(); $f.Close()`;
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const safety = setTimeout(() => child.kill(), maxHoldMs);
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => {
      if (d.toString().includes("held")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`holder exited ${code}`)));
  });
  return async () => {
    clearTimeout(safety);
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.on("exit", resolve));
    child.stdin.end("\n");
    await exited;
  };
}

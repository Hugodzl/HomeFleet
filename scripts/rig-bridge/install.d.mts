export function installRunner(options: {
  bridgeDir: string;
  sourceDir: string;
}): Promise<{ runner: string; sha256: string }>;

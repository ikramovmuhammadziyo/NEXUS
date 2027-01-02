import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = path => fileURLToPath(new URL(path, import.meta.url));
const binary = process.platform === "darwin" ? here("../apps/macos/build/NEXUS Reports.app/Contents/MacOS/NexusReports")
  : process.platform === "win32" ? here("../apps/windows/bin/publish/NexusReports.exe") : undefined;
const cli = here("../dist/nexus.js");
if (!binary || !existsSync(binary) || !existsSync(cli)) {
  throw new Error("Build the CLI and native viewer first. See apps/README.md.");
}
const child = spawn(binary, [], {
  env: { ...process.env, NEXUS_DESKTOP_NODE: process.execPath, NEXUS_DESKTOP_CLI: cli },
  stdio: "inherit",
});
child.on("exit", code => { process.exitCode = code ?? 1; });

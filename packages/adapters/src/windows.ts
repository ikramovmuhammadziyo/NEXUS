import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

/**
 * On Windows an npm-installed CLI is a `.cmd` shim, which Node cannot spawn without a shell, and
 * cmd.exe would mangle a prompt passed as an argument. So the shim is read and its real target is
 * started directly. Elsewhere the command is returned unchanged.
 */
export function resolveSpawn(cmd: string, args: string[], platform = process.platform, env: NodeJS.ProcessEnv = process.env) {
  if (platform !== "win32") return { cmd, args };
  const found = isAbsolute(cmd) && existsSync(cmd) ? cmd : (env.PATH ?? env.Path ?? "").split(";").filter(Boolean)
    .flatMap((dir) => [".exe", ".cmd", ".bat"].map((ext) => join(dir, cmd + ext))).find((path) => existsSync(path));
  if (!found || !/\.(cmd|bat)$/i.test(found)) return { cmd: found ?? cmd, args };
  // cmd-shim writes `"%dp0%\node_modules\…\entry" %*` on the line that runs the program.
  const target = [...readFileSync(found, "utf8").matchAll(/"%~?dp0%?\\?([^"%]+)"\s+%\*/g)].at(-1)?.[1];
  if (!target) throw new Error(`${found} is a batch file NEXUS cannot start safely; install the CLI with npm or as an .exe`);
  const path = join(dirname(found), ...target.split(/[\\/]/));
  return /\.exe$/i.test(path) ? { cmd: path, args } : { cmd: process.execPath, args: [path, ...args] };
}

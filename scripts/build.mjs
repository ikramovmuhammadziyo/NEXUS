// Bundles the workspace into dist/, a package that installs without TypeScript.
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const root = read("package.json");
const dependencies = {};
for (const path of ["package.json", ...["protocol", "storage", "adapters", "core", "tui", "cli"].map((p) => `packages/${p}/package.json`)]) {
  for (const [name, version] of Object.entries(read(path).dependencies ?? {})) {
    if (!name.startsWith("@nexus/")) dependencies[name] = version;
  }
}

rmSync("dist", { recursive: true, force: true });
await build({
  entryPoints: ["packages/cli/src/main.ts"], outfile: "dist/nexus.js", bundle: true, platform: "node",
  format: "esm", target: "node22.19", external: Object.keys(dependencies).flatMap((name) => [name, name + "/*"]),
});
chmodSync("dist/nexus.js", 0o755);
writeFileSync("dist/package.json", JSON.stringify({
  name: "@nexus-cli/nexus", version: root.version ?? "1.0.0", type: "module",
  bin: { nexus: "nexus.js" }, engines: root.engines, dependencies,
}, null, 2) + "\n");

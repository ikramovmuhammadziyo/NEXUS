import { execFile } from "node:child_process";
import { cpus, totalmem } from "node:os";

const run = (cmd: string, args: string[]) => new Promise<string>((done) => {
  execFile(cmd, args, { timeout: 3000 }, (error, out) => done(error ? "" : out.trim()));
});
const gb = (bytes: number) => Math.round(bytes / 1024 ** 3);

/** The hardware a local model runs on. llama-server does not report it, so the machine is asked. */
export async function hostInfo(): Promise<string> {
  const nvidia = await run("nvidia-smi", ["--query-gpu=name,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"]);
  if (nvidia) return nvidia.split("\n").map((line) => {
    const [name, used, total, temp] = line.split(",").map((v) => v.trim());
    return `GPU: ${name} · VRAM ${(Number(used) / 1024).toFixed(1)}/${Math.round(Number(total) / 1024)} GB · ${temp}°C`;
  }).join(" · ");
  const chip = process.platform === "darwin" ? await run("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"]) : cpus()[0]?.model.trim();
  const unified = process.platform === "darwin" && process.arch === "arm64";
  return `${unified ? "GPU: " : "CPU: "}${chip || "unknown chip"} · ${gb(totalmem())} GB ${unified ? "unified memory" : "RAM"}`;
}

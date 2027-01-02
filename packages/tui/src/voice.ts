/**
 * `/voice`: hold Space, speak, and the words land in the prompt. Everything runs on this computer:
 * ffmpeg or arecord records, and a speech model in a process of its own writes it down.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";

/** GigaAM Multilingual v2 (MIT, SberDevices): 21 languages, punctuated. Converted for sherpa-onnx by Gramjr. */
const REPO = "Gramjr/GigaAM-Multilingual-v2-sherpa-onnx";
const REVISION = "6e65549410d0638bb58e03bdb19a282a0f5de644";
const ENGINE = "2.0.4"; // sherpa-onnx-node
export interface ModelFile { name: string; size: number; sha256: string }
const FILES: ModelFile[] = [
  { name: "encoder.int8.onnx", size: 778_007_002, sha256: "585ae4b58d7b6b3a9da7c6752f67202b34cbf404135cfa07df824de23b392b48" },
  { name: "decoder.onnx", size: 8_442_691, sha256: "b8485b15e2fa8b77b7d025549ca2a800bc7feacf4fb6dcc364ada2aa34e95a83" },
  { name: "joiner.onnx", size: 6_895_177, sha256: "1f395c76684655825f62a5f0e08d1edb1c6066333b0f64b730958f3b682506fc" },
  { name: "tokens.txt", size: 40_401, sha256: "0d6873073f5ba056dcd2ecd57654f27ff84c2474c7b399b6d39a9dfecdf533f1" },
];
export const DOWNLOAD_MB = 830;

const RATE = 16_000;
/** Terminals report no key release. A held key repeats quickly; a pause in the repeats is the release. */
export const REPEAT_MS = 150, RELEASE_MS = 500;
const HOLD_AFTER = 4, GESTURE_MS = 2000, LONGEST_MS = 120_000, IDLE_MS = 300_000;

const marker = (dir: string) => join(dir, "installed.json");

export function voiceInstalled(dir: string, files = FILES) {
  try {
    const found = JSON.parse(readFileSync(marker(dir), "utf8"));
    return found.revision === REVISION && found.engine === ENGINE && files.every((f) => existsSync(join(dir, "model", f.name))) &&
      existsSync(join(dir, "node_modules", "sherpa-onnx-node", "package.json"));
  } catch { return false; }
}

/** The program that records here, or what to install when it is missing. */
export function recorderProblem(platform = process.platform) {
  const command = platform === "darwin" ? "ffmpeg" : platform === "linux" ? "arecord" : undefined;
  if (!command) return "Voice input works on macOS and Linux";
  if ((process.env.PATH ?? "").split(delimiter).some((folder) => folder && existsSync(join(folder, command)))) return undefined;
  return platform === "darwin" ? "Voice needs ffmpeg: brew install ffmpeg" : "Voice needs arecord: install alsa-utils";
}

async function sha256(file: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

function npm(args: string[], signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("npm", args, { stdio: ["ignore", "ignore", "pipe"], signal });
    let error = "";
    child.stderr.on("data", (chunk) => { error = (error + chunk).slice(-600); });
    child.once("error", reject);
    child.once("close", (code) => code ? reject(new Error("npm could not install the speech engine: " + error.trim().split("\n").at(-1))) : resolve());
  });
}

/** Fetches the engine and the model into `dir`. A file is kept only when its checksum is the expected one. */
export async function installVoice(dir: string, progress: (percent: number) => void, signal: AbortSignal,
  { files = FILES, fetcher = fetch, engine = npm } = {}) {
  mkdirSync(join(dir, "model"), { recursive: true });
  progress(0);
  if (!existsSync(join(dir, "node_modules", "sherpa-onnx-node", "package.json")))
    await engine(["install", "--prefix", dir, "sherpa-onnx-node@" + ENGINE, "--no-audit", "--no-fund", "--ignore-scripts"], signal);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  let done = 0, shown = 0;
  const count = (bytes: number) => {
    done += bytes;
    const percent = Math.min(99, Math.floor(done / total * 100));
    if (percent !== shown) progress(shown = percent);
  };
  for (const file of files) {
    const target = join(dir, "model", file.name);
    if (existsSync(target) && await sha256(target) === file.sha256) { count(file.size); continue; }
    const response = await fetcher(`https://huggingface.co/${REPO}/resolve/${REVISION}/${file.name}`, { signal });
    if (!response.ok || !response.body) throw new Error(`Could not download ${file.name}: HTTP ${response.status}`);
    const hash = createHash("sha256"), part = target + ".part";
    try {
      await pipeline(Readable.fromWeb(response.body as any), new Transform({
        transform(chunk, _encoding, next) { hash.update(chunk); count(chunk.length); next(null, chunk); },
      }), createWriteStream(part), { signal });
      if (hash.digest("hex") !== file.sha256) throw new Error(file.name + " does not match its checksum. Nothing was kept.");
      renameSync(part, target);
    } finally { rmSync(part, { force: true }); }
  }
  writeFileSync(marker(dir), JSON.stringify({ revision: REVISION, engine: ENGINE }) + "\n");
  progress(100);
}

/**
 * The model picks one language for each stretch of audio it is given and can drop words spoken in another,
 * so a recording is cut at its pauses. A stretch with no pause is cut at its quietest moment after `longest`.
 */
export function pieces(pcm: Buffer, longest = 12, pause = 0.4, shortest = 2) {
  const bytes = RATE * 0.03 * 2, frames = (seconds: number) => Math.round(seconds / 0.03);
  const level: number[] = [];
  for (let at = 0; at + bytes <= pcm.length; at += bytes) {
    let sum = 0;
    for (let i = at; i < at + bytes; i += 2) sum += pcm.readInt16LE(i) ** 2;
    level.push(Math.sqrt(sum / (bytes / 2)));
  }
  // Measured against this recording, so it holds for a quiet microphone and a noisy room alike.
  const sorted = [...level].sort((a, b) => a - b), at = (part: number) => sorted[Math.floor(part * (sorted.length - 1))] ?? 0;
  const quiet = Math.min(Math.max(at(0.1) * 2.5, at(0.9) * 0.08), at(0.9) * 0.5);
  const cuts = [0];
  let run = 0;
  for (let i = 0; i < level.length; i++) {
    if (level[i] <= quiet) run++;
    else {
      const middle = i - Math.ceil(run / 2);
      if (run >= frames(pause) && middle - cuts.at(-1)! >= frames(shortest)) cuts.push(middle);
      run = 0;
    }
    if (i - cuts.at(-1)! >= frames(longest)) {
      let best = i, low = Infinity;
      for (let j = cuts.at(-1)! + frames(longest / 2); j < i; j++) {
        const around = level[j - 1] + level[j] + level[j + 1];
        if (around < low) { low = around; best = j; }
      }
      cuts.push(best);
    }
  }
  return cuts.map((cut, i) => pcm.subarray(cut * bytes, i + 1 < cuts.length ? cuts[i + 1] * bytes : pcm.length));
}

function peak(pcm: Buffer) {
  let high = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) high = Math.max(high, Math.abs(pcm.readInt16LE(i)));
  return high;
}

/** Records mono 16 kHz to memory; the audio never touches the disk. */
function record(started: () => void) {
  const mac = process.platform === "darwin";
  const child = spawn(mac ? "ffmpeg" : "arecord", mac
    ? ["-hide_banner", "-loglevel", "error", "-f", "avfoundation", "-i", ":default", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "pipe:1"]
    : ["-q", "-t", "raw", "-f", "S16_LE", "-r", String(RATE), "-c", "1"], { stdio: ["pipe", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  let error = "";
  child.stdin.on("error", () => {});
  child.stdout.on("data", (chunk: Buffer) => { if (!chunks.length) started(); chunks.push(chunk); });
  child.stderr.on("data", (chunk) => { error = (error + chunk).slice(-600); });
  const closed = new Promise<Error | undefined>((resolve) => {
    child.once("error", resolve);
    child.once("close", () => resolve(undefined));
  });
  return {
    async stop() {
      // ffmpeg stops cleanly on "q"; arecord on an interrupt.
      if (mac) child.stdin.end("q"); else child.kill("SIGINT");
      const force = setTimeout(() => child.kill("SIGKILL"), 3000);
      const failed = await closed;
      clearTimeout(force);
      if (failed) throw failed;
      if (!chunks.length && error.trim()) throw new Error("Cannot record: " + error.trim().split("\n").at(-1));
      return Buffer.concat(chunks);
    },
    cancel() { child.kill("SIGKILL"); },
  };
}

/** The model's own process: a crash or a slow load there leaves the terminal alone. */
const WORKER = `
const path = require("node:path");
const dir = process.argv[1];
const sherpa = require(path.join(dir, "node_modules", "sherpa-onnx-node"));
const file = (name) => path.join(dir, "model", name);
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 64 },
  modelConfig: { transducer: { encoder: file("encoder.int8.onnx"), decoder: file("decoder.onnx"), joiner: file("joiner.onnx") },
    modelType: "nemo_transducer", tokens: file("tokens.txt"), numThreads: 2, provider: "cpu", debug: 0 },
});
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, audio } = JSON.parse(line);
  let answer;
  try {
    const raw = Buffer.from(audio, "base64");
    const samples = new Float32Array(raw.length >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = raw.readInt16LE(i * 2) / 32768;
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples });
    recognizer.decode(stream);
    answer = { id, text: recognizer.getResult(stream).text };
  } catch (error) { answer = { id, error: String(error && error.message || error) }; }
  process.stdout.write("\\x1e" + JSON.stringify(answer) + "\\n");
});
`;

/** Loaded on first use and let go after five idle minutes, to give the memory back. */
function recognizer(dir: string) {
  let child: ChildProcessWithoutNullStreams | undefined, idle: ReturnType<typeof setTimeout> | undefined, next = 0;
  const waiting = new Map<number, { resolve: (text: string) => void; reject: (error: Error) => void }>();
  const close = () => { clearTimeout(idle); child?.kill(); child = undefined; };
  const rest = () => {
    clearTimeout(idle);
    idle = setTimeout(() => { if (!waiting.size) close(); }, IDLE_MS);
    idle.unref();
  };
  const start = () => {
    if (child) return child;
    const own = child = spawn(process.execPath, ["-e", WORKER, dir], { stdio: ["pipe", "pipe", "pipe"] });
    let error = "";
    const lost = () => {
      if (child === own) child = undefined;
      else if (child) return;
      const why = error.match(/^\w*Error.*$/m)?.[0] ?? error.trim().split("\n").at(-1);
      for (const job of waiting.values()) job.reject(new Error("The speech model stopped" + (why ? ": " + why : "")));
      waiting.clear();
    };
    own.stdin.on("error", () => {});
    own.stderr.on("data", (chunk) => { error = (error + chunk).slice(-4000); });
    createInterface({ input: own.stdout }).on("line", (line) => {
      if (!line.startsWith("\x1e")) return; // the engine's own messages
      const answer = JSON.parse(line.slice(1));
      const job = waiting.get(answer.id);
      waiting.delete(answer.id);
      if (answer.error) job?.reject(new Error(answer.error)); else job?.resolve(answer.text);
    });
    own.once("error", lost);
    own.once("close", lost);
    return own;
  };
  return {
    close,
    warm() { start(); rest(); },
    transcribe(pcm: Buffer) {
      return new Promise<string>((resolve, reject) => {
        const id = ++next;
        waiting.set(id, { resolve: (text) => { rest(); resolve(text); }, reject });
        start().stdin.write(JSON.stringify({ id, audio: pcm.toString("base64") }) + "\n");
      });
    },
  };
}

export type VoiceStatus = "starting" | "listening" | "transcribing" | undefined;

export function voiceInput({ dir, status, insert, erase, fail }: {
  dir: string;
  status: (now: VoiceStatus) => void;
  insert: (text: string) => void;
  /** Takes back the spaces the held key typed before it counted as held. */
  erase: (spaces: number) => void;
  fail: (error: Error) => void;
}) {
  const model = recognizer(dir);
  let state: "idle" | "warming" | "recording" | "transcribing" = "idle";
  let recorder: ReturnType<typeof record> | undefined, heard = false;
  let typed = 0, quick = 0, last = -Infinity, take = 0;
  let release: ReturnType<typeof setTimeout> | undefined, longest: ReturnType<typeof setTimeout> | undefined;

  function reset() {
    clearTimeout(release);
    clearTimeout(longest);
    state = "idle";
    typed = quick = 0;
    last = -Infinity;
    status(undefined);
  }

  /** Drops the recording and any text still on its way. */
  function cancel() {
    take++;
    recorder?.cancel();
    recorder = undefined;
    reset();
  }

  async function stop() {
    if (state !== "recording" || !recorder) return;
    const source = recorder, mine = take;
    recorder = undefined;
    clearTimeout(release);
    clearTimeout(longest);
    state = "transcribing";
    status("transcribing");
    try {
      const pcm = await source.stop();
      if (mine !== take || pcm.length < RATE * 2 * 0.3) return;
      if (peak(pcm) < 100) throw new Error("No sound. Allow the microphone for your terminal (on macOS: System Settings → Privacy & Security → Microphone).");
      const parts: string[] = [];
      for (const piece of pieces(pcm)) parts.push((await model.transcribe(piece)).trim());
      const text = parts.filter(Boolean).join(" ");
      if (mine === take && text) insert(text);
    } catch (error) {
      if (mine === take) fail(error as Error);
    } finally {
      if (mine === take) reset();
    }
  }

  const released = () => {
    clearTimeout(release);
    release = setTimeout(() => void stop(), RELEASE_MS);
  };
  const open = () => {
    const mine = ++take;
    heard = false;
    recorder = record(() => {
      if (mine !== take) return;
      heard = true;
      if (state === "recording") status("listening");
    });
    model.warm();
  };

  return {
    cancel,
    stop,
    /** Returns true when the space belongs to a held key and must not be typed. */
    space(now = Date.now()) {
      if (state === "recording") { released(); return true; }
      if (state === "transcribing") return false;
      const gap = now - last;
      last = now;
      if (gap > GESTURE_MS) typed = 0;
      quick = gap <= REPEAT_MS ? quick + 1 : 1;
      if (quick === 1 && state === "warming") { recorder?.cancel(); recorder = undefined; state = "idle"; }
      if (quick < HOLD_AFTER) {
        typed++;
        // Open the microphone early so the first word is not lost.
        if (quick === 2) { state = "warming"; open(); release = setTimeout(cancel, RELEASE_MS); }
        return false;
      }
      clearTimeout(release);
      state = "recording";
      erase(typed);
      status(heard ? "listening" : "starting");
      longest = setTimeout(() => void stop(), LONGEST_MS);
      released();
      return true;
    },
    /** Any other key ends the run of spaces. */
    other() {
      if (state === "warming") cancel();
      else if (state === "idle") { typed = quick = 0; last = -Infinity; }
    },
    dispose() { cancel(); model.close(); },
    unload() { model.close(); },
  };
}

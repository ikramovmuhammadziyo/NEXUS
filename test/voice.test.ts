import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { EnginePort } from "@nexus/core";
import { Config } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { runTui } from "../packages/tui/src/index.ts";
import { installVoice, pieces, recorderProblem, voiceInput, voiceInstalled, type VoiceStatus } from "../packages/tui/src/voice.ts";

const NAMES = ["encoder.int8.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt"];
const signal = new AbortController().signal;
let data: string;
beforeEach(() => { data = mkdtempSync(join(tmpdir(), "nexus-voice-")); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(data, { recursive: true, force: true }); });

/** Stands in for the npm install: a recognizer that hears the same words in any sound. */
const engine = (dir: string) => async () => {
  const module = join(dir, "node_modules", "sherpa-onnx-node");
  mkdirSync(module, { recursive: true });
  writeFileSync(join(module, "package.json"), "{}");
  writeFileSync(join(module, "index.js"), `exports.OfflineRecognizer = class {
    constructor() { console.log("engine chatter"); }
    createStream() { return { acceptWaveform() {} }; }
    decode() {}
    getResult() { return { text: " salom from voice " }; }
  };`);
};

/** A microphone that hums until told to stop, under both recorders' names. */
function fakeRecorders() {
  for (const name of ["ffmpeg", "arecord"]) {
    writeFileSync(join(data, name), `#!${process.execPath}
const chunk = Buffer.alloc(3200);
for (let i = 0; i < chunk.length; i += 2) chunk.writeInt16LE(i % 200 < 100 ? 8000 : -8000, i);
process.stdout.write(chunk);
const hum = setInterval(() => process.stdout.write(chunk), 20);
const end = () => { clearInterval(hum); process.stdin.destroy(); };
process.stdin.on("data", end);
process.on("SIGINT", end);
`);
    chmodSync(join(data, name), 0o755);
  }
  vi.stubEnv("PATH", data);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await pause(30); expect(done()).toBe(true); };

test("a recording is cut at its pauses, and a long stretch at its quietest moment", () => {
  const speech = (seconds: number) => {
    const pcm = Buffer.alloc(seconds * 32_000);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 200 < 100 ? 4000 : -4000, i);
    return pcm;
  };
  const seconds = (all: Buffer[]) => all.map((piece) => Math.round(piece.length / 3200) / 10);
  // Two sentences with a breath between them are heard one at a time, each in its own language.
  const two = Buffer.concat([speech(5), Buffer.alloc(32_000), speech(4)]);
  expect(seconds(pieces(two))).toEqual([5.5, 4.5]);
  expect(Buffer.concat(pieces(two)).equals(two)).toBe(true);
  // A short pause inside a sentence does not cut it.
  expect(pieces(Buffer.concat([speech(3), Buffer.alloc(6400), speech(3)]))).toHaveLength(1);

  const long = speech(40);
  long.fill(0, 10 * 32_000, 10 * 32_000 + 6400);
  const cut = pieces(long);
  expect(cut.every((piece) => piece.length <= 12.1 * 32_000 && piece.length % 2 === 0)).toBe(true);
  expect(seconds(cut)[0]).toBeGreaterThanOrEqual(10);
  expect(seconds(cut)[0]).toBeLessThanOrEqual(10.2);
  expect(Buffer.concat(cut).equals(long)).toBe(true);
  expect(pieces(Buffer.alloc(100))).toHaveLength(1);
});

test("a download is kept only when its checksum matches", async () => {
  const body = "model bytes", sha256 = createHash("sha256").update(body).digest("hex");
  const files = [{ name: "a.onnx", size: body.length, sha256 }];
  const dir = join(data, "voice");
  const asked: string[] = [];
  const serve = (text: string) => (async (url: any) => { asked.push(String(url)); return new Response(text); }) as typeof fetch;

  await expect(installVoice(dir, () => {}, signal, { files, fetcher: serve("tampered"), engine: engine(dir) }))
    .rejects.toThrow("does not match its checksum");
  expect(readdirSync(join(dir, "model"))).toEqual([]);
  expect(voiceInstalled(dir, files)).toBe(false);

  const seen: number[] = [];
  await installVoice(dir, (percent) => seen.push(percent), signal, { files, fetcher: serve(body), engine: engine(dir) });
  expect(voiceInstalled(dir, files)).toBe(true);
  expect(seen.at(-1)).toBe(100);
  // The revision is fixed, so what is downloaded cannot change under the same name.
  expect(asked.at(-1)).toMatch(/resolve\/[0-9a-f]{40}\/a\.onnx$/);

  await installVoice(dir, () => {}, signal, { files, fetcher: serve("unused"), engine: engine(dir) });
  expect(asked).toHaveLength(2);
});

test("a platform without a recorder is told so", () => {
  vi.stubEnv("PATH", data);
  expect(recorderProblem("darwin")).toContain("brew install ffmpeg");
  expect(recorderProblem("linux")).toContain("arecord");
  expect(recorderProblem("win32")).toContain("macOS and Linux");
});

test.skipIf(process.platform === "win32")("only a held space records; tapped ones are typed", async () => {
  fakeRecorders();
  const dir = join(data, "voice");
  await engine(dir)();
  const heard: string[] = [], states: VoiceStatus[] = [], erased: number[] = [], errors: Error[] = [];
  const voice = voiceInput({ dir, status: (now) => states.push(now), insert: (text) => heard.push(text),
    erase: (spaces) => erased.push(spaces), fail: (error) => errors.push(error) });
  try {
    expect([voice.space(1000), voice.space(1300), voice.space(1700)]).toEqual([false, false, false]);
    // Held: the keyboard's delay, then repeats. Four spaces are typed and taken back.
    voice.other();
    expect([voice.space(5000), voice.space(5375), voice.space(5465), voice.space(5555), voice.space(5645)])
      .toEqual([false, false, false, false, true]);
    expect(erased).toEqual([4]);
    // Still held while the recorder starts.
    for (let i = 0; i < 100 && (i < 6 || !states.includes("listening")); i++) { expect(voice.space()).toBe(true); await pause(80); }
    expect(states).toContain("listening");
    await until(() => heard.length > 0);
    expect(heard).toEqual(["salom from voice"]);
    expect(errors).toEqual([]);
    expect(states.at(-1)).toBeUndefined();

    // Cancelled: nothing is written.
    for (const at of [9000, 9090, 9180, 9270]) voice.space(at);
    await pause(100);
    voice.cancel();
    await pause(700);
    expect(heard).toHaveLength(1);
  } finally { voice.dispose(); }
}, 20_000);

test.skipIf(process.platform === "win32")("holding Space in the terminal puts the spoken words in the prompt", async () => {
  fakeRecorders();
  vi.stubEnv("HOME", data);
  const store = new Store(":memory:");
  const config = Config.parse({ enabledAgents: ["claude"], llamaEndpoint: "http://127.0.0.1:9" });
  const stub: EnginePort = { persistent: false, send: async () => ({ busy: false, pending: [] }), subscribe: () => () => {}, close: () => {} };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
  const output = Object.assign(new PassThrough(), { columns: 130, rows: 40 });
  let screen = "";
  output.on("data", (chunk) => { screen = (screen + chunk).slice(-80_000); });
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
  const type = async (text: string) => { for (const key of text) { input.write(key); await pause(4); } await pause(80); };
  const hold = async () => { for (let i = 0; i < 8; i++) { input.write(" "); await pause(40); } };
  // As a person does: keep holding until the screen says it is listening, however busy the computer is.
  const speak = async () => {
    screen = "";
    for (let i = 0; i < 150 && (i < 8 || !screen.includes("Tinglayapman")); i++) { input.write(" "); await pause(40); }
  };
  const shows = (text: string) => until(() => stripVTControlCharacters(screen).includes(text));
  try {
    const session = runTui({ root: data, branch: "main", store, config, engine: stub, dataDir: data, configPath: join(data, "config.json") });
    await pause(350);

    // Without the model, /voice asks before downloading anything.
    await type("/voice\r");
    await shows("Download 830 MB");
    input.write("\x1b");
    await pause(150);

    const dir = join(data, "voice");
    await installVoice(dir, () => {}, signal, { files: [], engine: engine(dir) });
    for (const name of NAMES) writeFileSync(join(dir, "model", name), "");

    screen = "";
    await type("/voice\r");
    await shows("Voice on");

    screen = "";
    await type("fix");
    await speak();
    await shows("Tinglayapman");
    await shows("fix salom from voice");

    // Esc throws the recording away and leaves what was typed.
    input.write("\x15");
    await type("keep");
    await speak();
    input.write("\x1b");
    await pause(900);
    screen = "";
    await type("!");
    await shows("keep!");
    expect(stripVTControlCharacters(screen)).not.toContain("salom");

    input.write("\x15");
    await type("/voice off\r");
    await shows("Voice off");
    screen = "";
    await type("x");
    await hold();
    await type("y");
    await shows("x        y");
    input.write("\x15");
    await type("/exit\r");
    await session;
    expect(existsSync(join(data, "config.json"))).toBe(true);
  } finally {
    stdin.mockRestore();
    stdout.mockRestore();
    store.close();
  }
}, 40_000);

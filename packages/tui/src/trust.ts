import { box, clean, fg, frame, strong, wrapWords, type Frame } from "./cells.ts";
import { terminal, type Press } from "./terminal.ts";

export function trustFrame(root: string, chosen: number, width: number, height: number): Frame {
  const size = Math.min(width, 76);
  const room = size - 4;
  const option = (index: number, label: string) =>
    chosen === index ? fg("teal", strong("› " + label)) : fg("muted", "  " + label);
  const panel = box(size, fg("amber", strong("Do you trust this folder?")), [
    "",
    ...wrapWords(clean(root), room).map(strong),
    "",
    ...wrapWords("NEXUS will start coding agents here. They can read, change and run files in this folder, "
      + "and its git hooks and your test command run too.", room),
    "",
    ...wrapWords("Continue only if you wrote this code or know where it came from.", room),
    "",
    option(0, "1. Yes, trust this folder"),
    option(1, "2. No, exit"),
    "",
  ]);
  const lines = [...panel, fg("dim", "↑↓ choose · Enter confirm · Esc exit")];
  const indent = " ".repeat(Math.max(0, Math.floor((width - size) / 2)));
  const top = Math.max(0, Math.floor((height - lines.length) / 2));
  return frame([...Array<string>(top).fill(""), ...lines.map((line) => indent + line)], width, height, process.env.NO_COLOR === undefined);
}

/** The first-run question for a project. Resolves false on No, Esc, Ctrl+C or a closed terminal. */
export function askTrust(root: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let chosen = 0, done = false;
    const opened = Date.now();
    const finish = (answer: boolean, cause?: Error) => {
      if (done) return;
      done = true;
      screen.dispose();
      if (cause) reject(cause); else resolve(answer);
    };
    const press = (key: Press) => {
      if ((key.ctrl && key.name === "c") || key.name === "escape") return finish(false);
      // Keys typed before the question appeared must not answer it.
      if (Date.now() - opened < 300) return;
      if (key.name === "up" || key.name === "down" || key.name === "tab") chosen = 1 - chosen;
      else if (key.text === "1" || key.text === "y") return finish(true);
      else if (key.text === "2" || key.text === "n") return finish(false);
      else if (key.name === "return") return finish(chosen === 0);
      screen.request();
    };
    const screen = terminal((width, height) => trustFrame(root, chosen, width, height), press,
      (cause) => finish(false, cause));
    screen.resume();
  });
}

import type { FileStat } from "@nexus/protocol";

/**
 * Picks each changed file's one-line description out of the agent's reply ("path — what it does",
 * also as a list item or markdown link). It is the agent's own wording; nothing is made up when absent.
 */
export function annotate(files: FileStat[], reply: string): FileStat[] {
  const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  return files.map((file) => {
    const unique = files.filter((other) => base(other.path) === base(file.path)).length === 1;
    for (const line of reply.split("\n")) {
      for (const name of unique ? [file.path, base(file.path)] : [file.path]) {
        const at = line.indexOf(name);
        if (at < 0) continue;
        // Allow closing marks and a link target between the name and the separator.
        const found = /^[\]`*'"]*(?:\([^)]*\))?[`*'"]*\s*(?:—|–|--?\s|:)\s*(.+)$/.exec(line.slice(at + name.length));
        const note = found?.[1].replace(/[`*]|\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
        if (note) return { ...file, note: note.length > 80 ? note.slice(0, 79) + "…" : note };
      }
    }
    return file;
  });
}

import { expect, test } from "vitest";
import { plain } from "../packages/tui/src/cells.ts";
import { markdown } from "../packages/tui/src/markdown.ts";

test("markdown styles headings, lists, quotes, tables, links and fenced code", () => {
  const source = [
    "# Title", "", "- item one", "- [x] done", "1. ordered item", "", "> quoted note", "",
    "**bold** and *italic* and `code` and [link](https://example.test) and ~~old~~", "",
    "```ts", "const value = 1;", "```", "",
    "| A | B |", "|---|---|", "| 1 | 2 |", "", "---",
  ].join("\n");
  const output = markdown(source, 44);
  const flat = output.map(plain).join("\n");
  expect(flat).toContain("Title");
  expect(flat).toContain("• item one");
  expect(flat).toContain("☑ done");
  expect(flat).toContain("1. ordered item");
  expect(flat).toContain("│ quoted note");
  expect(flat.replace(/\n/g, " ")).toContain("bold and italic and code and link and old");
  expect(flat).not.toContain("**");
  expect(flat).not.toContain("https://example.test");
  expect(flat).toContain("┌─ ts");
  expect(flat).toContain("│ const value = 1;");
  expect(flat).toContain("A │ B");
  expect(flat).toContain("─┼─");
  expect(flat).toContain("────");
  for (const width of [20, 44, 80]) {
    for (const line of markdown(source, width)) expect(plain(line).length).toBeLessThanOrEqual(width);
  }
});

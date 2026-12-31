import { clean } from "./cells.ts";
import { choices, Editor, type Dialog, type Workspace } from "./state.ts";
import type { Press } from "./terminal.ts";

export function openDialog(ui: Workspace, title: string, accept: Dialog["accept"], options?: string[], value = "", custom = false, help?: string) {
  const field = new Editor();
  field.set(value);
  ui.error = "";
  ui.dialog = { title, field, index: 0, accept, options, custom, help };
}

export function edit(field: Editor, key: Press) {
  if (key.paste) {
    field.insert(key.text!.replace(/\r\n?/g, "\n").split("\n").map(clean).join("\n"));
    return true;
  }
  if (key.ctrl) {
    if (key.name === "a") field.cursor = 0;
    else if (key.name === "e") field.cursor = field.value.length;
    else if (key.name === "u") field.set("");
    else if (key.name === "j") field.insert("\n");
    else if (key.name === "w") {
      const before = field.value.slice(0, field.cursor).replace(/\S+\s*$/, "");
      field.value = before + field.value.slice(field.cursor);
      field.cursor = before.length;
    } else return false;
    return true;
  }
  switch (key.name) {
    case "up": return field.moveVertical(-1);
    case "down": return field.moveVertical(1);
    case "left": field.move(-1); break;
    case "right": field.move(1); break;
    case "home": field.cursor = 0; break;
    case "end": field.cursor = field.value.length; break;
    case "backspace": field.remove(true); break;
    case "delete": field.remove(false); break;
    case "return":
    case "enter": field.insert("\n"); break;
    default:
      if (!key.text || key.meta || /[\x00-\x1f\x7f]/.test(key.text)) return false;
      field.insert(clean(key.text));
  }
  return true;
}

export function dialogKey(ui: Workspace, key: Press) {
  const d = ui.dialog!;
  const list = choices(d);
  ui.error = "";
  if (key.name === "escape") { ui.dialog = undefined; return; }
  if (key.name === "up" || key.name === "down") {
    if (list.length) d.index = (d.index + list.length + (key.name === "up" ? -1 : 1)) % list.length;
  } else if (key.name === "tab" && list.length) {
    d.field.set(list[d.index]); d.index = 0;
  } else if (key.name === "return" && !key.shift && !key.meta) {
    if (d.options && !d.custom && !list.length) { ui.error = "No matching option"; return; }
    // The highlighted match wins over half-typed search text; an ID that matches nothing is taken as typed.
    const exact = d.index === 0 && list.includes(d.field.value);
    const value = d.options ? (exact ? d.field.value : list[d.index] ?? d.field.value) : d.field.value;
    ui.dialog = undefined;
    try { d.accept((value ?? "").trim()); }
    catch (e) { ui.dialog = d; throw e; }
  } else if (edit(d.field, key)) d.index = 0;
}

/** Answers count only after a pause, so typing never approves a command or skips a task. */
export const deliberate = (quietSince: number, now: number) => now - quietSince >= 500;

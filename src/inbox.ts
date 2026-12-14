// The approval inbox as a table to pick a task from.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { age, formatExecutor, type Task } from "./protocol.ts";

/** A task that waits, and the one it is about, e.g. whose output it would read. */
export interface Item { task: Task; of?: Task }

const params = (t: Task) =>
  t.redacted
    ? "(params hidden)"
    : Object.entries(t.params).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");

const HEAD = ["Task", "Operation", "On", "Details", "Waiting"];
const DETAILS = 3;
const ROWS = 10;

function cells({ task, of }: Item, now: number): string[] {
  const about = of ? `task ${of.id}: ${of.op} ${params(of)}` : params(task);
  return [String(task.id), task.op, formatExecutor(task.executor), about, age(now - (task.history[0]?.at_ms ?? now))];
}

/** The id picked, or undefined to leave. Each cell is one line; the decision shows everything. */
export async function pick(
  ctx: ExtensionContext,
  items: Item[],
  selected: number,
  printable: (s: string) => string,
): Promise<number | undefined> {
  const rows = items.map((i) => cells(i, Date.now()).map((c) => printable(c.replace(/\s+/g, " "))));
  if (ctx.mode !== "tui") {
    const lines = rows.map((r) => r.join("  "));
    const choice = await ctx.ui.select("Waiting for approval", lines);
    return choice === undefined ? undefined : items[lines.indexOf(choice)].task.id;
  }
  let at = Math.min(Math.max(0, selected), items.length - 1);
  const id = await ctx.ui.custom<number | null>((tui, theme, keys, done) => ({
    invalidate() {},
    handleInput(data: string) {
      if (keys.matches(data, "tui.select.up")) at = (at + items.length - 1) % items.length;
      else if (keys.matches(data, "tui.select.down")) at = (at + 1) % items.length;
      else if (keys.matches(data, "tui.select.pageUp")) at = Math.max(0, at - ROWS);
      else if (keys.matches(data, "tui.select.pageDown")) at = Math.min(items.length - 1, at + ROWS);
      else if (keys.matches(data, "tui.select.confirm")) return done(items[at].task.id);
      else if (keys.matches(data, "tui.select.cancel")) return done(null);
      tui.requestRender();
    },
    render(width: number): string[] {
      const caps = [8, 24, 28, Infinity, 8];
      const widths = HEAD.map((h, c) => Math.min(caps[c], Math.max(visibleWidth(h), ...rows.map((r) => visibleWidth(r[c])))));
      // Borders and padding take 3 a column and 1 more; what is left goes to the details.
      const others = widths.reduce((sum, w, c) => sum + (c === DETAILS ? 0 : w), 0);
      widths[DETAILS] = Math.max(8, width - others - 3 * HEAD.length - 1);
      const border = (s: string) => theme.fg("border", s);
      const rule = (l: string, m: string, r: string) => border(l + widths.map((w) => "─".repeat(w + 2)).join(m) + r);
      const row = (r: string[], style: (s: string) => string) =>
        border("│") +
        r.map((cell, c) => {
          const text = truncateToWidth(cell, widths[c], "…");
          return style(` ${text}${" ".repeat(Math.max(0, widths[c] - visibleWidth(text)))} `);
        }).join(border("│")) +
        border("│");
      const first = Math.min(Math.max(0, at - ROWS + 1), Math.max(0, items.length - ROWS));
      const range = items.length > ROWS ? ` (${first + 1}-${Math.min(items.length, first + ROWS)} of ${items.length})` : "";
      return [
        theme.fg("accent", theme.bold(`Waiting for approval${range}`)),
        rule("┌", "┬", "┐"),
        row(HEAD, (s) => theme.bold(s)),
        rule("├", "┼", "┤"),
        ...rows
          .slice(first, first + ROWS)
          .map((r, i) => row(r, (s) => (first + i === at ? theme.bg("selectedBg", theme.fg("accent", s)) : s))),
        rule("└", "┴", "┘"),
        theme.fg("dim", "↑↓ select  enter decide  escape close"),
      ].map((line) => truncateToWidth(line, width));
    },
  }));
  return id ?? undefined;
}

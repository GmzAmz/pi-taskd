// Text for the model. taskd never truncates; this is where it happens, always
// said in the text, with how to read on.

import { formatExecutor, type Chunk, type Task, type TaskResult } from "./protocol.ts";

export const DEFAULT_BYTES = 16 * 1024;
export const MAX_BYTES = 48 * 1024;

/** `text` from byte `from`, at most `limit` bytes, cut between characters. */
export function slice(text: string, from: number, limit: number) {
  const buf = Buffer.from(text, "utf8");
  const inside = (i: number) => i < buf.length && (buf[i] & 0xc0) === 0x80;
  if (from > buf.length || inside(from)) {
    throw new Error(`byte ${from} is not a character boundary in ${buf.length} bytes`);
  }
  let end = Math.min(buf.length, from + limit);
  while (end > from && inside(end)) end--;
  if (end === from && from < buf.length) {
    end++; // always make progress
    while (inside(end)) end++;
  }
  return { text: buf.toString("utf8", from, end), next: end, total: buf.length };
}

export function resultText(r: TaskResult): string {
  switch (r.kind) {
    case "completed":
      return r.output;
    case "error":
      return r.message;
    case "exited":
    case "cancelled":
      return r.stderr ? `${r.stdout}${r.stdout && !r.stdout.endsWith("\n") ? "\n" : ""}[stderr]\n${r.stderr}` : r.stdout;
  }
}

const clip = (s: string, max = 200) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function taskLine(t: Task): string {
  const params = Object.entries(t.params ?? {}).map(([k, v]) => `${k}=${clip(JSON.stringify(v), 60)}`);
  const what = [formatExecutor(t.executor), t.op, ...(t.redacted ? ["(redacted: reading it needs approval)"] : params)];
  const on = t.waiting_on?.length ? ` on ${t.waiting_on.join(", ")}` : "";
  return `task ${t.id}: ${t.state}${on} · ${clip(what.join(" "), 300)}`;
}

export function taskText(t: Task, limit = DEFAULT_BYTES): string {
  const lines = [taskLine(t)];
  const note = t.history.at(-1)?.note;
  if (note) lines.push(`note: ${clip(note, 1000)}`);
  if (t.parent !== undefined) lines.push(`submitted by task ${t.parent}`);
  if (t.remote) lines.push(`forwarded to ${t.remote.peer}${t.remote.id === undefined ? "" : ` as its task ${t.remote.id}`}`);
  if (t.state === "waiting") {
    lines.push(
      "The task is recorded and continues by itself once that is settled. Do not submit it again; you will be told when it ends.",
    );
  } else if (t.state === "closing") {
    lines.push("The executor has returned. Waiting for child tasks to settle.");
  } else if (t.state === "running" || t.state === "submitted") {
    lines.push(`Still going; you will be told when it ends. Output so far: taskd_output id=${t.id}.`);
  }
  if (t.result) {
    if (t.result.kind === "exited") lines.push(`exit code: ${t.result.code ?? "none (killed by a signal)"}`);
    const r = slice(resultText(t.result), 0, limit);
    lines.push(r.total ? `result:\n${r.text}` : "result: empty");
    if (r.next < r.total) {
      lines.push(`[truncated: bytes 0-${r.next} of ${r.total}; read on with taskd_output id=${t.id} source=result from=${r.next}]`);
    }
  }
  return lines.join("\n");
}

/** Chunks as text, saying where the stream changes from or to other than stdout. */
export function chunksText(chunks: Chunk[]): string {
  let out = "";
  let stream = "stdout";
  for (const c of chunks) {
    if (c.stream !== stream) {
      out += `${out && !out.endsWith("\n") ? "\n" : ""}[${c.stream}]\n`;
      stream = c.stream;
    }
    out += c.data;
  }
  return out;
}

/** A page of chunks already held, as taskd's `output` would cut it. */
export function pageChunks(chunks: Chunk[], from: number, limit: number) {
  const page: Chunk[] = [];
  const last = chunks.at(-1);
  const total = last ? last.offset + Buffer.byteLength(last.data) : 0;
  if (from > total) throw new Error(`byte ${from} is past the end (${total} bytes)`);
  let next = from;
  let left = limit;
  for (const c of chunks) {
    if (c.offset + Buffer.byteLength(c.data) <= next) continue;
    if (left <= 0) break;
    const s = slice(c.data, next - c.offset, left);
    page.push({ ...c, offset: next, data: s.text });
    left -= c.offset + s.next - next;
    next = c.offset + s.next;
    if (s.next < s.total) break;
  }
  return { chunks: page, next, atEnd: next === total };
}

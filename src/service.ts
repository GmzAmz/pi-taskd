// What the tools do, without pi: an MCP adapter can use the same class.
// Every capability goes through taskd with the agent's tokens; nothing here
// decides what is allowed, and nothing here can approve.

import { describe, entries, executorLines, parseScope, search, summaryLine, type Source } from "./catalogue.ts";
import { Client, ConnectionError } from "./client.ts";
import { chunksText, DEFAULT_BYTES, MAX_BYTES, pageChunks, resultText, slice, taskLine, taskText } from "./format.ts";
import { isTerminal, parseExecutor, type Request, type Response, type State, type Task } from "./protocol.ts";
import type { AgentTokens } from "./tokens.ts";

type Part = "task" | "output";

/** What a result says about tasks, kept in the session so watches survive a reload. */
export interface Note {
  socket: string;
  tasks: { id: number; state: State; created: number }[];
  /** `taskd/local read` tasks standing in for reads that need approval. */
  reads?: { target: number; part: Part; id: number }[];
}

export interface Reply { text: string; isError?: boolean; note?: Note }

export interface Hooks {
  /** A task this session was waiting for has ended. */
  ended?: (text: string, note: Note) => void;
  /** The watched tasks, after any change. */
  changed?: (watched: Task[]) => void;
}

const bad = (s: State) => s === "failed" || s === "denied" || s === "invalid";
const created = (t: Task) => t.history[0]?.at_ms ?? 0;
const clamp = (n: number | undefined, dflt: number, max: number) => Math.min(max, Math.max(0, n ?? dflt));

export const MAX_WAIT_SECONDS = 60;
const SUBMIT_WAIT_SECONDS = 10;
const PAGE = 20;

export class Service {
  client: Client;
  private tokens: AgentTokens;
  private peers: string[];
  private hooks: Hooks;
  /** Unfinished tasks to report the end of: id to creation time. */
  private watched = new Map<number, number>();
  private states = new Map<number, Task>();
  /** A read that needs approval is one task, asked again rather than recorded again. */
  private reads = new Map<string, number>();
  /** Tasks a tool call is waiting on now: it reports them, not the watch. */
  private busy = new Map<number, number>();
  private stopStream?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private backoff = 1000;
  private closed = false;
  /**
   * Params of tasks submitted here, as taskd recorded them. It hides those of a
   * finished sensitive task, which whoever approves reading it needs to see.
   */
  readonly submitted = new Map<number, Task["params"]>();
  /** Which `restart` is the current one. */
  private turn = 0;

  constructor(client: Client, tokens: AgentTokens, peers: string[] = [], hooks: Hooks = {}) {
    this.client = client;
    this.tokens = tokens;
    this.peers = peers;
    this.hooks = hooks;
  }

  // --- tools ---

  async discover(
    p: { query?: string; executor?: string; operation?: string; offset?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<Reply> {
    const scope = p.executor ? parseScope(p.executor) : {};
    const { sources, problems } = await this.sources(scope.peer, signal);
    const notes = problems.map((x) => `[${x}]`);
    const all = entries(sources, scope);
    const within = p.executor ? ` on ${p.executor}` : "";

    if (p.operation) {
      const found = all.filter((e) => e.op.name === p.operation);
      if (!found.length) {
        return { text: [`No operation ${JSON.stringify(p.operation)}${within}. Try query instead.`, ...notes].join("\n"), isError: true };
      }
      return { text: this.page(found.map(describe), p, "declaration", "\n\n", notes) };
    }
    if (p.query) {
      const found = search(all, p.query);
      if (!found.length) return { text: [`Nothing matches ${JSON.stringify(p.query)}${within}.`, ...notes].join("\n") };
      return { text: this.page(found.map(summaryLine), p, "operation", "\n", notes) };
    }
    // `peer:` alone names no backend, so it lists that peer's executors.
    if (scope.backend) {
      if (!all.length) return { text: [`Nothing${within}.`, ...notes].join("\n"), isError: true };
      return { text: this.page(all.map(summaryLine), p, "operation", "\n", notes) };
    }
    return { text: this.page(executorLines(sources, scope), p, "executor", "\n", notes) };
  }

  async submit(
    p: { executor: string; operation: string; params?: Record<string, unknown>; wait_seconds?: number },
    signal?: AbortSignal,
    progress?: (text: string) => void,
  ): Promise<Reply> {
    const executor = parseExecutor(p.executor);
    signal?.throwIfAborted();
    let task: Task;
    try {
      // Not tied to `signal`: once sent, taskd has the task, and dropping the
      // answer would lose its id.
      task = await this.fresh(async () =>
        this.client.submit(
          { type: "submit", executor, op: p.operation, params: p.params ?? {} },
          await this.tokens.request(executor, p.operation),
        ),
      );
    } catch (e) {
      if (e instanceof ConnectionError && e.sent) {
        throw new Error(`${e.message}. The task may have been taken: look with taskd_tasks before submitting it again.`);
      }
      throw e;
    }
    this.submitted.set(task.id, task.params);
    this.see(task);
    progress?.(taskLine(task));
    const seconds = clamp(p.wait_seconds, SUBMIT_WAIT_SECONDS, MAX_WAIT_SECONDS);
    // Waiting on a provider may take hours: hand back the task at once.
    // A finished one is read again too, so its result is read under policy.
    if (task.state === "waiting" || task.state === "denied" || task.state === "invalid") return this.reply(task);
    try {
      return await this.inspect(task.id, seconds, signal);
    } catch (e) {
      return { text: `${taskLine(task)}\n[submitted, but reading it back failed: ${(e as Error).message}]`, note: this.note([task]) };
    }
  }

  async tasks(
    p: { id?: number; wait_seconds?: number; state?: State[]; executor?: string; operation?: string; offset?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<Reply> {
    if (p.id !== undefined) return this.inspect(p.id, clamp(p.wait_seconds, 0, MAX_WAIT_SECONDS), signal);
    const r = await this.ask(
      {
        type: "list",
        filter: {
          ...(p.state?.length ? { state: p.state } : {}),
          ...(p.executor ? { executor: [p.executor] } : {}),
          ...(p.operation ? { op: [p.operation] } : {}),
        },
      },
      signal,
    );
    if (r.type !== "tasks") throw new Error(`unexpected ${r.type} answer to a list`);
    if (!r.tasks.length) return { text: "No such tasks that this token may read." };
    return { text: this.page(r.tasks.sort((a, b) => b.id - a.id).map(taskLine), p, "task", "\n", ["newest first"]) };
  }

  async output(
    p: { id: number; source?: "output" | "result"; from?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<Reply> {
    const from = p.from ?? 0;
    const limit = Math.max(1, clamp(p.limit, DEFAULT_BYTES, MAX_BYTES));
    const footer = (next: number, more: string) => `\n[bytes ${from}-${next}; ${more}]`;

    if (p.source === "result") {
      const got = await this.read(p.id, "task", 0, signal);
      if ("reply" in got) return got.reply;
      if (got.r.type !== "task") throw new Error(`unexpected ${got.r.type} answer to a read`);
      const { task } = got.r;
      this.see(task);
      if (!task.result) return { text: `${taskLine(task)}\nIt has no result.`, note: this.note([task]) };
      const s = slice(resultText(task.result), from, limit);
      const more = s.next < s.total ? `of ${s.total}; read on with source=result from=${s.next}` : "end of the result";
      return { text: s.text + footer(s.next, more) };
    }

    const got = await this.read(p.id, "output", 0, signal, { from, limit });
    if ("reply" in got) return got.reply;
    if (got.r.type !== "output") throw new Error(`unexpected ${got.r.type} answer to an output read`);
    const { chunks, next, end } = got.r;
    if (end && next === 0) {
      return { text: `Task ${p.id} printed nothing. It may still have a result: taskd_tasks id=${p.id}.` };
    }
    const more = end
      ? "end of the output"
      : chunks.length
        ? `read on with from=${next}`
        : `nothing more yet, the task is still going; ask again from=${next} later`;
    return { text: chunksText(chunks) + footer(next, more) };
  }

  async cancel(p: { id: number; force?: boolean }, signal?: AbortSignal): Promise<Reply> {
    return this.submit(
      {
        executor: "taskd/local",
        operation: "cancel",
        params: { id: p.id, mode: p.force ? "force" : "graceful" },
        wait_seconds: 12, // the op itself gives up after 10
      },
      signal,
    );
  }

  // --- reading ---

  /** The agent's tokens stop working when a block above them is revoked: say so once, then start over. */
  private async fresh<T>(use: () => Promise<T>): Promise<T> {
    try {
      return await use();
    } catch (e) {
      if (/token revoked|bad token/.test((e as Error).message)) this.tokens.forget();
      throw e;
    }
  }

  private ask(req: Request, signal?: AbortSignal) {
    return this.fresh(async () => this.client.request(req, await this.tokens.read(), signal));
  }

  private async sources(peer: string | undefined, signal?: AbortSignal) {
    const wanted: (string | undefined)[] = peer ? [peer] : [undefined, ...this.peers];
    const problems: string[] = [];
    const sources = await Promise.all(
      wanted.map(async (name): Promise<Source | undefined> => {
        try {
          const r = await this.ask({ type: "backends", ...(name ? { peer: name } : {}) }, signal);
          if (r.type !== "backends") throw new Error(`unexpected ${r.type} answer`);
          return { peer: name, backends: r.backends };
        } catch (e) {
          // An unreachable extra peer should not hide the rest.
          if (!name || peer) throw e;
          problems.push(`linked taskd ${name} could not be asked: ${(e as Error).message}`);
        }
      }),
    );
    return { sources: sources.filter((s) => s !== undefined), problems };
  }

  private async inspect(id: number, seconds: number, signal?: AbortSignal): Promise<Reply> {
    this.busy.set(id, (this.busy.get(id) ?? 0) + 1);
    try {
      const got = await this.read(id, "task", seconds, signal);
      if ("reply" in got) return got.reply;
      if (got.r.type !== "task") throw new Error(`unexpected ${got.r.type} answer to a read`);
      this.see(got.r.task);
      return this.reply(got.r.task);
    } finally {
      const n = this.busy.get(id)! - 1;
      if (n) this.busy.set(id, n);
      else this.busy.delete(id);
      // If the watch kept quiet about its end for this call's sake and the
      // call did not see it, a fresh stream says so.
      if (this.watched.has(id)) this.restart();
    }
  }

  /** A read taskd answers, or what to tell the model about the read task it became. */
  private async read(
    id: number,
    part: Part,
    seconds: number,
    signal?: AbortSignal,
    page: { from: number; limit: number } = { from: 0, limit: DEFAULT_BYTES },
  ): Promise<{ r: Response } | { reply: Reply }> {
    const key = `${id}:${part}`;
    const known = this.reads.get(key);
    let read: Task;
    if (known === undefined) {
      const r = await this.ask(
        part === "output"
          ? { type: "output", id, ...page }
          : seconds > 0
            ? { type: "wait", id, timeout_ms: Math.round(seconds * 1000) }
            : { type: "get", id },
        signal,
      );
      if (r.type !== "read_task") return { r };
      read = r.task;
      this.reads.set(key, read.id);
    } else {
      const r = await this.ask(
        seconds > 0 ? { type: "wait", id: known, timeout_ms: Math.round(seconds * 1000) } : { type: "get", id: known },
        signal,
      );
      if (r.type !== "task") throw new Error(`unexpected ${r.type} answer to a read`);
      read = r.task;
    }
    this.see(read);

    if (read.state === "done" && read.result?.kind === "completed") {
      const value = JSON.parse(read.result.output);
      if (part === "task") {
        // Approved while it ran: that copy is out of date, so ask again next time.
        if (!isTerminal((value as Task).state)) this.reads.delete(key);
        return { r: { type: "task", task: value as Task } };
      }
      const all = value as Extract<Response, { type: "output" }>;
      const cut = pageChunks(all.chunks, page.from, page.limit);
      if (cut.atEnd && !all.end) this.reads.delete(key);
      return { r: { type: "output", id, chunks: cut.chunks, next: cut.next, end: cut.atEnd && all.end } };
    }
    // The target itself is over or not for us to follow; its reader is what is left.
    this.unwatch(id);
    const note: Note = {
      ...this.note([read]),
      reads: isTerminal(read.state) ? [] : [{ target: id, part, id: read.id }],
    };
    if (isTerminal(read.state)) {
      this.reads.delete(key);
      return { reply: { text: `Reading task ${id} was not allowed.\n${taskText(read)}`, isError: true, note } };
    }
    const tool = part === "task" ? `taskd_tasks id=${id}` : `taskd_output id=${id}`;
    return {
      reply: {
        text:
          `Reading task ${id}${part === "output" ? "'s output" : ""} needs approval first; that is ${taskLine(read)}\n` +
          `Task ${id} itself has already been taken: do not submit it again. You will be told when the read is settled; then call ${tool} again.`,
        note,
      },
    };
  }

  // --- text ---

  private reply(task: Task): Reply {
    return { text: taskText(task), isError: bad(task.state), note: this.note([task]) };
  }

  private note(tasks: Task[]): Note {
    return {
      socket: this.client.socket,
      tasks: tasks.map((t) => ({ id: t.id, state: t.state, created: created(t) })),
    };
  }

  private page(
    items: string[],
    p: { offset?: number; limit?: number },
    noun: string,
    sep: string,
    notes: string[] = [],
  ): string {
    const offset = clamp(p.offset, 0, items.length);
    const limit = Math.max(1, clamp(p.limit, PAGE, 100));
    const shown: string[] = [];
    let bytes = 0;
    for (const item of items.slice(offset, offset + limit)) {
      bytes += Buffer.byteLength(item) + sep.length;
      if (bytes > MAX_BYTES && shown.length) break;
      shown.push(item);
    }
    const next = offset + shown.length;
    const range = shown.length ? `${offset + 1}-${next} of ${items.length}` : `none of ${items.length}`;
    const more = next < items.length ? `; more with offset=${next}` : "";
    const head = `${items.length === 1 ? noun : `${noun}s`} ${range}${more}`;
    const body = shown.join(sep);
    const cut = slice(body, 0, MAX_BYTES);
    const lost = cut.next < cut.total ? `\n[truncated: first ${cut.next} of ${cut.total} bytes]` : "";
    return [head, cut.text + lost, ...notes].join(sep === "\n\n" ? "\n\n" : "\n");
  }

  // --- watching ---

  /** Rebuild from the notes of an earlier run of this session, in order. */
  restore(notes: Note[]) {
    for (const n of notes) {
      if (n.socket !== this.client.socket) continue;
      for (const t of n.tasks) {
        if (isTerminal(t.state)) this.watched.delete(t.id);
        else this.watched.set(t.id, t.created);
      }
      for (const r of n.reads ?? []) {
        this.reads.set(`${r.target}:${r.part}`, r.id);
        this.watched.delete(r.target);
      }
    }
    this.restart();
  }

  close() {
    this.closed = true;
    this.turn++;
    this.stopStream?.();
    clearTimeout(this.timer);
  }

  private see(t: Task) {
    if (isTerminal(t.state)) this.unwatch(t.id);
    else if (!this.watched.has(t.id)) {
      this.watched.set(t.id, created(t));
      this.states.set(t.id, t);
      this.restart();
    }
  }

  private unwatch(id: number) {
    if (!this.watched.delete(id)) return;
    this.states.delete(id);
    if (!this.watched.size) this.restart();
    this.changed();
  }

  private changed() {
    this.hooks.changed?.([...this.states.values()]);
  }

  /** One `list` stream over the watched ids. It starts with how they are now, so nothing is missed between streams. */
  private restart() {
    this.stopStream?.();
    this.stopStream = undefined;
    clearTimeout(this.timer);
    const turn = ++this.turn;
    if (this.closed || !this.watched.size) return;
    const again = () => {
      if (turn !== this.turn || this.closed) return;
      this.stopStream = undefined;
      this.timer = setTimeout(() => this.restart(), this.backoff);
      this.timer.unref?.();
      this.backoff = Math.min(this.backoff * 2, 60_000);
    };
    const open = (token: string) => {
      if (turn !== this.turn || this.closed) return;
      this.stopStream = this.client.stream(
        { type: "list", filter: { ids: [...this.watched.keys()] }, stream: true },
        token,
        (r) => {
          if (r.type !== "tasks") return; // an error; the close that follows retries
          this.backoff = 1000;
          for (const t of r.tasks) this.heard(t);
          this.changed();
        },
        again,
      );
    };
    this.tokens.read().then(open).catch(again); // no token to be had just now
  }

  private heard(t: Task) {
    const since = this.watched.get(t.id);
    if (since === undefined) return;
    // Another task under an old id: taskd's state was reset.
    if (since && created(t) !== since) return this.unwatch(t.id);
    this.states.set(t.id, t);
    if (!isTerminal(t.state) || this.busy.has(t.id)) return;
    this.unwatch(t.id);
    const read = [...this.reads].find(([, id]) => id === t.id)?.[0].split(":");
    const tool = read?.[1] === "output" ? "taskd_output" : "taskd_tasks";
    const how = read
      ? `This was the read of task ${read[0]}; call ${tool} id=${read[0]} to ${t.state === "done" ? "see it" : "see why"}.`
      : `See its result with taskd_tasks id=${t.id}.`;
    this.hooks.ended?.(`${taskLine(t)}\n${how}`, this.note([t]));
  }
}

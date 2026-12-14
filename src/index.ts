import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Client, loadConfig } from "./client.ts";
import { taskLine } from "./format.ts";
import { pick, type Item } from "./inbox.ts";
import { checkRule, grantable, Person } from "./person.ts";
import { formatExecutor, STATES, type Task } from "./protocol.ts";
import { MAX_WAIT_SECONDS, Service, type Note, type Reply } from "./service.ts";
import { AgentTokens, PersonTokens, Taskc } from "./tokens.ts";

const TOOLS = ["taskd_discover", "taskd_submit", "taskd_tasks", "taskd_output", "taskd_cancel"];
const MESSAGE = "taskd-task";
const SHORTCUT = "alt+a";

type Details = { taskd?: Note } | undefined;

/** Output is other programs' text: keep its escape sequences off the terminal. */
const printable = (s: string) => s.replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");

const str = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

export default function (pi: ExtensionAPI) {
  pi.registerFlag("taskd-socket", { description: "taskd's Unix socket [default: $TASKD_SOCKET, or taskd's own default]", type: "string" });
  pi.registerFlag("taskd-token-file", { description: "File holding this client's taskd token [default: $TASKD_TOKEN, $TASKD_TOKEN_FILE]", type: "string" });
  pi.registerFlag("taskd-taskc", { description: "The taskc to make tokens with [default: $TASKD_TASKC, or taskc]", type: "string" });
  pi.registerFlag("taskd-peers", { description: "Linked taskds to include in discovery, comma separated [default: $TASKD_PEERS]", type: "string" });
  pi.registerFlag("taskd-only", { description: "Refuse every tool but taskd's, and offer approving here", type: "boolean", default: false });

  let service: Service | undefined;
  let person: Person | undefined;
  let deciding = false;
  const flag = (name: string) => {
    const v = pi.getFlag(name);
    return typeof v === "string" && v ? v : undefined;
  };
  const config = () =>
    loadConfig({ socket: flag("taskd-socket"), tokenFile: flag("taskd-token-file"), taskc: flag("taskd-taskc"), peers: flag("taskd-peers") });
  const only = () => pi.getFlag("taskd-only") === true;

  const showStatus = (ctx: ExtensionContext, watched: Task[]) => {
    const waiting = watched.filter((t) => t.state === "waiting").length;
    const going = watched.length - waiting;
    const parts = [going && `${going} running`, waiting && `${waiting} waiting`].filter(Boolean);
    ctx.ui.setStatus("taskd", parts.length ? `taskd: ${parts.join(", ")}` : undefined);
    const asking = watched.filter((t) => t.state === "waiting" && t.waiting_on?.includes("approval"));
    ctx.ui.setWidget(
      "taskd",
      person && asking.length
        ? [
            ...asking.slice(0, 3).map((t) => printable(taskLine(t)).slice(0, 200)),
            `${asking.length} waiting for you: ${SHORTCUT} or /approvals to decide`,
          ]
        : undefined,
    );
  };

  pi.on("session_start", (_event, ctx) => {
    service?.close();
    const c = config();
    const client = new Client(c.socket);
    const taskc = new Taskc(c.taskc, c.socket);
    // The end of the id: the start of a UUIDv7 is the time, shared by sessions started together.
    const name = `pi-${ctx.sessionManager.getSessionId().slice(-12)}`;
    // Only where the agent has no other tools: with bash it could read the token file and approve for itself.
    person = only() && ctx.hasUI ? new Person(client, new PersonTokens(taskc, c.token), name) : undefined;
    service = new Service(client, new AgentTokens(taskc, c.token, name), c.peers, {
      ended: (content, taskd) =>
        pi.sendMessage(
          { customType: MESSAGE, content, display: true, details: { taskd } },
          { triggerTurn: true, deliverAs: "steer" },
        ),
      changed: (watched) => showStatus(ctx, watched),
    });
    const notes: Note[] = [];
    for (const e of ctx.sessionManager.getBranch()) {
      let details: unknown;
      if (e.type === "message" && e.message.role === "toolResult" && TOOLS.includes(e.message.toolName)) details = e.message.details;
      else if (e.type === "custom_message" && e.customType === MESSAGE) details = e.details;
      const note = (details as Details)?.taskd;
      if (note) notes.push(note);
    }
    service.restore(notes);
    if (only()) pi.setActiveTools(TOOLS);
  });

  pi.on("session_shutdown", () => {
    service?.close();
    service = undefined;
    person = undefined;
  });

  // Other extensions may activate tools later, and codemode reaches tools that
  // are not active, so the refusal is what counts; the rest is tidiness.
  pi.on("before_agent_start", () => {
    if (only()) pi.setActiveTools(TOOLS);
  });
  pi.on("tool_call", (event) => {
    if (only() && !TOOLS.includes(event.toolName)) {
      return { block: true, reason: `Only taskd tools may be used here; find an operation for this with taskd_discover.` };
    }
  });

  const running = () => {
    if (!service) throw new Error("taskd: no session");
    return service;
  };
  const result = (r: Reply) => ({
    content: [{ type: "text" as const, text: r.text }],
    details: (r.note ? { taskd: r.note } : undefined) as Details,
    isError: r.isError ?? false,
  });

  const rendering = (name: string) => ({
    renderCall(args: Record<string, unknown> | undefined, theme: any) {
      const { executor, operation, params, ...rest } = args ?? {};
      const flat = { ...(params && typeof params === "object" ? params : {}), ...rest };
      const words = [
        ...[executor, operation].filter((x) => x !== undefined).map(str),
        ...Object.entries(flat).map(([k, v]) => `${k}=${str(v)}`),
      ];
      const line = printable(words.join(" ").replace(/\s+/g, " "));
      const short = line.length > 300 ? `${line.slice(0, 299)}…` : line;
      return new Text(`${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("muted", short)}`, 0, 0);
    },
    renderResult(r: { content: { type: string; text?: string }[] }, o: { expanded: boolean }, theme: any, context: any) {
      const lines = printable(r.content.map((c) => c.text ?? "").join("\n")).split("\n");
      const shown = o.expanded ? lines : lines.slice(0, 8);
      let text = theme.fg("toolOutput", shown.join("\n"));
      if (shown.length < lines.length) {
        text += `\n${theme.fg("dim", `… ${lines.length - shown.length} more lines`)} (${context.keyHint("app.tools.expand", "to expand")})`;
      }
      return new Text(text, 0, 0);
    },
  });

  const id = (description: string) => Type.Integer({ minimum: 1, description });
  const offset = Type.Optional(Type.Integer({ minimum: 0, description: "Entries to skip" }));
  const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Entries to show (default 20)" }));

  pi.registerTool({
    name: "taskd_discover",
    label: "taskd discover",
    description:
      "Find what can be run through taskd. Without arguments: every executor (an account, server or machine). " +
      "With query: operations matching any word. With executor: the operations on it. " +
      "With operation: its full declaration, params and all. Being listed does not mean a task will be allowed.",
    promptSnippet: "Find operations and executors that taskd offers, and their params",
    promptGuidelines: [
      "Use taskd_discover with operation to read an operation's params before its first taskd_submit.",
      "When several executors offer an operation, choose the taskd_submit executor by which account, server or machine is meant, and ask the user if that is unclear.",
    ],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Words to search names, executors and descriptions for" })),
      executor: Type.Optional(Type.String({ description: "Only here: backend, backend/executor, peer: or peer:backend/executor" })),
      operation: Type.Optional(Type.String({ description: "Exact operation name to show in full" })),
      offset,
      limit,
    }),
    ...rendering("taskd_discover"),
    execute: async (_id, p, signal) => result(await running().discover(p, signal)),
  });

  pi.registerTool({
    name: "taskd_submit",
    label: "taskd submit",
    description:
      "Run an operation on an executor as a taskd task. Waits briefly, then returns the task: its result if it has finished, " +
      "else its id and state. A task that is running or waiting (e.g. for approval) goes on by itself, and a message comes when it ends.",
    promptSnippet: "Run an operation on an executor as a taskd task",
    promptGuidelines: [
      "Never repeat a taskd_submit because its task is waiting or running; carry on with other work or end your turn, and a message will say when it ends.",
    ],
    parameters: Type.Object({
      executor: Type.String({ description: "Full address from taskd_discover: backend/executor or peer:backend/executor" }),
      operation: Type.String(),
      params: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "The operation's params, as JSON values of the declared types" })),
      wait_seconds: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_WAIT_SECONDS, description: "How long to wait for a running task (default 10)" })),
    }),
    ...rendering("taskd_submit"),
    execute: async (_id, p, signal, onUpdate) =>
      result(await running().submit(p, signal, (text) => onUpdate?.({ content: [{ type: "text", text }], details: undefined }))),
  });

  pi.registerTool({
    name: "taskd_tasks",
    label: "taskd tasks",
    description: "With id: one task, with its state and result. Without: list tasks, newest first, optionally filtered.",
    promptSnippet: "Inspect one taskd task, or list tasks",
    parameters: Type.Object({
      id: Type.Optional(id("The task to show")),
      wait_seconds: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_WAIT_SECONDS, description: "With id: wait up to this long for it to end (default 0)" })),
      state: Type.Optional(Type.Array(StringEnum(STATES), { description: "Any of these states" })),
      executor: Type.Optional(Type.String({ description: "backend or backend/executor" })),
      operation: Type.Optional(Type.String()),
      offset,
      limit,
    }),
    ...rendering("taskd_tasks"),
    execute: async (_id, p, signal) => result(await running().tasks(p, signal)),
  });

  pi.registerTool({
    name: "taskd_output",
    label: "taskd output",
    description:
      "Read what a task printed, also while it runs, or the rest of a truncated result (source=result). " +
      "At most 16 KiB unless limit says otherwise (up to 48 KiB); the last line says where to read on.",
    promptSnippet: "Read a taskd task's output or the rest of a long result",
    parameters: Type.Object({
      id: id("The task"),
      source: Type.Optional(StringEnum(["output", "result"] as const, { description: "Default output" })),
      from: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset, as an earlier answer gave it" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: "Bytes" })),
    }),
    ...rendering("taskd_output"),
    execute: async (_id, p, signal) => result(await running().output(p, signal)),
  });

  pi.registerTool({
    name: "taskd_cancel",
    label: "taskd cancel",
    description: "Cancel a task that has not ended. This is a task itself, and is shown as one.",
    promptSnippet: "Cancel a taskd task",
    parameters: Type.Object({
      id: id("The task to cancel"),
      force: Type.Optional(Type.Boolean({ description: "Stop it at once (SIGKILL for a process) instead of asking" })),
    }),
    ...rendering("taskd_cancel"),
    execute: async (_id, p, signal) => result(await running().cancel(p, signal)),
  });

  /** Pick a waiting task from the table, decide, and back to the table until it is empty or closed. */
  const approvals = async (ctx: ExtensionContext) => {
    if (!person) {
      const why = only() ? "there is no one to ask here" : "start pi with --taskd-only, so the agent cannot get at your token";
      return ctx.ui.notify(`taskd: approving in pi is off: ${why}.`, "warning");
    }
    if (deciding) return;
    deciding = true;
    try {
      const me = person;
      let at = 0;
      for (let first = true; ; first = false) {
        const items = await Promise.all((await me.waiting()).map(async (task) => ({ task, of: await about(me, task) })));
        if (!items.length) {
          if (first) ctx.ui.notify("taskd: nothing is waiting for approval.", "info");
          return;
        }
        const id = await pick(ctx, items, at, printable);
        if (id === undefined) return;
        at = items.findIndex((i) => i.task.id === id);
        try {
          await decide(ctx, me, items[at]);
        } catch (e) {
          // E.g. decided elsewhere meanwhile: say so, and show what is left.
          ctx.ui.notify(`taskd: ${printable((e as Error).message)}`, "error");
        }
      }
    } catch (e) {
      ctx.ui.notify(`taskd: ${printable((e as Error).message)}`, "error");
    } finally {
      deciding = false;
    }
  };

  const about = async (me: Person, t: Task): Promise<Task | undefined> => {
    const of = await me.target(t);
    const params = of?.redacted && service?.submitted.get(of.id);
    return of && params ? { ...of, params, redacted: false } : of;
  };

  const decide = async (ctx: ExtensionContext, me: Person, { task: t, of }: Item) => {
    // As taskd recorded it, not as the agent put it.
    const full = (x: Task) => [
      `${x.op} on ${formatExecutor(x.executor)}`,
      ...Object.entries(x.params).map(([k, v]) => `  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`),
    ];
    const whole = [
      ...full(t),
      ...(of ? ["", `about task ${of.id}, ${of.state}:`, ...full(of), ...(of.redacted ? ["  (taskd hides its params)"] : [])] : []),
    ].join("\n");
    const lines = printable(whole).split("\n");
    const cut = lines.length > 12 || lines.some((l) => l.length > 400);
    const shown = lines.slice(0, 12).map((l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l));
    const title = [`Task ${t.id} wants approval`, "", ...shown, ...(cut ? ["", "[NOT ALL SHOWN: choose Show in full]"] : [])].join("\n");
    for (;;) {
      const choice = await ctx.ui.select(title, [
        ...(cut ? ["Show in full"] : []),
        "Approve once",
        "Reject",
        ...(grantable(t) ? ["Grant…"] : []),
      ]);
      if (choice === undefined) return;
      if (choice === "Grant…") return grant(ctx, me, t);
      if (choice !== "Show in full") return me.decide(choice === "Reject" ? "reject" : "approve", t.id);
      await ctx.ui.editor(`Task ${t.id} (changes here do nothing)`, printable(whole));
    }
  };

  const grant = async (ctx: ExtensionContext, me: Person, t: Task) => {
    const session = "This session's agent";
    const whose = await ctx.ui.select(`Always allow ${t.op} for whom?`, [session, "Every agent of this client"]);
    if (whose === undefined) return;
    let rule = await me.rule(t, whose === session ? "agent" : "client");
    for (;;) {
      const edited = await ctx.ui.editor("Policy rule to add", rule);
      if (!edited?.trim()) return;
      rule = edited;
      let could: Task[];
      try {
        checkRule(rule.trim());
        could = await me.releasable(rule);
      } catch (e) {
        ctx.ui.notify(`taskd: ${printable((e as Error).message)}`, "error");
        continue;
      }
      const mine = new Set((await me.waiting()).map((x) => x.id));
      const line = (x: Task) => `  ${printable(taskLine(x)).replace(/: waiting on approval ·/, "")}${mine.has(x.id) ? "" : `  (another session: ${printable((x.agent ?? []).join(", ") || x.user || "?")})`}`;
      const title = [
        "Add this rule? Nothing it matches will ask again.",
        "",
        ...printable(rule.trim()).split("\n").map((l) => `  ${l}`),
        "",
        ...(could.length
          ? [
              `It runs any of these it matches, at once (${could.length} waiting):`,
              ...could.slice(0, 10).map(line),
              ...(could.length > 10 ? [`  … and ${could.length - 10} more`] : []),
            ]
          : ["No waiting task can match it."]),
      ].join("\n");
      // The safe choice first: the Enter that closed the editor may come twice.
      const choice = await ctx.ui.select(title, ["Edit again", "Add the rule"]);
      if (choice === undefined) return;
      if (choice === "Edit again") continue;
      await me.grant(rule);
      // taskd checks waiting tasks again by itself; give it a moment, so the table is right.
      await new Promise((r) => setTimeout(r, 500));
      const left = new Set((await me.releasable(rule)).map((x) => x.id));
      const ran = could.filter((x) => !left.has(x.id)).map((x) => x.id);
      ctx.ui.notify(`taskd: rule added. ${ran.length ? `No longer waiting: task ${ran.join(", ")}.` : "No waiting task matched it."}`, "info");
      return;
    }
  };

  pi.registerCommand("approvals", {
    description: "Approve or reject this session's waiting taskd tasks",
    handler: async (_args, ctx) => approvals(ctx),
  });
  pi.registerShortcut(SHORTCUT, { description: "Decide on waiting taskd tasks", handler: approvals });

  pi.registerCommand("taskd", {
    description: "Show the taskd connection",
    handler: async (_args, ctx) => {
      const c = config();
      const lines = [`socket: ${c.socket}`, `token: ${c.tokenSource}`, `taskc: ${c.taskc}`, `approving here: ${person ? "on" : "off"}`, `only taskd tools: ${only() ? "yes" : "no"}`];
      try {
        lines.push((await running().discover({ limit: 100 })).text);
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (e) {
        ctx.ui.notify([...lines, (e as Error).message].join("\n"), "error");
      }
    },
  });
}

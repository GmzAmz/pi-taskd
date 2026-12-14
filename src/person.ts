// Approving, rejecting and granting, for the person at the keyboard. Kept
// apart from `Service`, which is all the agent's tools can reach.

import type { Client } from "./client.ts";
import { formatExecutor, isTerminal, type OperationDecl, type Task } from "./protocol.ts";
import { PersonTokens, quote } from "./tokens.ts";

/** Reading an operation of taskd's own, or deciding: not something a rule on it could usefully allow. */
export const grantable = (t: Task) => !(t.executor.backend === "taskd" || t.executor.backend === "approval");

/** A rule allowing just what `t` did, for the person to widen. */
export function grantRule(t: Task, decl: OperationDecl | undefined, whose: "agent" | "client"): string {
  const parts = [
    ...(t.user ? [`user(${quote(t.user)})`] : []),
    ...(t.client ?? []).map((c) => `client(${quote(c)})`),
    ...(whose === "agent" ? (t.agent ?? []).map((a) => `agent(${quote(a)})`) : []),
    // Without it a rule for shell/local would also cover B:shell/local here, and the reverse.
    ...(t.executor.peer ? [`remote(${quote(t.executor.peer)})`] : []),
    `executor(${quote(t.executor.backend)}, ${quote(t.executor.executor)})`,
    `op(${quote(t.op)})`,
  ];
  const notes: string[] = [];
  for (const [name, value] of Object.entries(t.params)) {
    const d = decl?.params.find((p) => p.name === name);
    const term = d?.secret ? undefined : datalog(d?.type === "json" ? JSON.stringify(value) : value);
    if (term === undefined) notes.push(`// Any value of ${name.replace(/[\x00-\x1f]/g, " ")} is allowed: it cannot be written here.`);
    else parts.push(`param(${quote(name)}, ${term})`);
  }
  return [...notes, `allow if ${parts.join(", ")};`].join("\n");
}

function datalog(v: unknown): string | undefined {
  if (typeof v === "string") return /[\x00-\x1f\x7f]/.test(v) ? undefined : quote(v);
  if (typeof v === "number") return Number.isSafeInteger(v) ? String(v) : undefined;
  if (Array.isArray(v)) {
    const items = v.map(datalog);
    return items.includes(undefined) ? undefined : `[${items.join(", ")}]`;
  }
  return undefined;
}

/** Throws unless `text` is one `allow if …;`, with comments if any. Its Datalog is taskd's to check. */
export function checkRule(text: string) {
  const code = text.replace(/^\s*\/\/.*$/gm, "").trim();
  if (!/^allow if\s[^;]+;$/.test(code.replace(/"(?:[^"\\]|\\.)*"/g, '""'))) throw new Error("expected one rule, `allow if …;`");
}

/**
 * Whether `rule` could allow `t`. Only taskd can say whether it does: this just
 * leaves out tasks that a name written in the rule excludes, and none at all if
 * the rule has alternatives.
 */
export function mayAllow(rule: string, t: Task): boolean {
  const string = String.raw`"(?:[^"\\]|\\.)*"`;
  const code = rule.replace(/^\s*\/\/.*$/gm, "");
  if (/\bor\b/.test(code.replace(new RegExp(string, "g"), '""'))) return true;
  const fits = (fact: string, has: string[]) =>
    [...code.matchAll(new RegExp(String.raw`(?<![\w$])${fact}\(\s*(${string}(?:\s*,\s*${string})*)\s*\)`, "g"))].every((m) =>
      has.includes([...m[1].matchAll(new RegExp(string, "g"))].join(", ")),
    );
  return (
    fits("op", [quote(t.op)]) &&
    fits("executor", [`${quote(t.executor.backend)}, ${quote(t.executor.executor)}`]) &&
    fits("user", t.user ? [quote(t.user)] : []) &&
    fits("client", (t.client ?? []).map(quote)) &&
    fits("agent", (t.agent ?? []).map(quote))
  );
}

export class Person {
  private client: Client;
  private tokens: PersonTokens;
  private agent: string;
  constructor(client: Client, tokens: PersonTokens, agent: string) {
    this.client = client;
    this.tokens = tokens;
    this.agent = agent;
  }

  /** This session's tasks that wait for approval, oldest first. */
  async waiting(): Promise<Task[]> {
    return this.list({ agent: [this.agent], state: ["waiting"], waiting_on: ["approval"] });
  }

  /** Tasks of any session that wait for approval and that `rule` could let run. */
  async releasable(rule: string): Promise<Task[]> {
    const waiting = await this.list({ state: ["waiting"], waiting_on: ["approval"] });
    return waiting.filter((t) => grantable(t) && mayAllow(rule, t));
  }

  private async list(filter: object): Promise<Task[]> {
    const r = await this.client.request({ type: "list", filter }, await this.tokens.read());
    if (r.type !== "tasks") throw new Error(`unexpected ${r.type} answer to a list`);
    return r.tasks.sort((a, b) => a.id - b.id);
  }

  /** The task another names, e.g. the one a read or cancel is about. */
  async target(t: Task): Promise<Task | undefined> {
    const id = t.params.id;
    if (grantable(t) || typeof id !== "number") return undefined;
    return (await this.list({ ids: [id] }))[0];
  }

  async decide(op: "approve" | "reject", id: number): Promise<void> {
    await this.run("approval/local", op, { id }, await this.tokens.decide(op, id, this.agent));
  }

  async rule(t: Task, whose: "agent" | "client"): Promise<string> {
    const { peer, backend, executor } = t.executor;
    const r = await this.client.request({ type: "backends", ...(peer ? { peer } : {}) }, await this.tokens.read());
    const ops = r.type === "backends" ? r.backends.find((b) => b.name === backend)?.operations : undefined;
    const decl = ops?.find((o) => o.name === t.op && (!o.executors?.length || o.executors.includes(executor)));
    // Not knowing which params are secret or json, do not guess.
    if (!decl) throw new Error(`${formatExecutor(t.executor)} does not declare ${t.op} just now`);
    return grantRule(t, decl, whose);
  }

  /**
   * Add `rule` to the end of the policy, where no earlier deny is undone.
   * taskd can only replace the whole policy, so a change made by someone else
   * between the read and the write is lost. Waiting tasks are checked again
   * under the new policy by taskd itself.
   */
  async grant(rule: string): Promise<void> {
    const text = rule.trim();
    checkRule(text);
    const policy = await this.run("taskd/local", "policy", {}, await this.tokens.policy("policy"));
    if (policy.includes(text)) return;
    await this.run(
      "taskd/local",
      "set_policy",
      { text: `${policy.trimEnd()}\n\n// Granted in pi on ${new Date().toISOString().slice(0, 10)}.\n${text}\n` },
      await this.tokens.policy("set_policy"),
      true,
    );
  }

  /** Submit, see it through, and give its result. */
  private async run(where: string, op: string, params: Record<string, unknown>, token: string, approve = false): Promise<string> {
    const [backend, executor] = where.split("/");
    let r = await this.client.submit({ type: "submit", executor: { backend, executor }, op, params }, token);
    if (r.state === "waiting" && approve) {
      await this.run("approval/local", "approve", { id: r.id }, await this.tokens.approvePolicy(r.id));
    }
    if (!isTerminal(r.state) || !r.result) {
      const done = await this.client.request({ type: "wait", id: r.id, timeout_ms: 10_000 }, await this.tokens.read());
      if (done.type !== "task") throw new Error(`${op}: task ${r.id} cannot be read`);
      r = done.task;
    }
    if (r.state === "done" && r.result?.kind === "completed") return r.result.output;
    const why = r.result?.kind === "error" ? r.result.message : r.history.at(-1)?.note;
    throw new Error(`${op}: task ${r.id} is ${r.state}${why ? `: ${why}` : ""}`);
  }
}

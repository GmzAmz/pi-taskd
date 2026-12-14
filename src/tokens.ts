// Every token this extension uses, made from the one it is given: a token for
// this client, `user(...)` and `client(...)`. None of them reaches the model.
//
//   client token          given; used only to make the others
//   ├─ agent token        agent(<session>), signed by taskd; not for approval
//   │  ├─ read token      list, get, output
//   │  └─ request token   one per submit: that operation, once
//   └─ user's tokens      one per decision or grant, made in `Person`

import { execFile } from "node:child_process";
import type { ExecutorRef } from "./protocol.ts";

/** A Datalog string. Names can come from the model, so nothing may end it early. */
export function quote(s: string): string {
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error(`control characters in ${JSON.stringify(s)}`);
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const on = (backend: string, executor: string) => `executor(${quote(backend)}, ${quote(executor)})`;

/** Offline and online token work, done by `taskc`. Tokens go by environment, never on its command line. */
export class Taskc {
  private bin: string;
  private socket: string;
  constructor(bin: string, socket: string) {
    this.bin = bin;
    this.socket = socket;
  }

  private run(token: string, args: string[], timeout: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, TASKD_TOKEN: token };
      const child = execFile(this.bin, ["--socket", this.socket, "token", ...args], { env, timeout }, (e, stdout, stderr) => {
        if (!e) return resolve(stdout.trim());
        const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
        // Not e.message: it repeats the command, and says nothing more.
        reject(new Error(missing ? `${this.bin} not found: set --taskd-taskc or TASKD_TASKC` : stderr.trim() || "taskc failed"));
      });
      // sign-agent would wait for approval for as long as it takes.
      child.stderr?.on("data", (d) => /waiting on/.test(String(d)) && child.kill());
    });
  }

  attenuate = (token: string, check: string) => this.run(token, ["attenuate", check], 5000);

  async signAgent(token: string, name: string): Promise<string> {
    try {
      return await this.run(token, ["sign-agent", name], 5000);
    } catch (e) {
      const why = (e as Error).message;
      if (!/waiting on/.test(why)) throw e;
      throw new Error(
        `taskd wants approval before it names this agent (${why.replace(/^taskc: /, "")}). Under the example policy that means the ` +
          "configured token has no client name: make one with `taskc token sign-client pi`.",
      );
    }
  }
}

/** What the agent's side may use. */
export class AgentTokens {
  readonly name: string;
  private taskc: Taskc;
  private given: () => string;
  private made?: { from: string; agent: Promise<string>; read: Promise<string> };

  constructor(taskc: Taskc, given: () => string, name: string) {
    this.taskc = taskc;
    this.given = given;
    this.name = name;
  }

  /** Made on first use, and again if the configured token changes or they fail. */
  private get() {
    const from = this.given();
    if (this.made?.from === from) return this.made;
    // The example policy keeps named agents from approving; the check holds whatever the policy.
    const agent = this.taskc
      .signAgent(from, this.name)
      .then((t) => this.taskc.attenuate(t, 'check if executor($b, $e), $b != "approval";'));
    const read = agent.then((t) => this.taskc.attenuate(t, `check if ${on("taskd", "local")}, op("read");`));
    const made = { from, agent, read };
    this.made = made;
    read.catch(() => this.made === made && (this.made = undefined));
    return made;
  }

  forget() {
    this.made = undefined;
  }

  async read(): Promise<string> {
    return this.get().read;
  }

  /** For one submit. On a linked taskd it may also be read with, which is how ours follows it there. */
  async request(executor: ExecutorRef, op: string): Promise<string> {
    const what = `${on(executor.backend, executor.executor)}, op(${quote(op)}), uses(0)`;
    return this.taskc.attenuate(await this.get().agent, `check if ${what} or op("read"), taskd($p);`);
  }
}

/** What the person at the keyboard decides with. Only the approval dialog has one; no tool does. */
export class PersonTokens {
  private taskc: Taskc;
  private given: () => string;
  constructor(taskc: Taskc, given: () => string) {
    this.taskc = taskc;
    this.given = given;
  }

  read = () => this.taskc.attenuate(this.given(), `check if ${on("taskd", "local")}, op("read");`);

  /** One decision on one task of one agent. */
  decide(op: "approve" | "reject", id: number, agent: string) {
    return this.taskc.attenuate(
      this.given(),
      `check if ${on("approval", "local")}, op(${quote(op)}), target(${id}), target_agent(${quote(agent)}), uses(0);`,
    );
  }

  /** One use of one of the operations a grant takes. */
  policy(op: "policy" | "set_policy") {
    return this.taskc.attenuate(this.given(), `check if ${on("taskd", "local")}, op(${quote(op)}), uses(0);`);
  }

  /** Approve the `set_policy` task just submitted, and nothing else. */
  approvePolicy(id: number) {
    return this.taskc.attenuate(
      this.given(),
      `check if ${on("approval", "local")}, op("approve"), target(${id}), target_op("set_policy"), uses(0);`,
    );
  }
}

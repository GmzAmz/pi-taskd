// Against a real taskd with its example policy. TASKD_BIN_DIR says where
// taskd and taskc are [default: ../taskd/target/debug], with the policy in
// ../../examples from there.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "../src/client.ts";
import { Person } from "../src/person.ts";
import type { Task } from "../src/protocol.ts";
import { Service, type Note } from "../src/service.ts";
import { AgentTokens, PersonTokens, Taskc } from "../src/tokens.ts";

const bin = process.env.TASKD_BIN_DIR ?? join(import.meta.dirname, "../../taskd/target/debug");
const repo = join(bin, "../..");
const skip = existsSync(join(bin, "taskd")) ? false : `no taskd in ${bin}`;

const dir = mkdtempSync(join(tmpdir(), "pi-taskd-"));
const socket = join(dir, "s");
let daemon: ChildProcess;
let client = "";
let sessions = 0;
const services: Service[] = [];

const taskc = (...args: string[]) =>
  execFileSync(join(bin, "taskc"), ["--socket", socket, "--token-file", join(dir, "root.token"), ...args], { encoding: "utf8" });

async function until(what: string, ok: () => unknown) {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await sleep(25);
  }
  assert.fail(`never: ${what}`);
}

async function start() {
  daemon = spawn(join(bin, "taskd"), ["--socket", socket, "--state-dir", dir, "--policy", join(dir, "policy.dl")], { stdio: "ignore" });
  await until("taskd is up", () => {
    try {
      return taskc("list") !== undefined;
    } catch {
      return false;
    }
  });
}

const minter = new Taskc(join(bin, "taskc"), socket);

function make(name = `pi-${++sessions}`) {
  const ended: { text: string; note: Note }[] = [];
  const c = new Client(socket);
  const tokens = new AgentTokens(minter, () => client, name);
  const s = new Service(c, tokens, [], { ended: (text, note) => ended.push({ text, note }) });
  services.push(s);
  return { s, ended, tokens, c, me: new Person(c, new PersonTokens(minter, () => client), name) };
}

const idOf = (text: string) => Number(/task (\d+):/.exec(text)![1]);

before(async () => {
  if (skip) return;
  copyFileSync(join(repo, "examples/policy.dl"), join(dir, "policy.dl"));
  await start();
  const env = { ...process.env, TASKD_STATE_DIR: dir };
  const user = execFileSync(join(bin, "taskc"), ["token", "mint-user", "gabe"], { encoding: "utf8", env }).trim();
  // As in the README: naming the client waits for approval.
  const signing = promisify(execFile)(join(bin, "taskc"), ["--socket", socket, "token", "sign-client", "pi"], { env: { ...env, TASKD_TOKEN: user } });
  await until("sign_client waits", () => taskc("approvals").includes("sign_client"));
  taskc("approve", "1");
  client = (await signing).stdout.trim();
});
after(() => {
  for (const s of services) s.close();
  daemon?.kill();
  rmSync(dir, { recursive: true, force: true });
});

test("discover, describe, submit", { skip }, async () => {
  const { s, ended } = make();
  assert.match((await s.discover({})).text, /shell\/local: \d+ operations/);
  assert.match((await s.discover({ query: "echo" })).text, /echo\(text\) on shell\/local/);
  assert.match((await s.discover({ operation: "echo" })).text, /text: string, required/);
  const r = await s.submit({ executor: "shell/local", operation: "echo", params: { text: "hé" } });
  assert.match(r.text, /done[\s\S]*exit code: 0[\s\S]*hé/);
  assert.match((await s.output({ id: idOf(r.text) })).text, /hé\n\n?\[bytes 0-4; end of the output\]/);
  const bad = await s.submit({ executor: "shell/local", operation: "echo", params: { text: 1 } });
  assert.ok(bad.isError);
  assert.match(bad.text, /invalid[\s\S]*must be a string/);
  await sleep(100);
  assert.equal(ended.length, 0);
});

test("approval: returns at once, then tells", { skip }, async () => {
  const { s, ended } = make();
  const t0 = Date.now();
  const r = await s.submit({ executor: "shell/local", operation: "touch", params: { path: join(dir, "x") }, wait_seconds: 30 });
  assert.ok(Date.now() - t0 < 5000);
  assert.match(r.text, /waiting on approval[\s\S]*Do not submit it again/);
  const id = idOf(r.text);
  // The agent cannot approve.
  assert.match((await s.submit({ executor: "approval/local", operation: "approve", params: { id } })).text, /denied/);
  taskc("approve", String(id));
  await until("told", () => ended.length);
  assert.match(ended[0].text, new RegExp(`task ${id}: done`));
  await sleep(100);
  assert.equal(ended.length, 1);
});

test("a sensitive result: one read task, read once approved", { skip }, async () => {
  const { s, ended } = make();
  const file = join(dir, "secret");
  writeFileSync(file, "hush\n".repeat(10));
  const r = await s.submit({ executor: "shell/local", operation: "cat", params: { path: file } });
  assert.match(r.text, /needs approval/);
  assert.doesNotMatch(r.text, /hush/);
  const read = idOf(r.text);
  const id = Number(/Reading task (\d+)/.exec(r.text)![1]);
  assert.equal(idOf((await s.tasks({ id })).text), read); // not recorded again
  taskc("approve", String(read));
  await until("told", () => ended.length);
  assert.match(ended[0].text, new RegExp(`call taskd_tasks id=${id}`));
  assert.match((await s.tasks({ id })).text, /hush/);

  const o = await s.output({ id, limit: 7 });
  taskc("approve", String(idOf(o.text)));
  await until("told again", () => ended.length === 2);
  assert.match((await s.output({ id, limit: 7 })).text, /^hush\nhu\n\[bytes 0-7; read on with from=7\]$/);
  assert.match((await s.output({ id, from: 7 })).text, /bytes 7-50; end of the output/);
});

test("cancel, and a wait that runs out still tells", { skip }, async () => {
  const { s, ended } = make();
  const r = await s.submit({ executor: "shell/local", operation: "sleep", params: { seconds: 30 }, wait_seconds: 0 });
  const id = idOf(r.text);
  assert.match(r.text, /running/);
  assert.match((await s.cancel({ id })).text, /cancel[\s\S]*/);
  await until("told", () => ended.length);
  assert.match(ended[0].text, /cancelled/);

  const q = await s.submit({ executor: "shell/local", operation: "sleep", params: { seconds: 1 }, wait_seconds: 0.2 });
  assert.match(q.text, /running/);
  await until("told", () => ended.length === 2);

  const ac = new AbortController();
  const p = s.submit({ executor: "shell/local", operation: "sleep", params: { seconds: 1 }, wait_seconds: 30 }, ac.signal);
  setTimeout(() => ac.abort(), 200);
  assert.match((await p).text, /task \d+: running/); // the id survives an abort
  await until("told", () => ended.length === 3);
});

test("watches survive a reload and a taskd restart", { skip }, async () => {
  const a = make();
  const r = await a.s.submit({ executor: "shell/local", operation: "touch", params: { path: join(dir, "y") } });
  a.s.close();
  const b = make();
  b.s.restore([r.note!]);
  const gone = new Promise((done) => daemon.once("exit", done));
  daemon.kill();
  await gone;
  await start();
  taskc("approve", String(idOf(r.text)));
  await until("told", () => b.ended.length);
  assert.equal(a.ended.length, 0);

  // An id that now names a different task is not reported.
  const c = make();
  c.s.restore([{ ...r.note!, tasks: [{ ...r.note!.tasks[0], created: 1 }] }]);
  await sleep(300);
  assert.equal(c.ended.length, 0);
});

const submit = (c: Client, token: string, op: string, params: Record<string, unknown>, where = "shell/local") => {
  const [backend, executor] = where.split("/");
  return c.request({ type: "submit", executor: { backend, executor }, op, params }, token).then((r) => (r as { task: Task }).task);
};
const shell = { backend: "shell", executor: "local" };

test("a request token does its one request, once", { skip }, async () => {
  const { c, tokens } = make();
  const token = await tokens.request(shell, "echo");
  assert.equal((await submit(c, token, "sleep", { seconds: 0 })).state, "denied");
  // That counted as its use.
  assert.equal((await submit(c, token, "echo", { text: "a" })).state, "denied");
  const other = await tokens.request(shell, "echo");
  const first = await c.submit({ type: "submit", executor: shell, op: "echo", params: { text: "a" } }, other);
  // Asked again after a lost answer, taskd gives the same task.
  assert.equal((await c.submit({ type: "submit", executor: shell, op: "echo", params: { text: "a" } }, other)).id, first.id);
  assert.equal((await submit(c, other, "echo", { text: "a" })).state, "denied");
  assert.deepEqual([first.user, first.client, first.agent], ["gabe", ["pi"], [tokens.name]]);
  // The read token reads only, and names from the model stay inside their quotes.
  assert.equal((await submit(c, await tokens.read(), "echo", { text: "a" })).state, "denied");
  const odd = await tokens.request(shell, 'x") or op("echo');
  assert.equal((await submit(c, odd, "echo", { text: "a" })).state, "denied");
  await assert.rejects(tokens.request(shell, "a\nb"), /control/);
});

test("approve and reject from here, for this session only", { skip }, async () => {
  const a = make();
  const b = make();
  const ids = [];
  for (const [x, f] of [[a, "p"], [a, "q"], [b, "r"]] as const) {
    ids.push(idOf((await x.s.submit({ executor: "shell/local", operation: "touch", params: { path: join(dir, f) } })).text));
  }
  assert.deepEqual((await a.me.waiting()).map((t) => t.id), ids.slice(0, 2));
  await assert.rejects(a.me.decide("approve", ids[2]), /denied/);
  await a.me.decide("approve", ids[0]);
  await a.me.decide("reject", ids[1]);
  await until("both told", () => a.ended.length === 2);
  assert.ok(existsSync(join(dir, "p")) && !existsSync(join(dir, "q")));
  assert.equal((await b.me.waiting()).length, 1);

  // A decision token is good for its task and its decision.
  const p = new PersonTokens(minter, () => client);
  const token = await p.decide("reject", ids[2], b.me["agent"]);
  assert.equal((await submit(b.c, token, "approve", { id: ids[2] }, "approval/local")).state, "denied");
  assert.equal((await submit(b.c, await p.decide("approve", ids[2], "pi-other"), "approve", { id: ids[2] }, "approval/local")).state, "denied");

  const file = join(dir, "secret2");
  writeFileSync(file, "hush");
  await a.s.submit({ executor: "shell/local", operation: "cat", params: { path: file } });
  const [read] = await a.me.waiting();
  const cat = (await a.me.target(read))!;
  assert.ok(cat.op === "cat" && cat.redacted);
  assert.deepEqual(a.s.submitted.get(cat.id), { path: file });
});

test("a grant covers later request tokens, for whom it says, and no more", { skip }, async () => {
  const a = make();
  const b = make();
  const touch = (x: typeof a, path: string) => x.s.submit({ executor: "shell/local", operation: "touch", params: { path } });
  await touch(a, join(dir, "g/../g1"));
  const [t] = await a.me.waiting();
  const rule = await a.me.rule(t, "agent");
  assert.match(rule, /^allow if user\("gabe"\), client\("pi"\), agent\("pi-\d+"\), executor\("shell", "local"\), op\("touch"\), param\("path", ".*g1"\);$/);
  assert.doesNotMatch(await a.me.rule(t, "client"), /agent\(/);
  await assert.rejects(a.me.grant(`${rule} allow if true;`), /one rule/);
  await assert.rejects(a.me.grant("allow if nonsense("), /one rule/);
  await a.me.decide("reject", t.id);

  await touch(a, join(dir, "g2"));
  await touch(b, join(dir, "g5"));
  const [mine, theirs] = [(await a.me.waiting())[0].id, (await b.me.waiting())[0].id];
  const ids = async (r: string) => (await a.me.releasable(r)).map((t) => t.id);
  assert.deepEqual(await ids(await a.me.rule((await a.me.waiting())[0], "agent")), [mine]);
  const wide = await ids(await a.me.rule((await a.me.waiting())[0], "client"));
  assert.ok(wide.includes(mine) && wide.includes(theirs));
  await a.me.grant((await a.me.rule((await a.me.waiting())[0], "agent")).replace(/param.*/, `param("path", $p), $p.starts_with("${dir}/"), !$p.contains("..");`));
  await until("the waiting one ran under the grant", () => existsSync(join(dir, "g2")));
  assert.match((await touch(a, join(dir, "g3"))).text, /done/);
  assert.match((await touch(a, `${dir}/../x`)).text, /waiting/);
  assert.match((await touch(b, join(dir, "g4"))).text, /waiting/);
  assert.match(readFileSync(join(dir, "policy.dl"), "utf8"), /Granted in pi/);
});

test("setup mistakes say what to do", { skip }, async () => {
  const off = new Service(new Client(join(dir, "none")), make().tokens);
  await assert.rejects(off.discover({}), /ENOENT/);
  const none = new AgentTokens(new Taskc("no-such-taskc", socket), () => client, "x");
  await assert.rejects(none.read(), /no-such-taskc not found/);
  const unnamed = new AgentTokens(minter, () => readFileSync(join(dir, "root.token"), "utf8"), "x");
  await assert.rejects(unnamed.read(), /sign-client pi/);
});

test("what an agent sees is up to the policy", { skip }, async () => {
  const a = make();
  const b = make();
  const id = idOf((await a.s.submit({ executor: "shell/local", operation: "echo", params: { text: "mine" } })).text);
  assert.match((await b.s.tasks({ id })).text, /mine/);

  // The README's rule, above the others.
  const rule = /^deny if agent.*target_agent.*;$/m.exec(readFileSync(join(import.meta.dirname, "../README.md"), "utf8"))![0];
  const policy = join(dir, "scoped.dl");
  writeFileSync(policy, `${rule}\n${readFileSync(join(dir, "policy.dl"), "utf8")}`);
  const setting = promisify(execFile)(join(bin, "taskc"), ["--socket", socket, "--token-file", join(dir, "root.token"), "policy", "--set", policy]);
  await until("set_policy waits", () => taskc("approvals").includes("set_policy"));
  const wait = JSON.parse(taskc("--json", "list", "--state", "waiting", "--op", "set_policy")).tasks[0].id;
  taskc("approve", String(wait));
  await setting;

  await assert.rejects(b.s.tasks({ id }), /denied/);
  await assert.rejects(b.s.output({ id }), /denied/);
  assert.doesNotMatch((await b.s.tasks({ limit: 100 })).text, new RegExp(`task ${id}:`));
  assert.match((await a.s.tasks({ id })).text, /mine/);
  assert.match((await b.s.submit({ executor: "shell/local", operation: "echo", params: { text: "own" } })).text, /own/);
  assert.match(taskc("list"), /mine/); // a person still sees everything
});

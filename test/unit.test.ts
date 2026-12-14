import assert from "node:assert/strict";
import { test } from "node:test";
import { describe, entries, parseScope, search, type Source } from "../src/catalogue.ts";
import { loadConfig } from "../src/client.ts";
import { chunksText, pageChunks, slice, taskText } from "../src/format.ts";
import { grantRule, mayAllow } from "../src/person.ts";
import { parseExecutor, type Task } from "../src/protocol.ts";

const op = (name: string, executors: string[] = [], params: any[] = []) => ({ name, executors, params });
const sources: Source[] = [
  { backends: [{ name: "mcp", executors: ["work", "home"], operations: [op("get_issue"), op("search", ["work"], [{ name: "q", type: "string" }]), op("search", ["home"], [{ name: "query", type: "json", secret: true }])] }] },
  { peer: "B", backends: [{ name: "mcp", executors: ["work"], operations: [op("get_issue")] }] },
];

test("executor addresses are never guessed", () => {
  assert.deepEqual(parseExecutor("B:mcp/work"), { peer: "B", backend: "mcp", executor: "work" });
  assert.deepEqual(parseExecutor("mcp/work"), { backend: "mcp", executor: "work" });
  for (const s of ["mcp", "mcp/", "/x", "a/b/c", ":a/b", ""]) assert.throws(() => parseExecutor(s), s);
});

test("same-named operations stay apart, and executors narrow", () => {
  assert.equal(entries(sources).filter((e) => e.op.name === "search").length, 2);
  assert.deepEqual(entries(sources, parseScope("mcp/home")).map((e) => [e.op.name, e.executors]), [["get_issue", ["home"]], ["search", ["home"]]]);
  assert.deepEqual(entries(sources, parseScope("B:")).map((e) => e.peer), ["B"]);
  assert.equal(search(entries(sources), "issue").length, 2);
  assert.match(describe(entries(sources, parseScope("mcp/home"))[1]), /secret/);
});

test("slices and pages cut between characters and cover everything", () => {
  const text = "aé😀b\n".repeat(50);
  for (const limit of [1, 3, 7]) {
    let at = 0, out = "";
    while (at < Buffer.byteLength(text)) {
      const s = slice(text, at, limit);
      out += s.text;
      at = s.next;
    }
    assert.equal(out, text);
    const chunks = [{ offset: 0, stream: "stdout", data: text }, { offset: Buffer.byteLength(text), stream: "stderr", data: "é!" }];
    let from = 0, seen = "";
    for (;;) {
      const p = pageChunks(chunks, from, limit);
      seen += p.chunks.map((c) => c.data).join("");
      from = p.next;
      if (p.atEnd) break;
    }
    assert.equal(seen, `${text}é!`);
  }
  assert.throws(() => slice("é", 1, 1));
  assert.equal(chunksText([{ offset: 0, stream: "stdout", data: "a" }, { offset: 1, stream: "stderr", data: "b" }]), "a\n[stderr]\nb");
});

test("a long result says how to read on", () => {
  const t = { id: 3, executor: { backend: "b", executor: "e" }, op: "o", params: {}, submitter: [], state: "done", history: [], seq: 1, result: { kind: "completed", output: "x".repeat(100) } } as Task;
  assert.match(taskText(t, 10), /bytes 0-10 of 100; read on with taskd_output id=3 source=result from=10/);
});

test("no token means no token, not the root token", () => {
  assert.throws(() => loadConfig({}, { USER: "u" }).token(), /no taskd token/);
  assert.equal(loadConfig({}, { TASKD_TOKEN: " t\n" }).token(), "t");
});

test("a grant says which params it could not pin", () => {
  const t = { executor: { peer: "B", backend: "b", executor: "e" }, op: 'o"', user: "g", client: ["pi"], agent: ["a"], params: { s: 'x"\\', n: 3, l: ["a", 1], j: { k: 1 }, f: 1.5, p: "<secret>" } } as unknown as Task;
  const decl = { name: "o", params: [{ name: "j", type: "json" }, { name: "p", type: "string", secret: true }] };
  const rule = grantRule(t, decl, "client");
  assert.match(rule, /remote\("B"\), executor\("b", "e"\), op\("o\\""\), param\("s", "x\\"\\\\"\), param\("n", 3\), param\("l", \["a", 1\]\), param\("j", "\{\\"k\\":1\}"\);$/);
  assert.match(rule, /Any value of f /);
  assert.match(rule, /Any value of p /);
});

test("what a rule might release errs on the side of showing it", () => {
  const t = { executor: { backend: "shell", executor: "local" }, op: "touch", user: "g", client: ["pi"], agent: ["a"], params: { path: "/x" } } as unknown as Task;
  const yes = ['op("touch")', 'executor("shell",  "local")', 'executor("shell", $e)', "op($o)", 'op("cat") or op("touch")', 'param("path", "/elsewhere")', 'param("x", "op(\\"cat\\")")', 'target_op("cat")'];
  const no = ['op("cat")', 'executor("shell", "other")', 'agent("b")', 'client("tui"), op("touch")', 'user("h")', 'op( "cat" ), param("x", " or ")'];
  for (const r of yes) assert.ok(mayAllow(`allow if ${r};`, t), r);
  for (const r of no) assert.ok(!mayAllow(`allow if ${r};`, t), r);
});

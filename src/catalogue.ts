// Searching and browsing what taskd's backends declare.

import type { BackendInfo, OperationDecl, ParamDecl } from "./protocol.ts";

/** One declaration as one backend makes it. Equal names elsewhere are not merged: their contracts may differ. */
export interface Entry {
  peer?: string;
  backend: string;
  executors: string[];
  op: OperationDecl;
}

export interface Source { peer?: string; backends: BackendInfo[] }

export interface Scope { peer?: string; backend?: string; executor?: string }

/** `backend`, `backend/executor`, `peer:`, `peer:backend` or `peer:backend/executor`. */
export function parseScope(s: string): Scope {
  const m = /^(?:([^\s:/]+):)?(?:([^:/]+)(?:\/([^/]+))?)?$/.exec(s);
  if (!m || !s) throw new Error(`expected [peer:]backend[/executor] or peer:, got ${JSON.stringify(s)}`);
  return { peer: m[1], backend: m[2], executor: m[3] };
}

const backendsIn = (sources: Source[], scope: Scope) =>
  sources
    .filter((s) => !scope.peer || s.peer === scope.peer)
    // A name without a peer means this taskd's own.
    .filter((s) => !scope.backend || s.peer === scope.peer)
    .flatMap((s) =>
      s.backends
        .filter((b) => !scope.backend || b.name === scope.backend)
        .map((b) => ({
          peer: s.peer,
          backend: b,
          executors: b.executors.filter((e) => !scope.executor || e === scope.executor),
        })),
    )
    .filter((b) => b.executors.length > 0);

export function entries(sources: Source[], scope: Scope = {}): Entry[] {
  return backendsIn(sources, scope).flatMap(({ peer, backend, executors }) =>
    backend.operations
      .map((op) => ({
        peer,
        backend: backend.name,
        op,
        executors: executors.filter((e) => !op.executors?.length || op.executors.includes(e)),
      }))
      .filter((e) => e.executors.length > 0),
  );
}

/** Entries matching any word of `query`, best first. */
export function search(all: Entry[], query: string): Entry[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const score = (e: Entry) => {
    const name = e.op.name.toLowerCase();
    const where = [e.peer ?? "", e.backend, ...e.executors].join(" ").toLowerCase();
    const about = [e.op.description ?? "", ...e.op.params.map((p) => `${p.name} ${p.description ?? ""}`)]
      .join(" ")
      .toLowerCase();
    let total = name === query.trim().toLowerCase() ? 10 : 0;
    for (const w of words) {
      total += (name.includes(w) ? 4 : 0) + (where.includes(w) ? 3 : 0) + (about.includes(w) ? 1 : 0);
    }
    return total;
  };
  return all
    .map((e) => ({ e, s: score(e) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.e);
}

const addresses = (e: Entry) =>
  e.executors.map((x) => `${e.peer ? `${e.peer}:` : ""}${e.backend}/${x}`);

const annotations = (op: OperationDecl) =>
  Object.entries(op.annotations ?? {}).map(([k, v]) => `${k}=${v}`).join(", ");

const oneLine = (s: string, max: number) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export function executorLines(sources: Source[], scope: Scope = {}): string[] {
  return backendsIn(sources, scope).flatMap(({ peer, backend, executors }) =>
    executors.map((e) => {
      const n = entries([{ peer, backends: [backend] }], { peer, backend: backend.name, executor: e }).length;
      return `${peer ? `${peer}:` : ""}${backend.name}/${e}: ${n} operation${n === 1 ? "" : "s"}`;
    }),
  );
}

export function summaryLine(e: Entry): string {
  const at = addresses(e);
  const on = at.length > 4 ? `${at.slice(0, 4).join(", ")} and ${at.length - 4} more` : at.join(", ");
  const params = e.op.params.map((p) => (p.optional || p.default !== undefined ? `${p.name}?` : p.name));
  const ann = annotations(e.op);
  const about = e.op.description ? `: ${oneLine(e.op.description, 160)}` : "";
  return `${e.op.name}(${params.join(", ")}) on ${on}${ann ? ` [${ann}]` : ""}${about}`;
}

const typeName = (t: ParamDecl["type"]) =>
  typeof t === "string" ? (t === "task" ? "task id (int)" : t) : `list of ${t.list}`;

export function describe(e: Entry): string {
  const lines = [`operation: ${e.op.name}`, `executors: ${addresses(e).join(", ")}`];
  if (e.op.description) lines.push(`description: ${e.op.description}`);
  const ann = annotations(e.op);
  if (ann) lines.push(`annotations: ${ann}`);
  lines.push(e.op.params.length ? "params:" : "params: none");
  for (const p of e.op.params) {
    const need =
      p.default !== undefined ? `default ${JSON.stringify(p.default)}` : p.optional ? "optional" : "required";
    lines.push(`  ${p.name}: ${typeName(p.type)}, ${need}${p.description ? `. ${p.description}` : ""}`);
    if (p.choices?.length) lines.push(`    one of: ${p.choices.join(", ")}`);
    if (p.secret) {
      lines.push("    secret: a value given here would stay in this conversation; ask the user to submit it with taskc instead");
    }
  }
  return lines.join("\n");
}

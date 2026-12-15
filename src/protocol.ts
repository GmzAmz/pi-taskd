// The parts of taskd's wire protocol (taskd: src/proto.rs) this client uses.

export type State =
  | "submitted" | "waiting" | "running" | "closing"
  | "done" | "failed" | "cancelled" | "denied" | "invalid";

export const STATES: State[] = [
  "submitted", "waiting", "running", "closing", "done", "failed", "cancelled", "denied", "invalid",
];

export const isTerminal = (s: State) => !["submitted", "waiting", "running", "closing"].includes(s);

export interface ExecutorRef { peer?: string; backend: string; executor: string }

export type ParamType = string | { list: string };

export interface ParamDecl {
  name: string;
  type: ParamType;
  description?: string;
  default?: unknown;
  optional?: boolean;
  secret?: boolean;
  choices?: string[];
}

export interface OperationDecl {
  name: string;
  description?: string;
  /** Only these executors have it; empty or absent: all of the backend's. */
  executors?: string[];
  params: ParamDecl[];
  annotations?: Record<string, string>;
}

export interface BackendInfo { name: string; executors: string[]; operations: OperationDecl[] }

export type TaskResult =
  | { kind: "exited"; code: number | null; stdout: string; stderr: string }
  | { kind: "completed"; output: string }
  | { kind: "error"; message: string }
  | { kind: "cancelled"; stdout: string; stderr: string };

export interface Task {
  id: number;
  parent?: number;
  stop_requested?: "graceful" | "force";
  executor: ExecutorRef;
  op: string;
  params: Record<string, unknown>;
  submitter: string[];
  user?: string;
  /** Names taskd signed onto the submitting token. */
  client?: string[];
  agent?: string[];
  state: State;
  waiting_on?: string[];
  history: { to: State; at_ms: number; note?: string }[];
  result?: TaskResult | null;
  redacted?: boolean;
  seq: number;
  remote?: { peer: string; id?: number };
}

export interface Chunk { offset: number; stream: string; data: string }

export interface Filter {
  ids?: number[];
  parent?: number[];
  state?: State[];
  executor?: string[];
  op?: string[];
  waiting_on?: string[];
  agent?: string[];
}

export type Request =
  | { type: "backends"; peer?: string }
  | { type: "submit"; executor: ExecutorRef; op: string; params: Record<string, unknown>; once?: boolean }
  | { type: "list"; filter?: Filter; results?: boolean; since?: number; stream?: boolean }
  | { type: "get"; id: number }
  | { type: "wait"; id: number; timeout_ms?: number }
  | { type: "output"; id: number; from?: number; limit?: number };

export type Response =
  | { type: "backends"; backends: BackendInfo[] }
  | { type: "task"; task: Task }
  | { type: "tasks"; tasks: Task[]; gone?: number[]; seq: number }
  | { type: "output"; id: number; chunks: Chunk[]; next: number; end: boolean }
  | { type: "read_task"; task: Task }
  | { type: "error"; message: string };

export const formatExecutor = (e: ExecutorRef) =>
  `${e.peer ? `${e.peer}:` : ""}${e.backend}/${e.executor}`;

/** A full `[peer:]backend/executor`. Never guesses a missing part. */
export function parseExecutor(s: string): ExecutorRef {
  const m = /^(?:([^\s:/]+):)?([^:/]+)\/([^/]+)$/.exec(s);
  if (!m) throw new Error(`expected [peer:]backend/executor, got ${JSON.stringify(s)}`);
  return { ...(m[1] ? { peer: m[1] } : {}), backend: m[2], executor: m[3] };
}

/** A duration, roughly. */
export function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

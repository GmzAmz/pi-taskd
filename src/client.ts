// taskd over its Unix socket: one JSON request line per connection. Holds no
// token of its own, and knows nothing about pi.

import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { userInfo } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import type { Request, Response, Task } from "./protocol.ts";

/** `sent`: the request may have reached taskd, so a submit may have been taken. */
export class ConnectionError extends Error {
  sent: boolean;
  constructor(message: string, sent: boolean) {
    super(message);
    this.sent = sent;
  }
}

export interface Config {
  socket: string;
  /** The client token. Read anew each time, so a replaced file takes effect. */
  token: () => string;
  tokenSource: string;
  taskc: string;
  peers: string[];
}

/** As taskd's own `default_socket`. */
export function defaultSocket(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TASKD_SOCKET) return env.TASKD_SOCKET;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "taskd.sock");
  return `/tmp/taskd-${env.USER ?? userInfo().username}.sock`;
}

/**
 * Unlike taskc, never falls back to the state dir's root.token: using that has
 * to be somebody's explicit choice.
 */
export function loadConfig(
  flags: { socket?: string; tokenFile?: string; taskc?: string; peers?: string },
  env: NodeJS.ProcessEnv = process.env,
): Config {
  const file = flags.tokenFile || (env.TASKD_TOKEN ? undefined : env.TASKD_TOKEN_FILE);
  return {
    socket: flags.socket || defaultSocket(env),
    taskc: flags.taskc || env.TASKD_TASKC || "taskc",
    tokenSource: file ?? (env.TASKD_TOKEN ? "$TASKD_TOKEN" : "none"),
    token: () => {
      const token = (file ? readFileSync(file, "utf8") : (env.TASKD_TOKEN ?? "")).trim();
      if (!token) {
        throw new Error(
          "no taskd token: set --taskd-token-file, TASKD_TOKEN_FILE or TASKD_TOKEN to a client token " +
            "(make one with `taskc token sign-client pi`)",
        );
      }
      return token;
    },
    peers: (flags.peers || env.TASKD_PEERS || "").split(",").map((p) => p.trim()).filter(Boolean),
  };
}

export class Client {
  socket: string;
  constructor(socket: string) {
    this.socket = socket;
  }

  private open(
    req: Request,
    token: string,
    on: { line: (r: Response) => void; close: (e: ConnectionError) => void },
  ): Socket {
    const line = `${JSON.stringify({ token, request: req })}\n`;
    const socket = connect(this.socket);
    const decoder = new StringDecoder("utf8");
    let sent = false;
    let buffered: string[] = [];
    let error: Error | undefined;
    socket.on("connect", () => {
      sent = true;
      socket.write(line);
    });
    socket.on("data", (data) => {
      const parts = decoder.write(data as Buffer).split("\n");
      for (let i = 0; i < parts.length; i++) {
        buffered.push(parts[i]);
        if (i === parts.length - 1) break;
        const text = buffered.join("");
        buffered = [];
        if (!text.trim()) continue; // a heartbeat
        try {
          on.line(JSON.parse(text) as Response);
        } catch (e) {
          socket.destroy(e as Error);
          return;
        }
      }
    });
    socket.on("error", (e) => (error = e));
    socket.on("close", () => {
      const why = error?.message ?? "connection closed";
      on.close(new ConnectionError(`taskd at ${this.socket}: ${why}`, sent));
    });
    return socket;
  }

  /** One request, one answer. Throws on an `error` answer. */
  request(req: Request, token: string, signal?: AbortSignal): Promise<Exclude<Response, { type: "error" }>> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const abort = () => {
        reject(signal!.reason);
        socket.destroy();
      };
      const socket = this.open(req, token, {
        line: (r) => {
          if (r.type === "error") reject(new Error(`taskd: ${r.message}`));
          else resolve(r);
          socket.destroy();
        },
        close: (e) => {
          signal?.removeEventListener("abort", abort);
          reject(e); // no effect once answered
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /**
   * Submit with a token made for this one request. taskd answers a repeat with
   * the task it already has (`once`), so a lost answer is safe to ask for again.
   */
  async submit(req: Extract<Request, { type: "submit" }>, token: string): Promise<Task> {
    for (let wait = 250; ; wait *= 3) {
      try {
        const r = await this.request({ ...req, once: true }, token);
        if (r.type !== "task") throw new Error(`unexpected ${r.type} answer to a submit`);
        return r.task;
      } catch (e) {
        if (!(e instanceof ConnectionError) || !e.sent || wait > 3000) throw e;
        await sleep(wait);
      }
    }
  }

  /** A request with many answers. Does not keep the process alive. */
  stream(req: Request, token: string, line: (r: Response) => void, close: () => void): () => void {
    let stopped = false;
    const socket = this.open(req, token, {
      line: (r) => void (stopped || line(r)),
      close: () => void (stopped || close()),
    });
    socket.unref();
    return () => {
      stopped = true;
      socket.destroy();
    };
  }
}

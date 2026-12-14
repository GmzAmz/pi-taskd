# pi-taskd

Native [taskd](https://fortunate-mantis.pikapod.net/terminal/taskd) tools for pi. Everything an agent runs through them is a taskd task, under taskd's policy, approvals and history. The extension holds a token and presents results; it decides nothing about what is allowed.

| Tool | |
|---|---|
| `taskd_discover` | list executors, search or browse operations, show one operation's params |
| `taskd_submit` | run an operation on an explicit `[peer:]backend/executor` |
| `taskd_tasks` | list tasks, or show one, with an optional bounded wait |
| `taskd_output` | read output, or a long result, by byte range |
| `taskd_cancel` | submit `taskd/local cancel` |

`/taskd` shows the connection. The footer counts this session's unfinished tasks. `/approvals` or `alt+a` decides on the ones waiting for approval.

## Use

Needs a taskd with signed names (its `real-biscuit-auth` branch) and the `taskc` that goes with it.

**Once:** make a user token, then a client token from it. Under the example policy, naming a client waits for approval, so approve it from another shell.

```sh
umask 077
taskc token mint-user gabe > user.token
taskc --token-file user.token token sign-client pi > pi.token
```

**Then:**

```sh
pi --no-mcp --taskd-only --taskd-token-file pi.token -e /path/to/pi-taskd
```

| Flag | Environment | |
|---|---|---|
| `--taskd-socket` | `TASKD_SOCKET` | default: taskd's own default socket |
| `--taskd-token-file` | `TASKD_TOKEN`, `TASKD_TOKEN_FILE` | the client token; required, never falls back to `root.token` |
| `--taskd-taskc` | `TASKD_TASKC` | the `taskc` that makes the other tokens; default: `taskc` |
| `--taskd-peers` | `TASKD_PEERS` | linked taskds to include in discovery, comma separated |
| `--taskd-only` | | declare only these tools, refuse calls to any other (from codemode too), and turn on approving in pi |

`--taskd-only` restricts the model's tools. It is not a sandbox: other extensions' own code and your `!` commands still run as you, and can read the token file.

## Tokens

The client token is only used to make others. None of them reaches the model.

| Token | Made | Good for |
|---|---|---|
| agent | once per session, `agent("pi-<session>")` signed by taskd | making the next two; never the approval backend |
| read | with it | `taskd/local` `read` |
| request | for every submit | that executor and operation, once |
| decision | for every choice in the approval dialog | approving or rejecting that task, once, if it is this session's |

A request token doesn't pin the params.

## Approving

Waiting tasks show above the editor. `alt+a` opens them as a table: up and down to select a task, enter to decide on it, then up and down to select the decision. Escape goes back. Tasks are shown as taskd recorded them, and the decision shows every param in full.

- **Approve once** or **Reject**.
- **Grant…** opens a policy rule that allows just what the task did, for this session's agent or for every agent of this client. Edit it to widen it, e.g. `param("path", $p), $p.starts_with("/home/"), !$p.contains("..")`. Before adding it, pi asks again and lists the waiting tasks the rule could let run, other sessions' included: taskd checks every waiting task again under a new policy, so those it matches run at once. The list is what the names in the rule don't rule out, so it can hold tasks that won't match. The rule goes at the end of the policy, so it can't override a `deny`. Not offered for reads of sensitive output: the example policy denies those before it would get to the rule.

Anything that can type into pi can approve.

## What agents see

Whatever the policy lets them read. Under the example policy that is every task, other sessions' and your own included, so an agent can watch them all. To keep each agent from reading other agents' tasks, put this at the top of the policy:

```
deny if agent($a), executor("taskd", "local"), op("read"), target_agent($t), $t != $a;
```

Tasks submitted without an agent name, such as yours from `taskc`, stay visible. `target_client`, `target_user`, `target_executor` and `target_op` scope it in other ways. You still see everything, e.g. with `taskc list --stream`.

## Behaviour

- **Waiting on a provider returns at once** with the task id. A running task is waited for up to `wait_seconds` (default 10, at most 60). Aborting the wait does not cancel the task.
- **When an unfinished task ends**, a message is added to the session and starts a turn. One `list` stream watches them all. The watches are rebuilt from the session after a reload or resume.
- **If taskd's answer to a submit is lost**, the same request is sent again with the same token, and taskd answers with the task it already has.
- **A read that needs approval** becomes one `taskd/local read` task. Asking again uses that task rather than recording another.
- **Output shown to the model is capped** (16 KiB by default, 48 KiB at most), and says where to read on.

## Limits

- Unix sockets only, not QUIC.
- Peers have to be named; taskd has no request that lists them. Tasks that wait for approval on a peer are not offered here.
- taskd can only replace the whole policy, so two grants made at the same moment can lose one. Rules for ended sessions stay until removed by hand.
- A grant for `shell/local` also lets the task through here when it is meant for a linked taskd's `B:shell/local`. B still checks it.
- Executors have no descriptions in taskd's declarations, so the model has only their names to tell accounts apart.

## Code

Only `src/index.ts` and `src/inbox.ts` know about pi, so an MCP adapter can share the rest. `src/service.ts` is what the agent's tools reach; `src/person.ts` is approving and granting.

`npm test` needs no install. The daemon tests use `../taskd/target/debug` (or `TASKD_BIN_DIR`) and are skipped without it.

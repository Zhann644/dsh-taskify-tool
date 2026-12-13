# dsh-taskify-tool

A DeepSeek Harness (DSH) Host plugin that exposes **one `taskify` agent tool** for
Taskify background tasks.

The tool talks to the Taskify daemon over its authenticated HTTP API. It reuses
the normal Taskify CLI configuration and token, so a working `taskify` setup on
the same machine usually needs no plugin configuration at all.

- One flat tool: `taskify`
- Actions: `run`, `list`, `status`, `logs`, `wait`, `ack`, `stop`, `kill`,
  `units_list`, `units_get`, `units_run`, `update`, `info`
- Incremental log reads (`logs` with `new: true`) share the CLI's
  `taskify logs --new` offset file
- Stable JSON results, coded errors, no interactive prompts
- No terminal attach/input: an agent reads output with `logs`
- Tokens are read from the environment or the Taskify CLI config; they are never
  tool arguments and never appear in results

Tested with Taskify `0.1.0` (including `logs --new`) and DSH `0.2.2-rc.5`.

## Requirements

- A running Taskify daemon and its admin token.
- A DSH profile that can install a Host bundle.
- Node.js `>=22.18.0` (the Taskify daemon's own requirement).

The tool itself has no npm dependencies and no build step.

## Install in DSH

1. Clone this repository somewhere on the DSH machine:

   ```bash
   git clone https://github.com/Zhann644/dsh-taskify-tool.git
   ```

2. In DSH, open **Plugins** and choose **Add plugin**, then select the cloned
   `dsh-taskify-tool` directory. Alternatively, install that absolute directory
   as a bundle through the profile's plugin installer.

3. Start a **new session** so the tool list is rebuilt. The plugin registers one
   tool named `taskify`.

The bundle row is inserted by `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-taskify-tool
      name: dsh-taskify-tool
      config: {}
```

For normal use, leave `config` empty and configure the connection through the
environment or the Taskify CLI.

## Configure

### Reuse the Taskify CLI setup

If `taskify status ...` works in your shell, the tool can usually use the same
daemon:

```bash
taskify doctor
taskify token --save     # on the daemon host; stores the token client-side
```

The plugin reads:

- server profiles from `$XDG_CONFIG_HOME/taskify/config.json`
  (`~/.config/taskify/config.json` by default);
- the `defaultServer` profile, or `TASKIFY_SERVER`;
- the admin token from the selected profile.

### Environment variables

| Variable | Meaning |
| --- | --- |
| `TASKIFY_SERVER` | Server profile name or full URL, e.g. `local` or `http://127.0.0.1:7420`. |
| `TASKIFY_TOKEN` | Admin token. Overrides the token stored in the CLI profile. |
| `TASKIFY_CONFIG` | Alternative Taskify client config path. |
| `TASKIFY_STATE_DIR` | Taskify state directory used for the local token-file fallback. |

Precedence:

1. Server: plugin `config.server` → `TASKIFY_SERVER` → CLI `defaultServer`.
2. Token: plugin `config.token` → `TASKIFY_TOKEN` → CLI profile token → local
   `token` file (only for loopback daemon URLs).

The local `token` file fallback lets the tool work on the daemon host before
`taskify token --save` has been run. It is never used for a non-loopback URL.

### Incremental log offsets

`logs` with `new: true` uses the **same offset file as the Taskify CLI**, not a
private file:

- default: `~/.config/taskify/log-offsets.json` (respects `XDG_CONFIG_HOME`);
- next to the resolved Taskify client config when `configFile` / `TASKIFY_CONFIG`
  changes it;
- mode `0600` (parent directory `0700`);
- key: `encodeURIComponent(serverUrlWithoutTrailingSlash) + "#" + taskId`.

This means `taskify logs <id> --new` and the agent tool advance the same cursor
for the same server and task. Delete the file to reset all baselines. `ack`
clears the offset for the acknowledged task, matching the CLI. The file contains
only server URLs, task ids, and byte offsets; no token is stored in it.

### Plugin config (optional)

The plugin row accepts these fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `server` | CLI `defaultServer` | Profile name or URL. |
| `token` | unset | Admin token. Prefer `TASKIFY_TOKEN` or the CLI config; this value is stored in the DSH profile. |
| `configFile` | `~/.config/taskify/config.json` | Taskify client config path. |
| `requestTimeoutMs` | `15000` | Per-request HTTP timeout, clamped to 1–120 s. |
| `defaultWaitTimeoutMs` | `60000` | Default `wait` timeout, clamped to 0–600 s. |
| `waitPollMs` | `500` | `wait` poll interval, clamped to 25–5000 ms. |
| `maxLogChars` | `16000` | Default maximum characters returned by `logs`, clamped to 200–60000. |
| `defaultLogTailBytes` | `32768` | Default byte tail for `logs`, clamped to 0–1 MiB. |

Example override:

```yaml
- insert:
    - id: dsh-taskify-tool
      name: dsh-taskify-tool
      config:
        server: local
        defaultWaitTimeoutMs: 120000
        maxLogChars: 24000
```

> **Public-repository rule:** never put a real token in this repository, its
> README, examples, tests, or committed config. `.gitignore` excludes `.env*`
> and `*.local.json`. The test token is a fake literal used only by the mock
> daemon.

## Tool reference

All actions return one JSON object. A failure throws a tool error whose message
starts with `taskify <action> failed:` or `taskify <action> rejected:` and
includes a machine-readable code in brackets for daemon/config errors.

### `run`

Start a background task.

| Parameter | Notes |
| --- | --- |
| `command` | Shell string. Runs through the daemon shell by default. Mutually exclusive with `argv` and `unit`. |
| `argv` | Direct argument vector. Runs without a shell by default. |
| `shell` | Override shell mode. Default: `true` for `command`, `false` for `argv`, unit flag for `unit`. |
| `cwd` | Daemon-side working directory. Defaults to the daemon process cwd. Pass it explicitly when the location matters. |
| `name` | Display name, 1–80 characters. |
| `timeout` | `500ms`, `30s`, `10m`, `2h`, … |
| `env` | Object of string values. |
| `backend` | `auto`, `pty`, or `pipe`. |
| `cols`, `rows` | PTY dimensions. |

```json
{
  "action": "run",
  "command": "npm test && npm run lint",
  "cwd": "/srv/app",
  "name": "test-and-lint",
  "timeout": "15m"
}
```

```json
{
  "action": "run",
  "argv": ["npm", "run", "build"],
  "cwd": "/srv/app",
  "env": { "NODE_ENV": "production" }
}
```

The returned `task` object is Taskify's task record (`id`, `status`, `command`,
`cwd`, `pid`, `timeoutMs`, custom `state`/`message`/`progress`, …).

### `list`

List tasks. Finished tasks remain until acknowledged, so `all` defaults to
`true`. Running tasks are sorted first.

```json
{ "action": "list", "status": "running" }
```

```json
{ "action": "list", "all": false, "limit": 20 }
```

Result: `{ ok, action, tasks, total, truncated }`.

### `status`

```json
{ "action": "status", "task_id": "42" }
```

Result: `{ ok, action, task }`.

### `logs`

Read a bounded portion of the task log, or only output produced since the
previous incremental read.

| Parameter | Notes |
| --- | --- |
| `task_id` | Required. |
| `tail` | Initial byte tail, default `32768`, max 1 MiB. Ignored when `offset` or `new` is set. |
| `offset` | Read from this byte offset to EOF. Use the previous `next_offset` to poll for new output. Cannot be combined with `new`. |
| `new` | `true` enables incremental mode using the shared CLI offset file. The first call records a baseline and returns empty `data`; later calls return only new bytes. |
| `max_chars` | Keep at most this many characters, default `16000`. Keeps the most recent text. Applies to both `text` and `data`. |
| `strip_ansi` | Default `true`; strips PTY escape sequences. Applies to both modes. |

Normal read:

```json
{ "action": "logs", "task_id": "42", "tail": 65536 }
```

Result:

```json
{
  "ok": true,
  "action": "logs",
  "task_id": "42",
  "text": "…",
  "bytes": 4096,
  "offset": 8192,
  "size": 8192,
  "next_offset": 8192,
  "has_older": true,
  "has_newer": false,
  "truncated": false,
  "omitted_chars": 0
}
```

Incremental read:

```json
{ "action": "logs", "task_id": "42", "new": true }
```

First call (baseline; no history is returned):

```json
{
  "ok": true,
  "action": "logs",
  "task_id": "42",
  "new": true,
  "baseline": true,
  "data": "",
  "bytes": 0,
  "offset": 8192,
  "size": 8192,
  "next_offset": 8192,
  "has_older": true,
  "has_newer": false,
  "truncated": false,
  "omitted_chars": 0
}
```

Later calls use the saved offset and return only new bytes:

```json
{
  "ok": true,
  "action": "logs",
  "task_id": "42",
  "new": true,
  "baseline": false,
  "data": "new output\n",
  "bytes": 11,
  "offset": 8203,
  "size": 8203,
  "next_offset": 8203,
  "has_older": true,
  "has_newer": false,
  "truncated": false,
  "omitted_chars": 0
}
```

- New mode returns `data` instead of `text` to avoid duplicating content. Normal
  mode keeps the existing `text` field.
- First new read only records the current end; `tail` is ignored.
- If there is no new output, `data` is `""`, `baseline` is `false`, and
  `next_offset` stays at the same end.
- The saved offset advances to the end of the **full chunk read from the
  daemon**, even when `max_chars` truncates the returned `data`. Truncation can
  therefore skip text in the middle; use a normal `offset` read for the complete
  historical range.
- `ack` succeeds and then clears the task's saved offset. `rm` is not exposed by
  this tool.
- `new` and `offset` are mutually exclusive and return a validation error.

`truncated`/`omitted_chars` describe character bounding, not byte truncation.
`has_older` means earlier bytes exist before this chunk; `has_newer` means the
chunk did not reach EOF.

### `wait`

Poll until the task reaches a terminal status or the timeout expires. A timeout
is **not** an error: it returns `timed_out: true` with the current task.

```json
{ "action": "wait", "task_id": "42", "timeout_ms": 120000 }
```

Result: `{ ok, action, timed_out, waited_ms, task }`. Use
`task.status`/`task.exitCode` rather than expecting the tool call to fail on a
non-zero exit.

### `ack`

Acknowledge a finished task. Taskify deletes the result and logs. Do this after
reading what you need. On success, the task's incremental log offset is cleared
as well, matching `taskify ack`.

```json
{ "action": "ack", "task_id": "42" }
```

### `stop` / `kill`

- `stop`: `SIGTERM`, with Taskify's normal escalation to `SIGKILL`.
- `kill`: `SIGKILL` immediately.

```json
{ "action": "stop", "task_id": "42" }
```

```json
{ "action": "kill", "task_id": "42" }
```

Stop is asynchronous; check `status` or `wait` afterwards.

### `units_list` / `units_get`

```json
{ "action": "units_list" }
```

Result: `{ ok, action, units, units_dir }`.

```json
{ "action": "units_get", "unit": "git-push-retry" }
```

Result: `{ ok, action, unit }`. Units live on the daemon host and are read from
its units directory.

### `units_run`

Same semantics as `run` with `unit`, but requires `unit`. Extra `args` are
appended to the unit command. They are rejected for shell-string units because
Taskify does not allow appending arguments to those.

```json
{
  "action": "units_run",
  "unit": "git-push-retry",
  "args": ["origin", "main"]
}
```

### `update`

Post a task phase, message, progress, and/or structured data. At least one field
is required. Use `clear_fields` to set fields back to `null`.

```json
{
  "action": "update",
  "task_id": "42",
  "state": "working",
  "progress": 60,
  "message": "waiting for CI",
  "data": { "stage": "ci" }
}
```

```json
{ "action": "update", "task_id": "42", "clear_fields": ["progress", "message"] }
```

### `info`

Connection and daemon diagnostics. This is the safest first call after install.

```json
{ "action": "info" }
```

Result includes `server`, `config_file`, `log_offsets_file`, `server_source`,
`token_source`, and the daemon's `/v1/info` payload. **The token itself is never
returned.** `token_source` only says where it came from (for example
`env:TASKIFY_TOKEN`).

## Using it from an agent

The tool is intentionally one function with an `action` field. A typical agent
sequence:

1. `{"action":"info"}` — verify the daemon and connection.
2. `{"action":"run","command":"npm test","cwd":"/srv/app","timeout":"15m"}` —
   start work and get the task id.
3. `{"action":"wait","task_id":"42","timeout_ms":60000}` — bounded wait. If it
   times out, continue with other work instead of blocking forever.
4. `{"action":"logs","task_id":"42"}` — inspect output.
5. `{"action":"ack","task_id":"42"}` — clean up after reading the result.

Polling guidance:

- `wait` is bounded; call it again or use `status` for long tasks.
- For incremental output, use `logs` with `new: true`. The first call records a
  baseline and returns empty `data`; later calls return only new bytes. This
  shares progress with `taskify logs <id> --new`.
- Alternatively, pass the previous `next_offset` back as `offset` for stateless
  polling.
- Keep `max_chars`/`tail` small unless the failure clearly needs more context.

## Output contract

- Every success is a JSON object with `ok: true` and an `action`.
- Task-returning actions put the Taskify task under `task`.
- `list` returns `tasks`, `total`, and `truncated`.
- `logs` returns `text` plus byte and character bounds; with `new: true` it
  returns incremental `data` plus `baseline`/`new` flags.
- Errors are thrown with a stable prefix:
  `taskify <action> failed: [code] <message>` or
  `taskify <action> rejected: <validation message>`.
- JSON is the canonical value; the model-facing content is pretty-printed JSON.

## Limitations

- **No terminal attach, input, or resize.** These are interactive and unsuitable
  for an agent. Use `logs`; send input with a separate Taskify client if needed.
- **No SSE/event streaming.** `wait` and `logs` poll. This is deliberate and
  keeps the tool stateless.
- **Commands run on the daemon host**, with the daemon user's permissions and
  filesystem. `cwd` and unit paths refer to that host, not the DSH host.
- **`logs` is bounded** by bytes and characters. Very large output is truncated,
  and the oldest part is omitted first. In `new` mode the saved offset still
  advances to the end of the full chunk, so a later incremental call does not
  replay text omitted by `max_chars`.
- **Incremental offsets are shared with the CLI** by server URL and task id.
  Deleting `log-offsets.json` resets all baselines. The tool and CLI must run as
  the same OS user and see the same `XDG_CONFIG_HOME` (or resolved config
  directory).
- **No shell sandbox.** `command` intentionally supports shell expressions such
  as `&&`; only use it with commands you would run yourself.
- **Ack is destructive.** It deletes the task record and logs.
- **Admin scope.** The token is the Taskify admin token; anyone who can call the
  tool can start, signal, or acknowledge any task. Protect the daemon and token.
- **Tool calls may be persisted.** Do not put secrets in `command`, `env`,
  `data`, or task names; tool arguments and results enter the DSH session log.
  The admin token itself is never accepted as a tool argument.
- **Taskify API compatibility.** The client targets the documented Taskify
  `0.1.0` HTTP API. A future incompatible API change may require an update.
- **No automatic daemon startup.** Start `taskify serve` yourself.

## Development

```bash
npm test       # mock daemon integration tests, no real Taskify required
npm run check  # syntax-check all JavaScript
```

The tests start a small Taskify-compatible HTTP server on `127.0.0.1:0`, install
the plugin into a fake `ctx`, and exercise every action plus connection
precedence, incremental offsets, and error paths.

Layout:

```text
index.js              DSH Host entry: registers the taskify tool
src/tool.js           Action schema, validation, formatting, tool definition
src/client.js         Taskify HTTP client and typed errors
src/config.js         Server/token resolution (CLI config, env, local token file)
src/log-offsets.js    Shared CLI log-offsets.json reader/writer
test/mock-server.js   Minimal Taskify-compatible daemon
test/tool.test.js     Integration tests
cordis.patch.yml      DSH bundle patch
locale/               Plugin Manager title/description (en, zh)
icon.svg              Plugin icon
```

The plugin imports no DSH packages; it resolves the `tools` service through
`inject` and registers inside `ctx.effect`.

## License

MIT

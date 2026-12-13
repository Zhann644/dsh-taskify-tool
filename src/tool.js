/**
 * The single `taskify` tool exposed to agents.
 *
 * Design constraints:
 * - one flat action/parameter object, so the model does not need to discover
 *   several related tools;
 * - stable JSON values plus a JSON text projection;
 * - explicit, coded errors instead of interactive prompts;
 * - no attach/input/resize, because an agent cannot own a terminal;
 * - no token in arguments or results, because tool calls are persisted.
 */
import { Buffer } from 'node:buffer';
import { resolveConnection, TaskifyConfigError } from './config.js';
import {
  TaskifyAbortError,
  TaskifyClient,
  TaskifyClientError,
  UNIT_NAME_RE,
  TASK_ID_RE,
} from './client.js';
import {
  clearLogOffset,
  getLogOffset,
  logOffsetsFile,
  setLogOffset,
} from './log-offsets.js';

const ACTIONS = [
  'run',
  'list',
  'status',
  'logs',
  'wait',
  'ack',
  'stop',
  'kill',
  'units_list',
  'units_get',
  'units_run',
  'update',
  'info',
];

const TASK_STATUSES = ['running', 'exited', 'failed', 'killed', 'lost'];
const BACKENDS = ['auto', 'pty', 'pipe'];
const CLEARABLE_FIELDS = ['state', 'message', 'progress', 'data'];
const MAX_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_WAIT_MS = 10 * 60 * 1000;
const MAX_LOG_TAIL_BYTES = 1024 * 1024;
const MAX_COMMAND_ARGS = 128;
const MAX_ENV_ENTRIES = 128;
const MAX_DATA_BYTES = 8 * 1024;
const NAME_MAX_LENGTH = 80;
const MESSAGE_MAX_LENGTH = 500;
const STATE_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Covers CSI/OSC and common two-byte escapes emitted by PTY programs.
// eslint-disable-next-line no-control-regex
const ANSI_RE =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

const parameters = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description:
        'Operation to perform. run starts a task; list/status/logs/wait/ack/stop/kill operate on task ids; units_list/units_get/units_run manage server-side units; update posts task progress; info checks the daemon.',
    },
    task_id: {
      type: 'string',
      description: 'Taskify task id, for example "42" or a legacy "t_abcdef". Required by task actions.',
    },
    command: {
      type: 'string',
      description:
        'Command to run. A single string is executed through the daemon shell by default, so "npm test && npm run lint" works. Mutually exclusive with argv and unit.',
    },
    argv: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Direct argument vector, executed without a shell by default. Use this for paths or arguments containing spaces. Mutually exclusive with command and unit.',
    },
    shell: {
      type: 'boolean',
      description:
        'Force or disable shell execution. Defaults to true for command, false for argv, and the unit shell flag for unit.',
    },
    unit: {
      type: 'string',
      description:
        'Server-side unit key from units_list. The unit command, cwd, env, timeout, and backend are merged as defaults. Mutually exclusive with command and argv.',
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Extra arguments appended to a unit command. Only valid with unit, and not allowed for a unit whose command is a shell string.',
    },
    cwd: {
      type: 'string',
      description:
        'Working directory on the daemon host. Must be an absolute path in practice. Defaults to the daemon process cwd.',
    },
    name: {
      type: 'string',
      description: 'Human-readable task name, at most 80 characters. Defaults to the command or unit name.',
    },
    timeout: {
      type: 'string',
      description:
        'Kill the task after this duration, for example "30s", "10m", "2h", or "500ms". Omit for no timeout.',
    },
    env: {
      type: 'object',
      additionalProperties: true,
      description:
        'Extra environment variables as a JSON object of string values. Merged after unit defaults.',
    },
    backend: {
      type: 'string',
      enum: BACKENDS,
      description: 'Execution backend. auto uses PTY when available and falls back to pipe.',
    },
    cols: {
      type: 'integer',
      minimum: 20,
      maximum: 500,
      description: 'PTY columns. Defaults to the daemon or unit value.',
    },
    rows: {
      type: 'integer',
      minimum: 5,
      maximum: 200,
      description: 'PTY rows. Defaults to the daemon or unit value.',
    },
    status: {
      type: 'string',
      enum: TASK_STATUSES,
      description: 'list only: filter by task status.',
    },
    all: {
      type: 'boolean',
      description:
        'list only: include finished tasks. Defaults to true because finished results remain until acknowledged. Set false to list running tasks only.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'list only: maximum tasks to return. Defaults to 50.',
    },
    tail: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_LOG_TAIL_BYTES,
      description:
        'logs only: initial byte tail. Defaults to 32768. Ignored when offset or new is set (offset reads to EOF; the first new read uses the current end as baseline).',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      description:
        'logs only: byte offset to read from. Returns everything from there to EOF; use the previous next_offset to poll for new output. Cannot be combined with new.',
    },
    new: {
      type: 'boolean',
      description:
        'logs only: incremental mode using the same Taskify CLI offset file as "taskify logs --new". The first call records the current log end as a baseline and returns empty data; later calls return only bytes after the saved offset. The offset advances to the end of the full chunk even when max_chars truncates the returned text. Cannot be combined with offset; tail is ignored. ack clears the saved offset.',
    },
    max_chars: {
      type: 'integer',
      minimum: 200,
      maximum: 60_000,
      description:
        'logs only: maximum characters returned. Keeps the most recent text and reports omitted_chars. Defaults to 16000.',
    },
    strip_ansi: {
      type: 'boolean',
      description:
        'logs only: strip terminal escape sequences. Defaults to true so PTY output is readable; set false for raw bytes as text.',
    },
    timeout_ms: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_WAIT_MS,
      description:
        'wait only: maximum milliseconds to wait. Defaults to 60000. A timeout returns timed_out=true rather than failing.',
    },
    state: {
      type: 'string',
      description:
        'update only: task phase, matching ^[a-z0-9][a-z0-9._:-]{0,63}$, for example "building" or "waiting_input".',
    },
    message: {
      type: 'string',
      description: 'update only: progress message, at most 500 characters.',
    },
    progress: {
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: 'update only: completion percentage from 0 to 100.',
    },
    data: {
      type: 'object',
      additionalProperties: true,
      description: 'update only: arbitrary JSON object, at most 8 KiB, attached to the task.',
    },
    clear_fields: {
      type: 'array',
      items: { type: 'string', enum: CLEARABLE_FIELDS },
      description:
        'update only: fields to set to null. Do not also pass the same field as a value. At least one value or cleared field is required.',
    },
  },
  required: ['action'],
  additionalProperties: false,
};

const output = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  },
};

class ToolInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolInputError';
    this.code = 'bad_request';
  }
}

function reject(message) {
  throw new ToolInputError(message);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateSchema(schema, value, path = 'arguments') {
  if (!schema || typeof schema !== 'object') return;

  if (schema.type === 'object') {
    if (!isPlainObject(value)) reject(`${path} must be an object`);
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        reject(`${path}.${key} is required`);
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, property] of Object.entries(properties)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      validateSchema(property, value[key], `${path}.${key}`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          reject(`${path}.${key} is not allowed`);
        }
      }
    }
    return;
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') reject(`${path} must be a string`);
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      reject(`${path} must be one of: ${schema.enum.join(', ')}`);
    }
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) {
      reject(`${path} is too short`);
    }
    return;
  }

  if (schema.type === 'integer' || schema.type === 'number') {
    if (schema.type === 'integer' ? !Number.isInteger(value) : !Number.isFinite(value)) {
      reject(`${path} must be ${schema.type === 'integer' ? 'an integer' : 'a number'}`);
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      reject(`${path} must be at least ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      reject(`${path} must be at most ${schema.maximum}`);
    }
    return;
  }

  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') reject(`${path} must be a boolean`);
    return;
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) reject(`${path} must be an array`);
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) {
      reject(`${path} needs at least ${schema.minItems} item(s)`);
    }
    for (const [index, item] of value.entries()) {
      validateSchema(schema.items, item, `${path}[${index}]`);
    }
  }
}

function parseDuration(value, field = 'timeout') {
  if (typeof value !== 'string' || value.trim().length === 0) {
    reject(`${field} must be a duration string such as 500ms, 30s, 10m, or 2h`);
  }
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(value.trim());
  if (!match) {
    reject(`invalid ${field} "${value}"; expected e.g. 500ms, 30s, 10m, or 2h`);
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? 'ms';
  const multiplier =
    unit === 'ms'
      ? 1
      : unit === 's'
        ? 1000
        : unit === 'm'
          ? 60_000
          : unit === 'h'
            ? 3_600_000
            : 86_400_000;
  const ms = Math.round(amount * multiplier);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_TIMEOUT_MS) {
    reject(`${field} must be between 0 and ${MAX_TIMEOUT_MS}ms`);
  }
  return ms;
}

function parseEnv(value) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) reject('env must be an object of string values');
  const entries = Object.entries(value);
  if (entries.length > MAX_ENV_ENTRIES) {
    reject(`env has too many entries (max ${MAX_ENV_ENTRIES})`);
  }
  const env = {};
  for (const [key, item] of entries) {
    if (!ENV_KEY_RE.test(key)) reject(`invalid env key: ${key}`);
    if (typeof item !== 'string') reject(`env value for ${key} must be a string`);
    env[key] = item;
  }
  return env;
}

function parseData(value) {
  if (!isPlainObject(value)) reject('data must be a JSON object');
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    reject('data must be JSON-serializable');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_DATA_BYTES) {
    reject(`data exceeds ${MAX_DATA_BYTES} bytes`);
  }
  return value;
}

function validateName(value) {
  if (typeof value !== 'string') reject('name must be a string');
  const name = value.trim();
  if (name.length === 0 || name.length > NAME_MAX_LENGTH) {
    reject(`name must be 1-${NAME_MAX_LENGTH} characters`);
  }
  return name;
}

function validateTaskId(args) {
  if (typeof args.task_id !== 'string' || !TASK_ID_RE.test(args.task_id)) {
    reject('task_id is required for this action and must be a Taskify task id such as "42" or "t_abcdef"');
  }
  return args.task_id;
}

function validateCwd(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    reject('cwd must be a non-empty daemon-side path');
  }
  return value;
}

function validateUnitName(value, field = 'unit') {
  if (typeof value !== 'string' || !UNIT_NAME_RE.test(value)) {
    reject(`${field} must be a Taskify unit name (letters, digits, ".", "_", "-")`);
  }
  return value;
}

function normalizeConfig(config = {}) {
  const integer = (value, min, max, fallback) => {
    if (!Number.isInteger(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  };
  return {
    server:
      typeof config.server === 'string' && config.server.trim().length > 0
        ? config.server.trim()
        : undefined,
    token:
      typeof config.token === 'string' && config.token.trim().length > 0
        ? config.token.trim()
        : undefined,
    configFile:
      typeof config.configFile === 'string' && config.configFile.trim().length > 0
        ? config.configFile.trim()
        : undefined,
    requestTimeoutMs: integer(config.requestTimeoutMs, 1000, 120_000, 15_000),
    defaultWaitTimeoutMs: integer(config.defaultWaitTimeoutMs, 0, MAX_WAIT_MS, 60_000),
    waitPollMs: integer(config.waitPollMs, 25, 5000, 500),
    maxLogChars: integer(config.maxLogChars, 200, 60_000, 16_000),
    defaultLogTailBytes: integer(config.defaultLogTailBytes, 0, MAX_LOG_TAIL_BYTES, 32_768),
  };
}

function buildRunRequest(args, unit) {
  if (args.command !== undefined && args.argv !== undefined) {
    reject('pass either command or argv, not both');
  }

  const env = parseEnv(args.env);
  const request = {};

  if (unit) {
    if (args.command !== undefined || args.argv !== undefined) {
      reject('command/argv cannot be combined with unit');
    }
    const extraArgs = args.args ?? [];
    if (!Array.isArray(extraArgs) || extraArgs.some((item) => typeof item !== 'string')) {
      reject('args must be an array of strings');
    }
    if (unit.commandWasString && extraArgs.length > 0) {
      reject(
        `unit "${unit.key}" uses a shell-string command; pass arguments in unit.json instead of args`,
      );
    }

    request.command = [...unit.command, ...extraArgs];
    request.shell = args.shell ?? unit.shell;
    if (args.cwd !== undefined) request.cwd = validateCwd(args.cwd);
    else if (unit.cwd) request.cwd = unit.cwd;
    if (args.name !== undefined) request.name = validateName(args.name);
    else if (unit.manifest?.name) request.name = unit.manifest.name;
    if (args.timeout !== undefined) request.timeoutMs = parseDuration(args.timeout);
    else if (unit.timeoutMs !== null && unit.timeoutMs !== undefined) {
      request.timeoutMs = unit.timeoutMs;
    }
    const mergedEnv = { ...(unit.manifest?.env ?? {}), ...(env ?? {}) };
    if (Object.keys(mergedEnv).length > 0) request.env = mergedEnv;
    if (args.cols !== undefined) request.cols = args.cols;
    else if (unit.manifest?.cols !== undefined) request.cols = unit.manifest.cols;
    if (args.rows !== undefined) request.rows = args.rows;
    else if (unit.manifest?.rows !== undefined) request.rows = unit.manifest.rows;
    if (args.backend !== undefined) request.backend = args.backend;
    else if (unit.manifest?.backend !== undefined) request.backend = unit.manifest.backend;
    return request;
  }

  if (args.args !== undefined) {
    reject('args is only valid with unit');
  }

  if (args.command !== undefined) {
    if (args.command.trim().length === 0) reject('command must not be empty');
    request.command = [args.command];
    request.shell = args.shell ?? true;
  } else if (args.argv !== undefined) {
    if (!Array.isArray(args.argv) || args.argv.length === 0) {
      reject('argv must be a non-empty array of strings');
    }
    if (args.argv.length > MAX_COMMAND_ARGS) {
      reject(`argv has too many entries (max ${MAX_COMMAND_ARGS})`);
    }
    if (args.argv.some((item) => typeof item !== 'string')) {
      reject('every argv entry must be a string');
    }
    request.command = [...args.argv];
    request.shell = args.shell ?? false;
  } else {
    reject('run requires command, argv, or unit');
  }

  if (args.cwd !== undefined) request.cwd = validateCwd(args.cwd);
  if (args.name !== undefined) request.name = validateName(args.name);
  if (args.timeout !== undefined) request.timeoutMs = parseDuration(args.timeout);
  if (env !== undefined && Object.keys(env).length > 0) request.env = env;
  if (args.cols !== undefined) request.cols = args.cols;
  if (args.rows !== undefined) request.rows = args.rows;
  if (args.backend !== undefined) request.backend = args.backend;
  return request;
}

async function runAction(args, context) {
  if (args.unit !== undefined && (typeof args.unit !== 'string' || args.unit.length === 0)) {
    reject('unit must be a non-empty unit name');
  }
  const unitKey = args.unit;
  if (args.action === 'units_run' && !unitKey) {
    reject('unit is required for units_run');
  }
  if (unitKey !== undefined) {
    validateUnitName(unitKey);
    if (args.command !== undefined || args.argv !== undefined) {
      reject('command/argv cannot be combined with unit');
    }
  } else if (args.args !== undefined) {
    reject('args is only valid with unit');
  } else if (args.command === undefined && args.argv === undefined) {
    reject('run requires command, argv, or unit');
  }

  const unit = unitKey ? await context.client.getUnit(unitKey, { signal: context.signal }) : null;
  const request = buildRunRequest(args, unit);
  const task = await context.client.createTask(request, { signal: context.signal });
  return { ok: true, action: args.action, task };
}

function sortTasks(tasks) {
  return [...tasks].sort((a, b) => {
    const running = (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1);
    if (running !== 0) return running;
    return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
  });
}

async function listAction(args, context) {
  const tasks = await context.client.listTasks(
    {
      all: args.all ?? true,
      status: args.status,
    },
    { signal: context.signal },
  );
  const limit = args.limit ?? 50;
  const sorted = sortTasks(tasks);
  return {
    ok: true,
    action: 'list',
    tasks: sorted.slice(0, limit),
    total: sorted.length,
    truncated: sorted.length > limit,
  };
}

async function logsAction(args, context) {
  const id = validateTaskId(args);
  const useNew = args.new === true;
  if (useNew && args.offset !== undefined) {
    reject('new and offset cannot be used together');
  }

  const maxChars = args.max_chars ?? context.config.maxLogChars;
  const stripAnsi = args.strip_ansi ?? true;
  let chunk;
  let baseline = false;

  if (useNew) {
    const saved = getLogOffset(context.connection.configFile, context.connection.url, id);
    if (saved === undefined) {
      // First incremental read: record the current end without returning history.
      chunk = await context.client.getLogs(id, { tail: 0, signal: context.signal });
      setLogOffset(context.connection.configFile, context.connection.url, id, chunk.offset);
      baseline = true;
    } else {
      chunk = await context.client.getLogs(id, {
        offset: saved,
        signal: context.signal,
      });
      // Advance to the end of the full chunk, matching the CLI's read. This is
      // deliberately independent of max_chars: truncation is a display concern.
      setLogOffset(context.connection.configFile, context.connection.url, id, chunk.offset);
    }
  } else {
    chunk = await context.client.getLogs(id, {
      tail: args.tail ?? context.config.defaultLogTailBytes,
      offset: args.offset,
      signal: context.signal,
    });
  }

  let text = chunk.data.toString('utf8');
  if (stripAnsi) text = text.replace(ANSI_RE, '');

  const chars = Array.from(text);
  let truncated = false;
  let omittedChars = 0;
  if (chars.length > maxChars) {
    truncated = true;
    omittedChars = chars.length - maxChars;
    text = chars.slice(-maxChars).join('');
  }

  const result = {
    ok: true,
    action: 'logs',
    task_id: id,
    bytes: chunk.data.length,
    offset: chunk.offset,
    size: chunk.size,
    next_offset: chunk.offset,
    has_older: chunk.offset > chunk.data.length,
    has_newer: chunk.offset < chunk.size,
    truncated,
    omitted_chars: omittedChars,
  };

  if (useNew) {
    return {
      ...result,
      new: true,
      baseline,
      data: text,
    };
  }
  return { ...result, text };
}

function sleep(ms, signal) {
  return new Promise((resolve, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new TaskifyAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(new TaskifyAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isTerminalStatus(status) {
  return status === 'exited' || status === 'failed' || status === 'killed' || status === 'lost';
}

async function waitAction(args, context) {
  const id = validateTaskId(args);
  const timeoutMs = args.timeout_ms ?? context.config.defaultWaitTimeoutMs;
  const started = Date.now();

  for (;;) {
    const task = await context.client.getTask(id, { signal: context.signal });
    if (isTerminalStatus(task.status)) {
      return { ok: true, action: 'wait', timed_out: false, waited_ms: Date.now() - started, task };
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) {
      return { ok: true, action: 'wait', timed_out: true, waited_ms: Date.now() - started, task };
    }
    await sleep(Math.min(context.config.waitPollMs, remaining), context.signal);
  }
}

async function updateAction(args, context) {
  const id = validateTaskId(args);
  const clear = args.clear_fields ?? [];
  if (!Array.isArray(clear) || clear.some((field) => !CLEARABLE_FIELDS.includes(field))) {
    reject(`clear_fields must contain only: ${CLEARABLE_FIELDS.join(', ')}`);
  }

  const update = {};
  const provided = {
    state: args.state,
    message: args.message,
    progress: args.progress,
    data: args.data,
  };
  for (const [key, value] of Object.entries(provided)) {
    if (value !== undefined) {
      if (clear.includes(key)) {
        reject(`cannot both set and clear "${key}"`);
      }
      update[key] = key === 'data' ? parseData(value) : value;
    }
  }
  for (const key of clear) {
    update[key] = null;
  }

  if (Object.keys(update).length === 0) {
    reject('update requires at least one of state, message, progress, data, or clear_fields');
  }
  if (update.state !== undefined && update.state !== null && !STATE_RE.test(update.state)) {
    reject('state must match ^[a-z0-9][a-z0-9._:-]{0,63}$');
  }
  if (
    update.message !== undefined &&
    update.message !== null &&
    (typeof update.message !== 'string' || update.message.length > MESSAGE_MAX_LENGTH)
  ) {
    reject(`message must be a string of at most ${MESSAGE_MAX_LENGTH} characters`);
  }

  const task = await context.client.updateState(id, update, { signal: context.signal });
  return { ok: true, action: 'update', task };
}

function formatError(action, error) {
  if (error instanceof ToolInputError) {
    return `taskify ${action} rejected: ${error.message}`;
  }
  if (error instanceof TaskifyConfigError || error instanceof TaskifyClientError) {
    return `taskify ${action} failed: [${error.code}] ${error.message}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return `taskify ${action} failed: ${message}`;
}

function truncate(value, max) {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function presentCall(args) {
  const action = typeof args?.action === 'string' ? args.action : 'taskify';
  let title = `taskify ${action}`;
  if (action === 'run' || action === 'units_run') {
    const target = args?.unit
      ? `unit ${args.unit}`
      : Array.isArray(args?.argv)
        ? args.argv.join(' ')
        : args?.command;
    if (target) title += ` ${truncate(target, 80)}`;
  } else if (args?.task_id) {
    title += ` ${args.task_id}`;
  } else if (args?.unit) {
    title += ` ${args.unit}`;
  }

  const kind =
    action === 'run' || action === 'units_run' || action === 'wait' || action === 'stop' || action === 'kill'
      ? 'execute'
      : action === 'list' ||
          action === 'status' ||
          action === 'logs' ||
          action === 'units_list' ||
          action === 'units_get' ||
          action === 'info'
        ? 'read'
        : 'other';

  return {
    card: 'generic',
    title,
    kind,
    rawInput: {
      action,
      ...(args?.task_id !== undefined ? { task_id: args.task_id } : {}),
      ...(args?.unit !== undefined ? { unit: args.unit } : {}),
      ...(args?.command !== undefined ? { command: args.command } : {}),
      ...(args?.argv !== undefined ? { argv: args.argv } : {}),
      ...(args?.cwd !== undefined ? { cwd: args.cwd } : {}),
    },
  };
}

export function createTaskifyTool(config = {}) {
  const normalized = normalizeConfig(config);

  return {
    name: 'taskify',
    description:
      'Run and manage Taskify background tasks through the local Taskify daemon HTTP API. ' +
      'Actions: run, list, status, logs, wait, ack, stop, kill, units_list, units_get, units_run, update, info. ' +
      'Returns one JSON object. Failures throw "taskify <action> failed/rejected: ...". ' +
      'run needs command, argv, or unit; task actions need task_id. Output defaults to the daemon cwd, so pass cwd explicitly. ' +
      'No terminal attach/input: inspect output with logs. logs new:true reuses the Taskify CLI incremental offset file. ' +
      'Tokens are never arguments; they come from TASKIFY_TOKEN, the Taskify CLI config, or plugin config.',
    parameters,
    output,
    presentCall,

    async execute(rawArgs, exec) {
      const args = rawArgs ?? {};
      const action = typeof args.action === 'string' ? args.action : '(missing)';
      try {
        validateSchema(parameters, args);
        if (!ACTIONS.includes(args.action)) {
          reject(`action must be one of: ${ACTIONS.join(', ')}`);
        }
        if (args.action === 'logs' && args.new === true && args.offset !== undefined) {
          reject('new and offset cannot be used together');
        }

        const connection = resolveConnection(normalized, process.env);
        const client = new TaskifyClient({
          url: connection.url,
          token: connection.token,
          requestTimeoutMs: normalized.requestTimeoutMs,
        });
        const context = {
          client,
          config: normalized,
          signal: exec?.signal,
          connection,
        };

        switch (args.action) {
          case 'run':
          case 'units_run':
            return await runAction(args, context);

          case 'list':
            return await listAction(args, context);

          case 'status': {
            const task = await client.getTask(validateTaskId(args), { signal: context.signal });
            return { ok: true, action: 'status', task };
          }

          case 'logs':
            return await logsAction(args, context);

          case 'wait':
            return await waitAction(args, context);

          case 'ack': {
            const id = validateTaskId(args);
            const response = await client.ackTask(id, { signal: context.signal });
            try {
              clearLogOffset(connection.configFile, connection.url, id);
            } catch {
              // Match the CLI: offset cleanup failure must not fail the ack.
            }
            return { ok: true, action: 'ack', id: response?.id ?? id };
          }

          case 'stop':
          case 'kill': {
            const id = validateTaskId(args);
            const signalName = args.action === 'stop' ? 'SIGTERM' : 'SIGKILL';
            const task = await client.signalTask(id, signalName, args.action === 'stop', {
              signal: context.signal,
            });
            return { ok: true, action: args.action, task };
          }

          case 'units_list': {
            const response = await client.listUnits({ signal: context.signal });
            return {
              ok: true,
              action: 'units_list',
              units: response?.units ?? [],
              units_dir: response?.unitsDir ?? null,
            };
          }

          case 'units_get': {
            const unit = await client.getUnit(validateUnitName(args.unit), {
              signal: context.signal,
            });
            return { ok: true, action: 'units_get', unit };
          }

          case 'update':
            return await updateAction(args, context);

          case 'info': {
            const info = await client.info({ signal: context.signal });
            return {
              ok: true,
              action: 'info',
              server: connection.url,
              config_file: connection.configFile,
              log_offsets_file: logOffsetsFile(connection.configFile),
              server_source: connection.serverSource,
              token_source: connection.tokenSource,
              info,
            };
          }

          default:
            reject(`unsupported action: ${String(args.action)}`);
        }
      } catch (error) {
        throw new Error(formatError(action, error));
      }
    },
  };
}

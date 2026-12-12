/**
 * Small Taskify-compatible HTTP daemon used by the tests.
 *
 * It implements only the endpoints the tool calls and mirrors the response
 * shapes and header names of Taskify 0.1.0. `test-token` is a deliberate fake
 * credential, not a secret.
 */
import http from 'node:http';
import { Buffer } from 'node:buffer';

export const TEST_TOKEN = 'test-token';

function now() {
  return new Date().toISOString();
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  return text.length > 0 ? JSON.parse(text) : undefined;
}

export async function startMockDaemon() {
  let nextId = 1;
  const tasks = new Map();
  const logs = new Map();
  const requests = [];
  const units = new Map();

  units.set('demo', {
    key: 'demo',
    name: 'Demo unit',
    description: 'Echo demo',
    source: '/tmp/units/demo/unit.json',
    manifest: {
      name: 'Demo unit',
      description: 'Echo demo',
      env: { UNIT_ENV: '1' },
      timeout: '5m',
    },
    command: ['/bin/echo', 'unit'],
    cwd: '/srv/unit',
    shell: false,
    commandWasString: false,
    timeoutMs: 300_000,
  });
  units.set('shell-unit', {
    key: 'shell-unit',
    name: 'Shell unit',
    source: '/tmp/units/shell-unit/unit.json',
    manifest: { name: 'Shell unit', env: {}, timeout: null },
    command: ['echo from shell unit'],
    cwd: null,
    shell: true,
    commandWasString: true,
    timeoutMs: null,
  });

  function finishTask(id, { status = 'exited', exitCode = 0, signal = null } = {}) {
    const task = tasks.get(String(id));
    if (!task) throw new Error(`mock task ${id} not found`);
    task.status = status;
    task.exitCode = exitCode;
    task.signal = signal;
    task.endedAt = now();
    task.updatedAt = task.endedAt;
    return task;
  }

  function setLog(id, text) {
    logs.set(String(id), text);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
        sendError(res, 401, 'unauthorized', 'missing or invalid token');
        return;
      }

      const body =
        req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
          ? await readBody(req)
          : undefined;
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        body,
      });

      if (req.method === 'GET' && url.pathname === '/v1/info') {
        sendJson(res, 200, {
          version: '0.1.0-test',
          node: 'v26.0.0',
          platform: 'linux',
          uptimeSec: 1,
          pid: 4242,
          instanceId: 'test-instance',
          host: '127.0.0.1',
          port: 7420,
          ptyAvailable: true,
          defaultBackend: 'auto',
          maxTasks: 32,
          eventSeq: 0,
          taskCounts: { running: 0, exited: 0, failed: 0, killed: 0, lost: 0 },
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/units') {
        sendJson(res, 200, {
          units: [...units.values()].map(({ key, name, description, timeout, source }) => ({
            key,
            name,
            ...(description !== undefined ? { description } : {}),
            ...(timeout !== undefined ? { timeout } : {}),
            source,
          })),
          unitsDir: '/tmp/units',
        });
        return;
      }

      const unitMatch = /^\/v1\/units\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && unitMatch) {
        const unit = units.get(decodeURIComponent(unitMatch[1]));
        if (!unit) {
          sendError(res, 404, 'not_found', `unit "${unitMatch[1]}" not found`);
          return;
        }
        sendJson(res, 200, { unit });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/tasks') {
        let list = [...tasks.values()];
        const status = url.searchParams.get('status');
        if (status) {
          list = list.filter((task) => task.status === status);
        } else if (!url.searchParams.get('all')) {
          list = list.filter((task) => task.status === 'running');
        }
        sendJson(res, 200, { tasks: list });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/tasks') {
        if (!body || !Array.isArray(body.command) || body.command.length === 0) {
          sendError(res, 400, 'bad_request', 'command is required');
          return;
        }
        const id = String(nextId++);
        const at = now();
        const task = {
          id,
          name: body.name ?? body.command.join(' ').slice(0, 80),
          command: [...body.command],
          shell: body.shell === true,
          cwd: body.cwd ?? '/daemon/cwd',
          status: 'running',
          mode: body.backend === 'pipe' ? 'pipe' : 'pty',
          pid: 9000 + Number(id),
          cols: body.cols ?? 120,
          rows: body.rows ?? 30,
          createdAt: at,
          startedAt: at,
          endedAt: null,
          exitCode: null,
          signal: null,
          timeoutMs: body.timeoutMs ?? 0,
          state: null,
          message: null,
          progress: null,
          data: null,
          revision: 0,
          updatedAt: at,
          logFile: `logs/${id}.log`,
        };
        tasks.set(id, task);
        logs.set(id, `started ${id}\n`);
        sendJson(res, 201, task);
        return;
      }

      const taskMatch = /^\/v1\/tasks\/([^/]+)(?:\/(state|signal|logs|ack))?$/.exec(url.pathname);
      if (taskMatch) {
        const id = decodeURIComponent(taskMatch[1]);
        const action = taskMatch[2];
        const task = tasks.get(id);
        if (!task) {
          sendError(res, 404, 'not_found', `task ${id} not found`);
          return;
        }

        if (!action && req.method === 'GET') {
          sendJson(res, 200, task);
          return;
        }

        if (action === 'logs' && req.method === 'GET') {
          const buffer = Buffer.from(logs.get(id) ?? '', 'utf8');
          const offsetParam = url.searchParams.get('offset');
          const tail = Number(url.searchParams.get('tail') ?? 65_536);
          const start =
            offsetParam === null
              ? Math.max(0, buffer.length - tail)
              : Math.max(0, Math.min(Number(offsetParam), buffer.length));
          const data = buffer.subarray(start);
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'x-taskify-offset': String(buffer.length),
            'x-taskify-size': String(buffer.length),
          });
          res.end(data);
          return;
        }

        if (action === 'state' && req.method === 'POST') {
          for (const key of ['state', 'message', 'progress', 'data']) {
            if (Object.prototype.hasOwnProperty.call(body ?? {}, key)) task[key] = body[key];
          }
          task.revision += 1;
          task.updatedAt = now();
          sendJson(res, 200, task);
          return;
        }

        if (action === 'ack' && req.method === 'POST') {
          tasks.delete(id);
          logs.delete(id);
          sendJson(res, 200, { ok: true, id });
          return;
        }

        if (action === 'signal' && req.method === 'POST') {
          task.signal = body?.signal ?? null;
          if (body?.signal === 'SIGKILL' || body?.signal === 'SIGTERM') {
            task.status = 'killed';
            task.exitCode = null;
            task.endedAt = now();
            task.updatedAt = task.endedAt;
          }
          sendJson(res, 200, task);
          return;
        }
      }

      sendError(res, 404, 'not_found', `route not found: ${req.method} ${url.pathname}`);
    } catch (error) {
      sendError(res, 500, 'internal', error instanceof Error ? error.message : String(error));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();

  return {
    url: `http://127.0.0.1:${address.port}`,
    token: TEST_TOKEN,
    tasks,
    logs,
    requests,
    units,
    finishTask,
    setLog,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

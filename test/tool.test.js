import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';
import { resolveConnection } from '../src/config.js';
import { startMockDaemon, TEST_TOKEN } from './mock-server.js';

const mock = await startMockDaemon();
const toolConfig = {
  server: mock.url,
  token: TEST_TOKEN,
  waitPollMs: 20,
  defaultWaitTimeoutMs: 1000,
};
const tool = makeTool(toolConfig);

after(async () => {
  await mock.close();
});

beforeEach(() => {
  mock.tasks.clear();
  mock.logs.clear();
  mock.requests.length = 0;
});

function makeTool(config) {
  let definition;
  const ctx = {
    effect(fn) {
      fn();
      return () => {};
    },
    tools: {
      register(candidate) {
        definition = candidate;
        return () => {};
      },
    },
  };
  apply(ctx, config);
  assert.ok(definition, 'apply() must register a tool');
  return definition;
}

async function call(candidate, args) {
  return await candidate.execute(args, { signal: AbortSignal.timeout(5000) });
}

function postCreateRequest() {
  return mock.requests.find((request) => request.method === 'POST' && request.path === '/v1/tasks');
}

test('info returns daemon metadata without the token', async () => {
  const result = await call(tool, { action: 'info' });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'info');
  assert.equal(result.server, mock.url);
  assert.equal(result.info.version, '0.1.0-test');
  assert.equal(result.token_source, 'plugin-config');
  assert.equal(JSON.stringify(result).includes(TEST_TOKEN), false);

  const rendered = tool.output.render({}, result)[0];
  assert.equal(rendered.type, 'text');
  assert.deepEqual(JSON.parse(rendered.text), JSON.parse(JSON.stringify(result)));
});

test('run with argv sends structured parameters and durations', async () => {
  const result = await call(tool, {
    action: 'run',
    argv: ['npm', 'run', 'build'],
    cwd: '/srv/app',
    name: 'build',
    timeout: '2m',
    env: { NODE_ENV: 'test' },
    backend: 'pipe',
    cols: 100,
    rows: 40,
  });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'run');
  assert.equal(result.task.status, 'running');
  assert.equal(result.task.name, 'build');

  const request = postCreateRequest();
  assert.deepEqual(request.body.command, ['npm', 'run', 'build']);
  assert.equal(request.body.shell, false);
  assert.equal(request.body.cwd, '/srv/app');
  assert.equal(request.body.name, 'build');
  assert.equal(request.body.timeoutMs, 120_000);
  assert.deepEqual(request.body.env, { NODE_ENV: 'test' });
  assert.equal(request.body.backend, 'pipe');
  assert.equal(request.body.cols, 100);
  assert.equal(request.body.rows, 40);
});

test('run with command uses a shell by default', async () => {
  await call(tool, { action: 'run', command: 'npm test && npm run lint' });
  const request = postCreateRequest();
  assert.deepEqual(request.body.command, ['npm test && npm run lint']);
  assert.equal(request.body.shell, true);
  assert.equal(request.body.timeoutMs, undefined);
});

test('unit run merges unit defaults and appends args', async () => {
  const result = await call(tool, {
    action: 'units_run',
    unit: 'demo',
    args: ['extra'],
    env: { EXTRA: '2' },
    name: 'override',
  });

  assert.equal(result.ok, true);
  const request = postCreateRequest();
  assert.deepEqual(request.body.command, ['/bin/echo', 'unit', 'extra']);
  assert.equal(request.body.shell, false);
  assert.equal(request.body.cwd, '/srv/unit');
  assert.equal(request.body.name, 'override');
  assert.equal(request.body.timeoutMs, 300_000);
  assert.deepEqual(request.body.env, { UNIT_ENV: '1', EXTRA: '2' });
});

test('unit shell strings reject extra args', async () => {
  await assert.rejects(
    call(tool, { action: 'run', unit: 'shell-unit', args: ['extra'] }),
    /unit "shell-unit" uses a shell-string command/,
  );
});

test('list filters, sorts running first, and reports truncation', async () => {
  const running = await call(tool, { action: 'run', argv: ['sleep', '1'], name: 'running-1' });
  const done = await call(tool, { action: 'run', argv: ['true'], name: 'done' });
  const failed = await call(tool, { action: 'run', argv: ['false'], name: 'failed' });
  mock.finishTask(done.task.id, { status: 'exited', exitCode: 0 });
  mock.finishTask(failed.task.id, { status: 'failed', exitCode: 2 });

  const all = await call(tool, { action: 'list' });
  assert.equal(all.total, 3);
  assert.equal(all.truncated, false);
  assert.equal(all.tasks[0].id, running.task.id);
  assert.equal(all.tasks[0].status, 'running');

  const onlyFailed = await call(tool, { action: 'list', status: 'failed' });
  assert.equal(onlyFailed.total, 1);
  assert.equal(onlyFailed.tasks[0].id, failed.task.id);

  const limited = await call(tool, { action: 'list', limit: 2 });
  assert.equal(limited.tasks.length, 2);
  assert.equal(limited.total, 3);
  assert.equal(limited.truncated, true);

  const onlyRunning = await call(tool, { action: 'list', all: false });
  assert.equal(onlyRunning.total, 1);
  assert.equal(onlyRunning.tasks[0].id, running.task.id);
});

test('logs strips ANSI, reports offsets, and bounds characters', async () => {
  const created = await call(tool, { action: 'run', argv: ['echo', 'log'] });
  const id = created.task.id;
  const raw = '\u001b[31mred\u001b[0m\nline2\n';
  mock.setLog(id, raw);

  const logged = await call(tool, { action: 'logs', task_id: id, tail: 1024 });
  assert.equal(logged.text, 'red\nline2\n');
  assert.equal(logged.size, Buffer.byteLength(raw, 'utf8'));
  assert.equal(logged.offset, logged.size);
  assert.equal(logged.next_offset, logged.size);
  assert.equal(logged.has_older, false);
  assert.equal(logged.truncated, false);

  mock.setLog(id, 'x'.repeat(500));
  const truncated = await call(tool, { action: 'logs', task_id: id, max_chars: 200 });
  assert.equal(truncated.text.length, 200);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.omitted_chars, 300);

  mock.setLog(id, '0123456789');
  const fromOffset = await call(tool, { action: 'logs', task_id: id, offset: 4 });
  assert.equal(fromOffset.text, '456789');
  assert.equal(fromOffset.bytes, 6);
  assert.equal(fromOffset.next_offset, 10);
  assert.equal(fromOffset.has_older, true);
});

test('wait times out without failing', async () => {
  const created = await call(tool, { action: 'run', argv: ['sleep', '60'] });
  const started = Date.now();
  const result = await call(tool, { action: 'wait', task_id: created.task.id, timeout_ms: 80 });

  assert.equal(result.ok, true);
  assert.equal(result.timed_out, true);
  assert.equal(result.task.status, 'running');
  assert.ok(Date.now() - started >= 60);
});

test('wait observes completion and returns the exit code', async () => {
  const created = await call(tool, { action: 'run', argv: ['sleep', '1'] });
  const pending = call(tool, { action: 'wait', task_id: created.task.id, timeout_ms: 2000 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  mock.finishTask(created.task.id, { status: 'failed', exitCode: 2 });

  const result = await pending;
  assert.equal(result.timed_out, false);
  assert.equal(result.task.status, 'failed');
  assert.equal(result.task.exitCode, 2);
});

test('stop and kill send the expected signals', async () => {
  const first = await call(tool, { action: 'run', argv: ['sleep', '60'] });
  const stopped = await call(tool, { action: 'stop', task_id: first.task.id });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.task.signal, 'SIGTERM');

  const second = await call(tool, { action: 'run', argv: ['sleep', '60'] });
  const killed = await call(tool, { action: 'kill', task_id: second.task.id });
  assert.equal(killed.ok, true);
  assert.equal(killed.task.signal, 'SIGKILL');

  const signals = mock.requests.filter((request) => request.path.endsWith('/signal'));
  assert.deepEqual(signals[0].body, { signal: 'SIGTERM', escalate: true });
  assert.deepEqual(signals[1].body, { signal: 'SIGKILL', escalate: false });
});

test('ack deletes a finished task', async () => {
  const created = await call(tool, { action: 'run', argv: ['true'] });
  mock.finishTask(created.task.id, { status: 'exited', exitCode: 0 });

  const acked = await call(tool, { action: 'ack', task_id: created.task.id });
  assert.equal(acked.ok, true);
  assert.equal(acked.id, created.task.id);
  assert.equal(mock.tasks.has(created.task.id), false);

  await assert.rejects(call(tool, { action: 'status', task_id: created.task.id }), /\[not_found\]/);
});

test('update sends state and clear_fields as null', async () => {
  const created = await call(tool, { action: 'run', argv: ['sleep', '60'] });
  const id = created.task.id;

  const updated = await call(tool, {
    action: 'update',
    task_id: id,
    state: 'working',
    message: 'half',
    progress: 50,
    data: { phase: 1 },
  });
  assert.equal(updated.task.state, 'working');
  assert.equal(updated.task.message, 'half');
  assert.equal(updated.task.progress, 50);
  assert.deepEqual(updated.task.data, { phase: 1 });

  const cleared = await call(tool, {
    action: 'update',
    task_id: id,
    clear_fields: ['message', 'progress', 'data'],
  });
  assert.equal(cleared.task.state, 'working');
  assert.equal(cleared.task.message, null);
  assert.equal(cleared.task.progress, null);
  assert.equal(cleared.task.data, null);

  await assert.rejects(call(tool, { action: 'update', task_id: id }), /at least one of/);
  await assert.rejects(
    call(tool, { action: 'update', task_id: id, state: 'working', clear_fields: ['state'] }),
    /cannot both set and clear/,
  );
});

test('invalid arguments are rejected before any request', async () => {
  await assert.rejects(call(tool, { action: 'bogus' }), /action must be one of/);
  await assert.rejects(call(tool, { action: 'run' }), /requires command, argv, or unit/);
  await assert.rejects(
    call(tool, { action: 'run', command: 'echo hi', argv: ['echo', 'hi'] }),
    /either command or argv/,
  );
  await assert.rejects(
    call(tool, { action: 'run', unit: 'demo', command: 'echo hi' }),
    /cannot be combined with unit/,
  );
  await assert.rejects(
    call(tool, { action: 'run', argv: ['a'], args: ['b'] }),
    /args is only valid with unit/,
  );
  await assert.rejects(call(tool, { action: 'run', command: 'x', timeout: 'soon' }), /invalid timeout/);
  await assert.rejects(call(tool, { action: 'run', argv: ['a', 1] }), /arguments.argv\[1\] must be a string/);
  await assert.rejects(
    call(tool, { action: 'run', argv: ['a'], env: { K: 1 } }),
    /env value for K must be a string/,
  );
  await assert.rejects(call(tool, { action: 'status', task_id: '../x' }), /task_id is required/);
  await assert.rejects(call(tool, { action: 'units_get', unit: 'missing' }), /\[not_found\]/);

  assert.equal(mock.requests.length, 1, 'only units_get should reach the mock daemon');
});

test('resolveConnection reads profile, env, local token, and plugin overrides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'taskify-config-'));
  try {
    const remoteFile = join(dir, 'remote.json');
    await writeFile(
      remoteFile,
      JSON.stringify({
        defaultServer: 'remote',
        servers: { remote: { url: 'http://example.test:7420', token: 'profile-token' } },
      }),
    );

    const envToken = resolveConnection({ configFile: remoteFile }, { TASKIFY_TOKEN: 'env-token' });
    assert.equal(envToken.url, 'http://example.test:7420');
    assert.equal(envToken.token, 'env-token');
    assert.equal(envToken.serverSource, 'profile:remote');
    assert.equal(envToken.tokenSource, 'env:TASKIFY_TOKEN');

    const pluginToken = resolveConnection(
      { configFile: remoteFile, token: 'plugin-token' },
      { TASKIFY_TOKEN: 'env-token' },
    );
    assert.equal(pluginToken.token, 'plugin-token');
    assert.equal(pluginToken.tokenSource, 'plugin-config');

    const localFile = join(dir, 'local.json');
    await writeFile(
      localFile,
      JSON.stringify({
        defaultServer: 'local',
        servers: { local: { url: 'http://127.0.0.1:7420' } },
      }),
    );
    const stateDir = join(dir, 'state');
    await mkdir(stateDir);
    await writeFile(join(stateDir, 'token'), 'file-token\n');

    const fileToken = resolveConnection(
      { configFile: localFile },
      { TASKIFY_STATE_DIR: stateDir },
    );
    assert.equal(fileToken.token, 'file-token');
    assert.match(fileToken.tokenSource, /^state-token-file:/);

    assert.throws(
      () =>
        resolveConnection(
          { server: 'http://192.0.2.1:7420', configFile: localFile },
          { TASKIFY_STATE_DIR: stateDir },
        ),
      /no Taskify token/,
    );
    assert.throws(
      () => resolveConnection({ configFile: join(dir, 'missing.json') }, {}),
      /config not found/,
    );
    assert.throws(
      () => resolveConnection({ server: 'http://user:pass@127.0.0.1:7420' }, {}),
      /must not embed credentials/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid config JSON is reported without leaking contents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'taskify-bad-config-'));
  try {
    const file = join(dir, 'config.json');
    await writeFile(file, '{"servers":');
    assert.throws(() => resolveConnection({ configFile: file }, {}), (error) => {
      assert.match(error.message, /invalid Taskify client config/);
      assert.equal(error.message.includes('servers'), false);
      return true;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

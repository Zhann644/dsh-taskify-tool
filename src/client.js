/**
 * Minimal Taskify HTTP API client used by the `taskify` tool.
 *
 * It mirrors the installed Taskify 0.1.0 endpoints and intentionally does not
 * implement terminal attach, input, resize, or WebSocket streaming: an agent
 * tool should inspect output through `logs` instead.
 */
import { Buffer } from 'node:buffer';

export const TASK_ID_RE = /^(?:\d+|t_[a-z0-9]{6})$/;
export const UNIT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class TaskifyClientError extends Error {
  constructor(message, { code = 'taskify_error', status } = {}) {
    super(message);
    this.name = 'TaskifyClientError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export class TaskifyAbortError extends TaskifyClientError {
  constructor(message = 'Taskify request aborted') {
    super(message, { code: 'aborted' });
    this.name = 'TaskifyAbortError';
  }
}

function assertTaskId(id) {
  if (typeof id !== 'string' || !TASK_ID_RE.test(id)) {
    throw new TaskifyClientError(
      `invalid Taskify task id ${JSON.stringify(id)}; expected 42 or t_abcdef`,
      { code: 'bad_request' },
    );
  }
}

function assertUnitName(name) {
  if (typeof name !== 'string' || !UNIT_NAME_RE.test(name)) {
    throw new TaskifyClientError(
      `invalid Taskify unit name ${JSON.stringify(name)}; expected A-Z, a-z, 0-9, ".", "_" or "-"`,
      { code: 'bad_request' },
    );
  }
}

export class TaskifyClient {
  constructor({ url, token, requestTimeoutMs = 15_000, fetchImpl = globalThis.fetch }) {
    if (typeof url !== 'string' || url.length === 0) {
      throw new TaskifyClientError('Taskify server URL is required', { code: 'config_error' });
    }
    if (typeof token !== 'string' || token.length === 0) {
      throw new TaskifyClientError('Taskify token is required', { code: 'config_error' });
    }
    if (typeof fetchImpl !== 'function') {
      throw new TaskifyClientError('this Node.js runtime has no fetch implementation', {
        code: 'runtime_error',
      });
    }
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.requestTimeoutMs = requestTimeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async info({ signal } = {}) {
    return await this.requestJson('GET', '/v1/info', undefined, { signal });
  }

  async listUnits({ signal } = {}) {
    return await this.requestJson('GET', '/v1/units', undefined, { signal });
  }

  async getUnit(name, { signal } = {}) {
    assertUnitName(name);
    const response = await this.requestJson(
      'GET',
      `/v1/units/${encodeURIComponent(name)}`,
      undefined,
      { signal },
    );
    if (!response || typeof response !== 'object' || !response.unit) {
      throw new TaskifyClientError(`Taskify returned no unit for "${name}"`, {
        code: 'invalid_response',
      });
    }
    return response.unit;
  }

  async listTasks(query = {}, { signal } = {}) {
    const params = new URLSearchParams();
    if (query.all === true) params.set('all', '1');
    if (typeof query.status === 'string' && query.status.length > 0) {
      params.set('status', query.status);
    }
    if (typeof query.updatedSince === 'string' && query.updatedSince.length > 0) {
      params.set('updatedSince', query.updatedSince);
    }
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    const response = await this.requestJson('GET', `/v1/tasks${suffix}`, undefined, { signal });
    if (!response || typeof response !== 'object' || !Array.isArray(response.tasks)) {
      throw new TaskifyClientError('Taskify returned an invalid task list', {
        code: 'invalid_response',
      });
    }
    return response.tasks;
  }

  async createTask(request, { signal } = {}) {
    return await this.requestJson('POST', '/v1/tasks', request, { signal });
  }

  async getTask(id, { signal } = {}) {
    assertTaskId(id);
    return await this.requestJson('GET', `/v1/tasks/${encodeURIComponent(id)}`, undefined, {
      signal,
    });
  }

  async updateState(id, update, { signal } = {}) {
    assertTaskId(id);
    return await this.requestJson(
      'POST',
      `/v1/tasks/${encodeURIComponent(id)}/state`,
      update,
      { signal },
    );
  }

  async signalTask(id, signalName, escalate, { signal } = {}) {
    assertTaskId(id);
    return await this.requestJson(
      'POST',
      `/v1/tasks/${encodeURIComponent(id)}/signal`,
      { signal: signalName, escalate },
      { signal },
    );
  }

  async ackTask(id, { signal } = {}) {
    assertTaskId(id);
    return await this.requestJson(
      'POST',
      `/v1/tasks/${encodeURIComponent(id)}/ack`,
      undefined,
      { signal },
    );
  }

  /**
   * Read logs. With `offset`, the daemon returns everything from that byte
   * offset to EOF; without it, the last `tail` bytes are returned.
   */
  async getLogs(id, { tail = 65_536, offset, signal } = {}) {
    assertTaskId(id);
    const params = new URLSearchParams();
    if (tail !== undefined) params.set('tail', String(tail));
    if (offset !== undefined) params.set('offset', String(offset));
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    const response = await this.request(
      'GET',
      `/v1/tasks/${encodeURIComponent(id)}/logs${suffix}`,
      undefined,
      { signal },
    );
    const data = Buffer.from(await response.arrayBuffer());
    return {
      data,
      offset: Number(response.headers.get('x-taskify-offset') ?? 0),
      size: Number(response.headers.get('x-taskify-size') ?? 0),
    };
  }

  async requestJson(method, path, body, { signal } = {}) {
    const response = await this.request(method, path, body, { signal });
    const text = await response.text();
    if (text.length === 0) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new TaskifyClientError(`Taskify returned non-JSON data for ${method} ${path}`, {
        code: 'invalid_response',
      });
    }
  }

  async request(method, path, body, { signal } = {}) {
    let response;
    try {
      response = await this.fetchImpl(`${this.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: this.#signal(signal),
      });
    } catch (error) {
      throw this.#requestError(error, signal);
    }

    if (!response.ok) {
      throw await this.#apiError(response);
    }
    return response;
  }

  #signal(callerSignal) {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  }

  #requestError(error, callerSignal) {
    if (callerSignal?.aborted) {
      return new TaskifyAbortError();
    }
    if (error?.name === 'TimeoutError') {
      return new TaskifyClientError(
        `request to ${this.url} timed out after ${this.requestTimeoutMs}ms`,
        { code: 'timeout' },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return new TaskifyClientError(`cannot reach Taskify daemon at ${this.url}: ${message}`, {
      code: 'connection_error',
    });
  }

  async #apiError(response) {
    let code = `http_${response.status}`;
    let message = `${response.status} ${response.statusText}`.trim();
    try {
      const body = await response.json();
      if (typeof body?.error?.code === 'string' && body.error.code.length > 0) {
        code = body.error.code;
      }
      if (typeof body?.error?.message === 'string' && body.error.message.length > 0) {
        message = body.error.message;
      }
    } catch {
      // Keep the status line when the body is not the Taskify error envelope.
    }
    return new TaskifyClientError(`Taskify API ${response.status} (${code}): ${message}`, {
      code,
      status: response.status,
    });
  }
}

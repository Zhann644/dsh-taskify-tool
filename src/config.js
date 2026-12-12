/**
 * Taskify connection resolution.
 *
 * The tool deliberately reuses the normal Taskify client configuration
 * (`$XDG_CONFIG_HOME/taskify/config.json`) and its environment overrides
 * (`TASKIFY_SERVER`, `TASKIFY_TOKEN`). Environment variables are read when a
 * call is made, so a daemon restart or a different profile does not require a
 * plugin reload.
 *
 * A token is never written, logged, or returned by the tool. The returned
 * object is internal to the call; only `url`, `serverSource`, and
 * `tokenSource` are exposed in the `info` action.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_URL = 'http://127.0.0.1:7420';

export class TaskifyConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TaskifyConfigError';
    this.code = 'config_error';
  }
}

function envValue(env, key) {
  const value = env?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function xdgConfigHome(env) {
  return envValue(env, 'XDG_CONFIG_HOME') ?? join(homedir(), '.config');
}

function xdgStateHome(env) {
  return envValue(env, 'XDG_STATE_HOME') ?? join(homedir(), '.local', 'state');
}

export function defaultConfigFile(env = process.env) {
  return join(xdgConfigHome(env), 'taskify', 'config.json');
}

export function defaultStateDir(env = process.env) {
  return envValue(env, 'TASKIFY_STATE_DIR') ?? join(xdgStateHome(env), 'taskify');
}

function expandHome(value) {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return value;
}

function fallbackConfig() {
  return {
    defaultServer: 'local',
    servers: { local: { url: DEFAULT_URL } },
    file: null,
    exists: false,
  };
}

/**
 * Read the same client config the Taskify CLI uses.
 *
 * Invalid JSON is an explicit error: silently falling back to localhost would
 * hide a broken token/profile setup and produce a confusing connection error.
 */
export function loadCliConfig(file, { required = false } = {}) {
  if (!existsSync(file)) {
    if (required) {
      throw new TaskifyConfigError(`Taskify client config not found: ${file}`);
    }
    return fallbackConfig();
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new TaskifyConfigError(`invalid Taskify client config: ${file}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TaskifyConfigError(`invalid Taskify client config: ${file}`);
  }

  const servers = {};
  if (parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)) {
    for (const [name, profile] of Object.entries(parsed.servers)) {
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
      if (typeof profile.url !== 'string' || profile.url.trim().length === 0) continue;
      servers[name] = {
        url: profile.url,
        ...(typeof profile.token === 'string' && profile.token.length > 0
          ? { token: profile.token }
          : {}),
      };
    }
  }

  const defaultServer =
    typeof parsed.defaultServer === 'string' && parsed.defaultServer.length > 0
      ? parsed.defaultServer
      : 'local';

  return {
    defaultServer,
    servers: Object.keys(servers).length > 0 ? servers : fallbackConfig().servers,
    file,
    exists: true,
  };
}

export function normalizeUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TaskifyConfigError(`invalid Taskify server URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TaskifyConfigError(`unsupported Taskify server URL protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new TaskifyConfigError(
      'Taskify server URLs must not embed credentials; use TASKIFY_TOKEN or the CLI config',
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function isLoopback(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

function readLocalToken(env) {
  const file = join(defaultStateDir(env), 'token');
  try {
    const token = readFileSync(file, 'utf8').trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * Resolve which daemon and admin token one tool call should use.
 *
 * Server precedence: plugin config.server > TASKIFY_SERVER > CLI defaultServer.
 * Token precedence: plugin config.token > TASKIFY_TOKEN > CLI profile token >
 * local daemon token file (loopback URLs only).
 */
export function resolveConnection(config = {}, env = process.env) {
  const explicitConfigPath =
    typeof config.configFile === 'string' && config.configFile.trim().length > 0
      ? expandHome(config.configFile.trim())
      : envValue(env, 'TASKIFY_CONFIG');
  const configFile = explicitConfigPath ?? defaultConfigFile(env);
  const cli = loadCliConfig(configFile, { required: Boolean(explicitConfigPath) });

  const configuredServer =
    typeof config.server === 'string' && config.server.trim().length > 0
      ? config.server.trim()
      : undefined;
  const selector = configuredServer ?? envValue(env, 'TASKIFY_SERVER') ?? cli.defaultServer ?? 'local';

  let url;
  let profileToken;
  let serverSource;
  if (/^https?:\/\//i.test(selector)) {
    url = normalizeUrl(selector);
    serverSource = 'url';
  } else {
    const profile = cli.servers[selector];
    if (!profile) {
      const names = Object.keys(cli.servers).join(', ');
      throw new TaskifyConfigError(
        `unknown Taskify server profile "${selector}" (available: ${names || 'none'})`,
      );
    }
    url = normalizeUrl(profile.url);
    profileToken = profile.token;
    serverSource = `profile:${selector}`;
  }

  const configToken =
    typeof config.token === 'string' && config.token.trim().length > 0
      ? config.token.trim()
      : undefined;
  const envToken = envValue(env, 'TASKIFY_TOKEN');

  let token;
  let tokenSource;
  if (configToken) {
    token = configToken;
    tokenSource = 'plugin-config';
  } else if (envToken) {
    token = envToken;
    tokenSource = 'env:TASKIFY_TOKEN';
  } else if (profileToken) {
    token = profileToken;
    tokenSource = `cli-config:${configFile}`;
  } else if (isLoopback(url)) {
    const local = readLocalToken(env);
    if (local) {
      token = local;
      tokenSource = `state-token-file:${join(defaultStateDir(env), 'token')}`;
    }
  }

  if (!token) {
    throw new TaskifyConfigError(
      `no Taskify token for ${url}; set TASKIFY_TOKEN, configure a token for the plugin ` +
        'row, or run "taskify token --save" on the daemon host',
    );
  }

  return { url, token, serverSource, tokenSource, configFile };
}

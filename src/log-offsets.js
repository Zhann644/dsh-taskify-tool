/**
 * Shared Taskify CLI incremental-log offsets.
 *
 * This intentionally mirrors `src/client/log-offsets.ts` from Taskify so the
 * CLI and this tool advance the same cursor:
 * - file: `log-offsets.json` next to the resolved Taskify client config
 *   (default `~/.config/taskify/log-offsets.json`, respecting XDG_CONFIG_HOME);
 * - key: `encodeURIComponent(serverUrlWithoutTrailingSlash) + "#" + taskId`;
 * - file mode: 0600, parent directory 0700, atomic rename;
 * - corrupt or invalid entries are ignored.
 *
 * `configFile` here is the resolved Taskify client config path from
 * `resolveConnection()`, so the default path is exactly the CLI's
 * `~/.config/taskify/config.json` directory.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const VERSION = 1;

export function logOffsetsFile(configFile) {
  return join(dirname(configFile), 'log-offsets.json');
}

export function logOffsetKey(serverUrl, taskId) {
  return `${encodeURIComponent(String(serverUrl).replace(/\/+$/, ''))}#${taskId}`;
}

function readOffsets(file) {
  if (!existsSync(file)) return { version: VERSION, offsets: {} };

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.offsets || typeof parsed.offsets !== 'object') {
      return { version: VERSION, offsets: {} };
    }
    const offsets = {};
    for (const [key, value] of Object.entries(parsed.offsets)) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        offsets[key] = value;
      }
    }
    return { version: VERSION, offsets };
  } catch {
    return { version: VERSION, offsets: {} };
  }
}

function writeOffsets(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Match the CLI: a chmod failure should not discard a successfully written file.
  }
}

export function getLogOffset(configFile, serverUrl, taskId) {
  const file = logOffsetsFile(configFile);
  return readOffsets(file).offsets[logOffsetKey(serverUrl, taskId)];
}

export function setLogOffset(configFile, serverUrl, taskId, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) return;
  const file = logOffsetsFile(configFile);
  const data = readOffsets(file);
  const key = logOffsetKey(serverUrl, taskId);
  if (data.offsets[key] === offset) return;
  data.offsets[key] = offset;
  writeOffsets(file, data);
}

export function clearLogOffset(configFile, serverUrl, taskId) {
  const file = logOffsetsFile(configFile);
  const data = readOffsets(file);
  const key = logOffsetKey(serverUrl, taskId);
  if (!(key in data.offsets)) return;
  delete data.offsets[key];
  writeOffsets(file, data);
}

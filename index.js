/**
 * Host entry for `dsh-taskify-tool`.
 *
 * Registers one `taskify` tool. Everything else (connection resolution, HTTP
 * calls, validation) lives in `src/` and has no dependency on DSH packages.
 */
import { createTaskifyTool } from './src/tool.js';

export const name = 'dsh-taskify-tool';

export const inject = ['tools'];

export function apply(ctx, config = {}) {
  const definition = createTaskifyTool(config);
  ctx.effect(() => ctx.tools.register(definition));
}

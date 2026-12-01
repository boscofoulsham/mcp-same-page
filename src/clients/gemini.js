// Gemini CLI
// Docs: https://geminicli.com/docs/tools/mcp-server/
//       https://geminicli.com/docs/reference/configuration/
//   - user scope:    ~/.gemini/settings.json
//   - project scope: .gemini/settings.json
//   - "mcpServers": { name: { command, args, env, cwd } } for stdio
//                   { httpUrl, headers } for Streamable HTTP
//                   { url, headers }     for SSE
//   - other keys (timeout, trust, includeTools, excludeTools, description...) are kept via `native`
//   - string values in settings.json expand $VAR, ${VAR} and ${VAR:-default} per the
//     configuration reference; the MCP page only mentions expansion in `env`
//   - settings.json holds many unrelated settings: only mcpServers.<name> entries are edited
import path from 'node:path';
import { renderValue, canonValue, pick, rest, exists } from './common.js';
import { compact } from '../model.js';

const KEYS = ['command', 'args', 'env', 'cwd', 'url', 'httpUrl', 'headers'];

export default {
  id: 'gemini',
  name: 'Gemini CLI',
  docs: 'https://geminicli.com/docs/tools/mcp-server/',
  format: 'json',
  container: ['mcpServers'],
  refStyle: 'posix',
  transports: ['stdio', 'http', 'sse'],
  paths: {
    project: (ctx) => path.join(ctx.projectDir, '.gemini', 'settings.json'),
    user: (ctx) => path.join(ctx.home, '.gemini', 'settings.json'),
  },
  detect: (ctx) => exists(path.join(ctx.home, '.gemini')),

  toNative(s, ctx) {
    const r = (v, f) => renderValue(v, 'posix', ctx, f);
    if (s.type === 'stdio') {
      return compact({ command: r(s.command, 'command'), args: r(s.args, 'args'), env: r(s.env, 'env'), cwd: r(s.cwd, 'cwd'), ...s.native });
    }
    const urlKey = s.type === 'http' ? 'httpUrl' : 'url';
    return compact({ [urlKey]: r(s.url, 'url'), headers: r(s.headers, 'headers'), ...s.native });
  },

  fromNative(n) {
    const p = canonValue(pick(n, KEYS), 'gemini');
    const c = {};
    // precedence per the docs: httpUrl, then url, then command
    if (p.httpUrl) Object.assign(c, { type: 'http', url: p.httpUrl, headers: p.headers });
    else if (p.url) Object.assign(c, { type: 'sse', url: p.url, headers: p.headers });
    else Object.assign(c, { type: 'stdio', command: p.command, args: p.args, env: p.env, cwd: p.cwd });
    return { ...compact(c), native: rest(n, KEYS) };
  },

  // Gemini has no per-server "enabled" flag, so a disabled server is removed.
};

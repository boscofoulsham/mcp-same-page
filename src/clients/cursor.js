// Cursor
// Docs: https://cursor.com/docs/mcp
//   - project scope: .cursor/mcp.json
//   - user scope:    ~/.cursor/mcp.json
//   - "mcpServers": { name: { type: "stdio", command, args, env, envFile } }
//                   { name: { url, headers } } for remote (HTTP or SSE, detected by Cursor)
//   - interpolation: ${env:NAME} in command, args, env, url and headers
//     (no default-value syntax, so ${NAME:-x} is resolved at write time in user scope)
import path from 'node:path';
import { renderValue, canonValue, pick, rest, exists, warnDropped } from './common.js';
import { compact } from '../model.js';

const KEYS = ['type', 'command', 'args', 'env', 'url', 'headers'];

export default {
  id: 'cursor',
  name: 'Cursor',
  docs: 'https://cursor.com/docs/mcp',
  format: 'json',
  container: ['mcpServers'],
  refStyle: 'vscode',
  transports: ['stdio', 'http', 'sse'],
  paths: {
    project: (ctx) => path.join(ctx.projectDir, '.cursor', 'mcp.json'),
    user: (ctx) => path.join(ctx.home, '.cursor', 'mcp.json'),
  },
  detect: (ctx) => exists(path.join(ctx.home, '.cursor')),

  toNative(s, ctx) {
    warnDropped(s, ['cwd'], 'Cursor', ctx);
    const r = (v, f) => renderValue(v, 'vscode', ctx, f);
    if (s.type === 'stdio') {
      return compact({ type: 'stdio', command: r(s.command, 'command'), args: r(s.args, 'args'), env: r(s.env, 'env'), ...s.native });
    }
    // Cursor picks HTTP or SSE itself from the URL; its docs show remote entries without "type".
    return compact({ url: r(s.url, 'url'), headers: r(s.headers, 'headers'), ...s.native });
  },

  fromNative(n) {
    const c = canonValue(pick(n, KEYS), 'vscode');
    if (!c.type) c.type = c.command ? 'stdio' : 'http';
    const native = rest(n, KEYS);
    // keep an explicit remote "type" as written, so a round trip doesn't drop it
    if (n.url && n.type) native.type = n.type;
    if (c.type === 'streamableHttp' || c.type === 'streamable-http') c.type = 'http';
    return { ...c, native };
  },
};

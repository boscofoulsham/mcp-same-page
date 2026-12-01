// Claude Code
// Docs: https://code.claude.com/docs/en/mcp
//   - project scope: .mcp.json in the project root, top-level "mcpServers"
//   - user scope:    ~/.claude.json, top-level "mcpServers"
//     (local scope lives at projects["<path>"].mcpServers in the same file; not managed here)
//   - stdio: { type: "stdio", command, args, env }  (no type also means stdio)
//   - remote: { type: "http" | "sse", url, headers }  (SSE is deprecated upstream)
//   - ${VAR} and ${VAR:-default} expand in command, args, env, url and headers.
import path from 'node:path';
import { renderValue, canonValue, pick, rest, exists, warnDropped } from './common.js';
import { compact } from '../model.js';

const KEYS = ['type', 'command', 'args', 'env', 'url', 'headers'];

export default {
  id: 'claude-code',
  name: 'Claude Code',
  docs: 'https://code.claude.com/docs/en/mcp',
  format: 'json',
  container: ['mcpServers'],
  refStyle: 'posix',
  transports: ['stdio', 'http', 'sse'],
  paths: {
    project: (ctx) => path.join(ctx.projectDir, '.mcp.json'),
    user: (ctx) => path.join(ctx.home, '.claude.json'),
  },
  detect: (ctx) => exists(path.join(ctx.home, '.claude.json')) || exists(path.join(ctx.home, '.claude')),

  // the docs say an entry without "type" is stdio, so don't rewrite it just to add one
  normalizeCurrent: (n) => (n && n.command && n.type === undefined ? { type: 'stdio', ...n } : n),

  toNative(s, ctx) {
    warnDropped(s, ['cwd'], 'Claude Code', ctx);
    const r = (v, f) => renderValue(v, 'posix', ctx, f);
    if (s.type === 'stdio') {
      return compact({ type: 'stdio', command: r(s.command, 'command'), args: r(s.args, 'args'), env: r(s.env, 'env'), ...s.native });
    }
    return compact({ type: s.type, url: r(s.url, 'url'), headers: r(s.headers, 'headers'), ...s.native });
  },

  fromNative(n) {
    const c = canonValue(pick(n, KEYS), 'posix');
    if (c.type === 'streamable-http') c.type = 'http';
    return { ...c, native: rest(n, KEYS) };
  },
};

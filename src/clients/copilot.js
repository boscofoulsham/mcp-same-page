// GitHub Copilot (CLI and VS Code's Copilot harness), user configuration
// Docs: https://code.visualstudio.com/docs/copilot/reference/mcp-configuration
//   ("Portable configuration")
//   - user file: $COPILOT_HOME/mcp-config.json, or ~/.copilot/mcp-config.json
//   - shared workspace file is .mcp.json at the workspace root, the same file
//     the claude-code writer manages, so this writer is user scope only
//   - "mcpServers": { name: { type: "stdio", command, args, env, cwd, tools } }
//                   { name: { type: "http" | "sse", url, headers, tools } }
//   - tools: ["*"] makes every tool available; mcp-same-page writes that unless you override it
//   - ${NAME} / ${NAME:-default} work in command, args, env and header values
import path from 'node:path';
import { renderValue, canonValue, pick, rest, exists } from './common.js';
import { compact } from '../model.js';

const KEYS = ['type', 'command', 'args', 'env', 'cwd', 'url', 'headers'];

function copilotHome(ctx) {
  return ctx.env.COPILOT_HOME || path.join(ctx.home, '.copilot');
}

export default {
  id: 'copilot',
  name: 'GitHub Copilot',
  docs: 'https://code.visualstudio.com/docs/copilot/reference/mcp-configuration',
  format: 'json',
  container: ['mcpServers'],
  refStyle: 'posix',
  transports: ['stdio', 'http', 'sse'],
  paths: {
    project: null,
    user: (ctx) => path.join(copilotHome(ctx), 'mcp-config.json'),
  },
  detect: (ctx) => exists(copilotHome(ctx)),

  toNative(s, ctx) {
    const r = (v, f) => renderValue(v, 'posix', ctx, f);
    const tools = ['*'];
    if (s.type === 'stdio') {
      return compact({ type: 'stdio', command: r(s.command, 'command'), args: r(s.args, 'args'), env: r(s.env, 'env'), cwd: r(s.cwd, 'cwd'), tools, ...s.native });
    }
    // references are documented for header values, not the URL
    return compact({ type: s.type, url: renderValue(s.url, 'none', ctx, 'url'), headers: r(s.headers, 'headers'), tools, ...s.native });
  },

  fromNative(n) {
    const c = canonValue(pick(n, KEYS), 'posix');
    if (!c.type) c.type = c.command ? 'stdio' : 'http';
    if (c.type === 'local') c.type = 'stdio';
    const native = rest(n, KEYS);
    if (Array.isArray(native.tools) && native.tools.length === 1 && native.tools[0] === '*') delete native.tools;
    return { ...c, native };
  },
};

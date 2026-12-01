// VS Code (editor-managed MCP configuration)
// Docs: https://code.visualstudio.com/docs/copilot/reference/mcp-configuration
//   - workspace file: .vscode/mcp.json with a top-level "servers" object (not "mcpServers")
//     plus optional "inputs" and "sandbox", which are left alone
//   - stdio: { type: "stdio", command, args, env, cwd, envFile }
//   - remote: { type: "http" | "sse", url, headers }
//   - variables: ${env:NAME}, ${input:id}, ${workspaceFolder}
//   - The user-profile mcp.json lives in the active profile folder, so mcp-same-page
//     only writes the workspace file. VS Code's docs mark this format as the
//     "Local harness" format and point new setups at .mcp.json (see the
//     claude-code writer) and ~/.copilot/mcp-config.json (see copilot.js).
import path from 'node:path';
import { renderValue, canonValue, pick, rest, exists } from './common.js';
import { compact } from '../model.js';

const KEYS = ['type', 'command', 'args', 'env', 'cwd', 'url', 'headers'];

export default {
  id: 'vscode',
  name: 'VS Code',
  docs: 'https://code.visualstudio.com/docs/copilot/reference/mcp-configuration',
  format: 'json',
  container: ['servers'],
  refStyle: 'vscode',
  transports: ['stdio', 'http', 'sse'],
  paths: {
    project: (ctx) => path.join(ctx.projectDir, '.vscode', 'mcp.json'),
    user: null,
  },
  detect: (ctx) =>
    exists(path.join(ctx.projectDir, '.vscode')) ||
    exists(path.join(ctx.home, '.vscode')) ||
    exists(path.join(ctx.home, 'Library', 'Application Support', 'Code')) ||
    exists(path.join(ctx.home, '.config', 'Code')),

  toNative(s, ctx) {
    const r = (v, f) => renderValue(v, 'vscode', ctx, f);
    if (s.type === 'stdio') {
      return compact({ type: 'stdio', command: r(s.command, 'command'), args: r(s.args, 'args'), env: r(s.env, 'env'), cwd: r(s.cwd, 'cwd'), ...s.native });
    }
    return compact({ type: s.type, url: r(s.url, 'url'), headers: r(s.headers, 'headers'), ...s.native });
  },

  fromNative(n) {
    const c = canonValue(pick(n, KEYS), 'vscode');
    if (!c.type) c.type = c.command ? 'stdio' : 'http';
    return { ...c, native: rest(n, KEYS) };
  },
};

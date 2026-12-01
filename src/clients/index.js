import claudeCode from './claude-code.js';
import claudeDesktop from './claude-desktop.js';
import codex from './codex.js';
import gemini from './gemini.js';
import cursor from './cursor.js';
import vscode from './vscode.js';
import copilot from './copilot.js';
import opencode from './opencode.js';
import zed from './zed.js';

codex.canDisable = true;
opencode.canDisable = true;

export const CLIENTS = [claudeCode, claudeDesktop, codex, gemini, cursor, vscode, copilot, opencode, zed];

/** Clients whose current config format we could not confirm from official docs. */
export const PLANNED = [
  {
    id: 'windsurf',
    reason:
      "docs.windsurf.com now redirects to Devin Desktop docs (.devin/mcp_config.json); the old ~/.codeium/windsurf/mcp_config.json format isn't documented any more",
  },
];

export function getClient(id) {
  return CLIENTS.find((c) => c.id === id);
}

export function parseClientList(str) {
  const ids = String(str)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!getClient(id)) {
      const planned = PLANNED.find((p) => p.id === id);
      throw new Error(
        planned
          ? `${id} is not supported yet: ${planned.reason}`
          : `unknown client "${id}". Supported: ${CLIENTS.map((c) => c.id).join(', ')}`
      );
    }
  }
  return ids;
}

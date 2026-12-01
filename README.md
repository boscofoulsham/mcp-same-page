# mcp-sync

Write your MCP servers once in `mcp.yml`, then run `npx mcp-sync` to put them in every agent client you use, each in that client's own format.

## Why

Every client keeps MCP servers in a different file with a different shape: `mcpServers` in `.mcp.json`, `[mcp_servers.x]` tables in Codex's `config.toml`, `servers` in `.vscode/mcp.json`, `mcp.servers` in opencode, `context_servers` in Zed. Env var syntax differs too (`${VAR}`, `${env:VAR}`, `{env:VAR}`, or nothing). Adding one server means editing five files by hand.

People keep running into this. There's an open proposal for a standard MCP config schema because each host does its own thing ([modelcontextprotocol#292](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/292)). Codex users want MCP and plugin setup they can commit to a repo and reproduce on other machines ([openai/codex#18115](https://github.com/openai/codex/issues/18115)). And a single bad `mcp_servers` entry is enough to stop Codex Desktop starting threads ([openai/codex#40715](https://github.com/openai/codex/issues/40715), 81 👍).

## Demo

<!-- demo.gif: record with vhs demo.tape -->

Real output from a project that already had a Cursor config, on a machine with Claude Code, Codex and Gemini CLI installed:

```console
$ npx mcp-sync import --from cursor
Imported 2 servers from .cursor/mcp.json into mcp.yml (project scope).

Clients: cursor, claude-code, codex, gemini. Next: `npx mcp-sync` to preview the changes.

$ cat mcp.yml
# MCP servers, defined once. Run `npx mcp-sync` to see the changes for each client,
# then `npx mcp-sync --yes` to write them.
# Imported from .cursor/mcp.json
# Reference secrets as ${ENV_VAR}; never paste tokens into this file.

scope: project
clients: [ cursor, claude-code, codex, gemini ]
servers:
  github:
    url: https://api.githubcopilot.com/mcp/
    headers:
      Authorization: Bearer ${GITHUB_TOKEN}
  playwright:
    command: npx
    args: [ -y, "@playwright/mcp@latest" ]

$ npx mcp-sync --only codex,gemini
mcp.yml · 2 servers · project scope

create   codex   .codex/config.toml     +github +playwright
create   gemini  .gemini/settings.json  +github +playwright

--- .codex/config.toml (Codex) new file
@@ -0,0 +1,7 @@
+[mcp_servers.github]
+url = "https://api.githubcopilot.com/mcp/"
+bearer_token_env_var = "GITHUB_TOKEN"
+
+[mcp_servers.playwright]
+command = "npx"
+args = [ "-y", "@playwright/mcp@latest" ]

--- .gemini/settings.json (Gemini CLI) new file
@@ -0,0 +1,17 @@
+{
+  "mcpServers": {
+    "github": {
+      "httpUrl": "https://api.githubcopilot.com/mcp/",
+      "headers": {
+        "Authorization": "Bearer ${GITHUB_TOKEN}"
+      }
+    },
...
Dry run: nothing written. Run `npx mcp-sync --yes` to write 2 files.

$ npx mcp-sync --yes
...
wrote .mcp.json
wrote .codex/config.toml
wrote .gemini/settings.json
Backups in ~/.mcp-sync/backups/2026-12-01T13-18-56-290Z (undo with `npx mcp-sync restore --yes`).

$ npx mcp-sync status
mcp.yml · 2 servers · project scope

ok       cursor       .cursor/mcp.json       in sync (2 servers)
ok       claude-code  .mcp.json              in sync (2 servers)
ok       codex        .codex/config.toml     in sync (2 servers)
ok       gemini       .gemini/settings.json  in sync (2 servers)

Everything is in sync.
```

Note the same `${GITHUB_TOKEN}` came out as `bearer_token_env_var` for Codex and stayed `${GITHUB_TOKEN}` for Gemini, while Cursor had it as `${env:GITHUB_TOKEN}`.

## Quickstart

Needs Node 18 or newer.

```sh
cd your-project
npx mcp-sync import --from claude-code   # or cursor, codex, gemini, vscode, ...
npx mcp-sync                             # dry run: per-client diff, writes nothing
npx mcp-sync --yes                       # write it
```

No existing config? Create `mcp.yml` by hand:

```yaml
servers:
  github:
    url: https://api.githubcopilot.com/mcp/
    headers:
      Authorization: Bearer ${GITHUB_TOKEN}
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
```

For your user-level (global) configs instead of one project, add `--user`. That reads `~/.config/mcp-sync/mcp.yml` and writes files such as `~/.claude.json`, `~/.codex/config.toml` and Claude Desktop's config.

## Commands

| Command | What it does |
| --- | --- |
| `npx mcp-sync` | Dry run. Shows each client's status and a diff of every file it would change. |
| `npx mcp-sync --yes` | Writes the changes. Every file is backed up first. |
| `npx mcp-sync status` | One line per client. Exits 1 if anything is out of sync, so it works in CI. |
| `npx mcp-sync import --from <client>` | Builds `mcp.yml` from a client's existing config. Doesn't touch the source file. |
| `npx mcp-sync clients` | Supported clients, their file paths, and which ones are installed. |
| `npx mcp-sync restore [--yes]` | Puts back the files from the last write. |

Options: `--only codex,cursor`, `--user`, `--scope project|user`, `--config <file>`, `--prune` (also remove servers that aren't in `mcp.yml`), `--allow-secrets`, `--no-color`.

## mcp.yml

```yaml
scope: project            # or user. Default: project (user for ~/.config/mcp-sync/mcp.yml)
clients: [claude-code, codex, cursor, gemini]   # optional. Default: clients installed on this machine
servers:
  docs:
    command: npx                        # stdio server
    args: ["-y", "@upstash/context7-mcp"]
    env:
      CONTEXT7_API_KEY: ${CONTEXT7_API_KEY}
    overrides:
      codex:
        native: { startup_timeout_sec: 30 }   # copied as-is into Codex's table
      gemini:
        native: { trust: true }
      cursor: false                     # never write this one to Cursor
  sentry:
    url: https://mcp.sentry.dev/sse     # remote server
    type: sse                           # http (default) or sse
    clients: [claude-code, cursor]      # optional: only these clients get it
    enabled: true                       # false: Codex/opencode get a disabled entry, others drop it
```

An override can change any field for one client (`env`, `args`, `url`...). `native` holds client-only keys that mcp-sync doesn't model, like Gemini's `trust` or Codex's `tool_timeout_sec`. Import puts those there for you, so a round trip doesn't lose them.

## Supported clients

| id | Project file | User file | Transports | Env refs written as |
| --- | --- | --- | --- | --- |
| `claude-code` | `.mcp.json` | `~/.claude.json` | stdio, http, sse | `${VAR}` |
| `claude-desktop` | – | `claude_desktop_config.json` | stdio | value from your env |
| `codex` | `.codex/config.toml` | `~/.codex/config.toml` | stdio, http | `env_vars`, `bearer_token_env_var`, `env_http_headers` |
| `gemini` | `.gemini/settings.json` | `~/.gemini/settings.json` | stdio, http (`httpUrl`), sse (`url`) | `${VAR}` |
| `cursor` | `.cursor/mcp.json` | `~/.cursor/mcp.json` | stdio, http/sse | `${env:VAR}` |
| `vscode` | `.vscode/mcp.json` | – | stdio, http, sse | `${env:VAR}` |
| `copilot` | – | `~/.copilot/mcp-config.json` | stdio, http, sse | `${VAR}` |
| `opencode` | `opencode.json(c)` | `~/.config/opencode/opencode.json` | stdio, http | `{env:VAR}` |
| `zed` | – | `~/.config/zed/settings.json` | stdio, http | value from your env |

Each writer cites the official doc it follows in a comment at the top of its file in `src/clients/`. Formats were checked against those docs in December 2026.

## How it works

1. Reads `mcp.yml` and works out the server list for each client (applying `clients:` and `overrides`).
2. Converts each server to the client's shape, translating `${VAR}` into whatever that client understands. If a client can't express a reference, mcp-sync puts in the value from your environment, but only for user-level files.
3. Reads the client's current file and compares server by server.
4. Edits only the server entries it manages. JSON and JSONC files are edited in place with [jsonc-parser](https://github.com/microsoft/node-jsonc-parser), so comments and other settings stay. For Codex's `config.toml` it swaps out just the `[mcp_servers.<name>]` tables, then re-parses the file and refuses to write if anything else changed.
5. Servers in a client file that aren't in `mcp.yml` are left alone unless you pass `--prune`.
6. Before writing, each file is copied to `~/.mcp-sync/backups/<timestamp>/`, then replaced with an atomic rename that keeps its permissions.

## Secrets

- `mcp.yml` and project files get committed, so use `${VAR}` references for tokens.
- If a value in `mcp.yml` looks like a secret (known token prefixes, `Bearer <literal>`, secret-ish key names with literal values, long random strings), project-scope writes are refused until you replace it or pass `--allow-secrets`. User-scope writes go ahead with a warning.
- `import` swaps literal secrets for `${VAR}` references and prints the variable names to export (never the values). `--keep-secrets` turns that off.
- Diffs mask literal secrets and any values pulled from your environment.

## Limits

- **Windsurf isn't supported.** docs.windsurf.com now redirects to Devin Desktop docs (`.devin/mcp_config.json`), and the old `~/.codeium/windsurf/mcp_config.json` format isn't documented any more, so there's no confirmed format to write.
- **Zed** gets user-level settings only. Its docs don't say `context_servers` works in `.zed/settings.json`. SSE isn't written for Zed because its docs only describe HTTP.
- **VS Code** gets `.vscode/mcp.json` only. The user-level `mcp.json` lives in your active profile folder, which mcp-sync doesn't try to guess. VS Code's docs now call this format the "Local harness" format and point new setups at `.mcp.json` (written for `claude-code`) and `~/.copilot/mcp-config.json` (`copilot`).
- **Claude Code** local scope (`projects["<path>"].mcpServers` in `~/.claude.json`) isn't managed, only project (`.mcp.json`) and user scope. If Claude Code is running it may rewrite `~/.claude.json` too; run mcp-sync when it's idle.
- **Claude Desktop and Zed** have no documented `${VAR}` expansion, so mcp-sync writes the real value from your environment into their (user-level) config. GUI apps on macOS also don't see your shell's env vars, so `${VAR}` references in other clients may need the variable set where the app is launched.
- **Codex** has no SSE transport and no interpolation. A reference that doesn't fit `env_vars`, `bearer_token_env_var` or `env_http_headers` (like `GH: ${GITHUB_TOKEN}`, renamed) is resolved in user scope and skipped in project scope. Project `.codex/config.toml` is only loaded for trusted projects. Servers defined inline (`[mcp_servers] x = {...}`) are refused rather than rewritten.
- **opencode** gets the current `mcp.servers` shape. Older `mcp.<name>` entries are read and moved over when mcp-sync rewrites them.
- **Cursor and VS Code** predefined variables like `${workspaceFolder}` are passed through to those two clients. Other clients see them as ordinary env vars.
- Gemini's bare `$VAR` is rewritten as `${VAR}` (same meaning) the first time mcp-sync writes that server.
- Inserting a server can reflow the line it's inserted after, if that line was a one-line JSON object. The diff shows it.
- Secret detection is a heuristic. It can miss things and flag things that aren't secrets.
- OAuth client settings and other auth blocks aren't modelled. Put them under `overrides.<client>.native`.

## Related

[Ruler](https://github.com/intellectronica/ruler) syncs agent rules files and can also push MCP servers from `ruler.toml` into project-level agent configs. mcp-sync only does MCP config, and adds user-level files, importing from an existing client, per-client env var translation, secret checks and a CI-friendly `status`.

## Licence

MIT. See [LICENSE](LICENSE).

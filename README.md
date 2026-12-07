# mcp-same-page

Get every coding agent on the same page about your MCP servers.

Write your MCP servers once in `mcp.yml`, then run `npx mcp-same-page` to put them in every agent client you use, each in that client's own format.

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes).

## Why

Every client keeps MCP servers in a different file with a different shape: `mcpServers` in `.mcp.json`, `[mcp_servers.x]` tables in Codex's `config.toml`, `servers` in `.vscode/mcp.json`, `mcp.servers` in opencode, `context_servers` in Zed. Env var syntax differs too (`${VAR}`, `${env:VAR}`, `{env:VAR}`, or nothing). Adding one server means editing five files by hand.

People keep running into this. There's an open proposal for a standard MCP config schema because each host does its own thing ([modelcontextprotocol#292](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/292)). Codex users want MCP and plugin setup they can commit to a repo and reproduce on other machines ([openai/codex#18115](https://github.com/openai/codex/issues/18115)). And a single bad `mcp_servers` entry is enough to stop Codex Desktop starting threads ([openai/codex#40715](https://github.com/openai/codex/issues/40715), 81 👍).

## Demo

<!-- demo.gif: record with vhs demo.tape -->

Real output from a project that already had a Cursor config, on a machine with Claude Code, Codex and Gemini CLI installed:

```console
$ npx mcp-same-page import --from cursor
Imported 2 servers from .cursor/mcp.json into mcp.yml (project scope).

Clients: cursor, claude-code, codex, gemini. Next: `npx mcp-same-page` to preview the changes.

$ cat mcp.yml
# MCP servers, defined once. Run `npx mcp-same-page` to see the changes for each client,
# then `npx mcp-same-page --yes` to write them.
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

$ npx mcp-same-page --only codex,gemini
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
Dry run: nothing written. Run `npx mcp-same-page --yes` to write 2 files.

$ npx mcp-same-page --yes
...
wrote .mcp.json
wrote .codex/config.toml
wrote .gemini/settings.json
Backups in ~/.mcp-same-page/backups/2026-12-01T18-04-35-160Z (undo with `npx mcp-same-page restore --yes`).

$ npx mcp-same-page status
mcp.yml · 2 servers · project scope

ok       cursor       .cursor/mcp.json       in sync (2 servers)
ok       claude-code  .mcp.json              in sync (2 servers)
ok       codex        .codex/config.toml     in sync (2 servers)
ok       gemini       .gemini/settings.json  in sync (2 servers)

Everything is in sync.
```

Note the same `${GITHUB_TOKEN}` came out as `bearer_token_env_var` for Codex and stayed `${GITHUB_TOKEN}` for Gemini, while Cursor had it as `${env:GITHUB_TOKEN}`.

## Quick start (about 5 minutes)

**You need:** [Node.js 22 or newer](https://nodejs.org/en/download) and a coding agent that uses MCP, such as [Claude Code](https://code.claude.com/docs/en/overview) or Claude Desktop. No API key and no account. mcp-same-page only edits config files on your machine.

### 1. Check Node

```sh
node --version
```

It should print `v22` or higher. If not, install the current LTS from [nodejs.org](https://nodejs.org/en/download).

### 2. Get the code (optional)

You can skip this step. The next steps use `npx`, which fetches the published package. Clone the repo only if you want to read the source or run it from a checkout:

```sh
git clone https://github.com/boscofoulsham/mcp-same-page.git
cd mcp-same-page
npm install
npm test
```

From a checkout, replace `npx mcp-same-page` below with `node /path/to/mcp-same-page/bin/mcp-same-page.js`.

### 3. Make a practice folder

```sh
mkdir mcp-try && cd mcp-try
```

### 4. Describe your servers once

Create a file called `mcp.yml` in that folder:

```yaml
clients: [claude-code]
servers:
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
```

Using Claude Desktop instead? Use `clients: [claude-desktop]` and add `--user` to every command below. Put the file at `~/.config/mcp-same-page/mcp.yml`, since Claude Desktop only has a user-level config.

Already have servers set up in an agent? Skip the file and run `npx mcp-same-page import --from claude-code` (or `cursor`, `codex`, `gemini`, `vscode`). It builds `mcp.yml` for you and leaves the source file alone.

### 5. Preview, then write

```sh
npx mcp-same-page          # dry run: shows the diff, writes nothing
npx mcp-same-page --yes    # writes the files, after backing them up
npx mcp-same-page status   # confirms everything matches
```

### 6. Register it with Claude

For Claude Code, start it in the same folder. It reads `.mcp.json` from there. Type `/mcp` to see the `filesystem` server. Claude Code may ask you to approve a project server the first time.

For Claude Desktop, quit and reopen the app so it reloads its config.

### Try it

The dry run in step 5 prints this (real output):

```console
$ npx mcp-same-page
mcp.yml · 1 server · project scope

create   claude-code  .mcp.json  +filesystem

--- .mcp.json (Claude Code) new file
@@ -0,0 +1,13 @@
+{
+  "mcpServers": {
+    "filesystem": {
+      "type": "stdio",
+      "command": "npx",
+      "args": [
+        "-y",
+        "@modelcontextprotocol/server-filesystem",
+        "."
+      ]
+    }
+  }
+}

Dry run: nothing written. Run `npx mcp-same-page --yes` to write 1 file.
```

After `--yes` and `status`, you should see:

```console
ok       claude-code  .mcp.json  in sync (1 server)

Everything is in sync.
```

Changed your mind? `npx mcp-same-page restore --yes` puts the old files back.

### If something goes wrong

| What you see | Fix |
| --- | --- |
| `no mcp.yml in this folder` | Run the command from the folder that holds `mcp.yml`, or pass `--config <file>`. |
| `No clients selected` | No supported client was detected. Add a `clients:` list to `mcp.yml`, or pass `--only claude-code`. |
| `unknown client "..."` | Use an id from `npx mcp-same-page clients`. |
| `... does not exist` after `import` | That client has no config at that path yet. Check the paths with `npx mcp-same-page clients`. |
| `npm` warns about the Node version, or the CLI will not start | Node is older than 22. Install a newer one and run `node --version` again. |
| Writes are refused because a value looks like a secret | Use a `${VAR}` reference in `mcp.yml` instead of the token. See [Secrets](#secrets). |
| Nothing shows up in the agent | Restart the agent, then check again. Claude Desktop only reads user-level config, so use `--user`. |

For your user-level (global) configs instead of one project, add `--user`. That reads `~/.config/mcp-same-page/mcp.yml` and writes files such as `~/.claude.json`, `~/.codex/config.toml` and Claude Desktop's config. See [Commands](#commands) and [mcp.yml](#mcpyml) for everything else.

## Commands

| Command | What it does |
| --- | --- |
| `npx mcp-same-page` | Dry run. Shows each client's status and a diff of every file it would change. |
| `npx mcp-same-page --yes` | Writes the changes. Every file is backed up first. |
| `npx mcp-same-page status` | One line per client. Exits 1 if anything is out of sync. For CI, list `clients:` in `mcp.yml`, since a CI runner has no clients installed to detect. |
| `npx mcp-same-page import --from <client>` | Builds `mcp.yml` from a client's existing config. Doesn't touch the source file. |
| `npx mcp-same-page clients` | Supported clients, their file paths, and which ones are installed. |
| `npx mcp-same-page restore [--yes]` | Puts back the files from the last write. A file that changed after mcp-same-page wrote it (Claude Code rewrites `~/.claude.json` often) is skipped unless you add `--force`. |

Options: `--only codex,cursor`, `--user`, `--scope project|user`, `--config <file>`, `--prune` (also remove servers that aren't in `mcp.yml`), `--allow-secrets`, `--force` (write read-only files), `--no-color`.

## mcp.yml

```yaml
scope: project            # or user. Default: project (user for ~/.config/mcp-same-page/mcp.yml)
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

An override can change any field for one client (`env`, `args`, `url`...). `native` holds client-only keys that mcp-same-page doesn't model, like Gemini's `trust` or Codex's `tool_timeout_sec`. Import puts those there for you, so a round trip doesn't lose them.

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

Each writer cites the official doc it follows in a comment at the top of its file in `src/clients/`. Formats were checked against those docs in December 2026. (Codex's docs moved from developers.openai.com to learn.chatgpt.com in that time; the old links redirect.)

## How it works

1. Reads `mcp.yml` and works out the server list for each client (applying `clients:` and `overrides`).
2. Converts each server to the client's shape, translating `${VAR}` into whatever that client understands. If a client can't express a reference, mcp-same-page puts in the value from your environment, but only for user-level files.
3. Reads the client's current file and compares server by server.
4. Edits only the server entries it manages. JSON and JSONC files are edited in place with [jsonc-parser](https://github.com/microsoft/node-jsonc-parser), so comments and other settings stay. For Codex's `config.toml` it swaps out just the `[mcp_servers.<name>]` tables and keeps the comments around them. Either way the result is re-parsed and compared with what was intended; if anything else changed, nothing is written.
5. Servers in a client file that aren't in `mcp.yml` are left alone unless you pass `--prune`. If a managed entry has keys you added by hand, the dry run says they'll be dropped.
6. Before writing, each file is copied to `~/.mcp-same-page/backups/<timestamp>/`. The new text goes to a temp file next to the real one, and the file is re-read just before it's swapped in: if another program changed it in the meantime, nothing is written. Symlinked user files (dotfiles setups) are written through to their target and shown as `(via symlink -> ...)`. In project scope, a symlink that points outside the project, or at nothing, is refused, so a cloned repo can't make mcp-same-page edit files elsewhere. `restore` applies the same rule, and also skips a file that now leads somewhere other than where mcp-same-page wrote it (say a `git pull` swapped it for a link). A symlink loop, a folder where the file was, a named pipe or other non-regular file, and a folder that can't be read are reported in one line and left alone. File modes are kept, and read-only files are refused unless you pass `--force`.
7. If any file fails to write, the ones already written are put back from the backup, so a run changes everything or nothing.

## Secrets

- `mcp.yml` and project files get committed, so use `${VAR}` references for tokens.
- If a value in `mcp.yml` looks like a secret, project-scope writes are refused until you replace it or pass `--allow-secrets`. User-scope writes go ahead with a warning. It checks for known token prefixes, `Bearer <literal>` anywhere in a string (including `--header "Authorization: Bearer ..."` args for `mcp-remote`), `Name: value` header strings, JSON-encoded header blobs (`'{"X-Api-Key": "..."}'`, also ones that aren't valid JSON), secret-ish key names with literal values (also next to a reference, as in `X-Api-Key: ${ORG}-abc123...`), long random strings, `${VAR:-default}` defaults, and tokens in URLs (path segments, `user:pass@`, query params, `#access_token=`), also when the host or port is a reference, IPv6 included (`${MCP_BASE}/sse?token=...`, `https://${HOST}:8443/sse?token=...`, `https://user:pass@${HOST}/`).
- `import` swaps literal secrets for `${VAR}` references and prints the variable names to export (never the values). A URL with a token in its path or a password becomes `${NAME_URL}` as a whole. `--keep-secrets` turns this off.
- Diffs mask secret-looking values from `mcp.yml`, from anywhere in the existing client files (not only their servers), and any values pulled from your environment. Each value is masked in every form it can take in a diff: as is, escaped once or twice inside another JSON or TOML string, URL-encoded, written with `\/` or `\u` escapes, and line by line for a multi-line value. Every diff line is also checked on its own (`"key": "value"`, and TOML `key = "value"`, `key = 'value'`, `key = '''value'''` or `key = """value"""`), so a key elsewhere in a large `~/.claude.json` or `config.toml` isn't printed either.
- A new file that holds values resolved from your environment is created readable only by you (`0600`).

## Limits

- **Windsurf isn't supported.** docs.windsurf.com now redirects to Devin Desktop docs (`.devin/mcp_config.json`), and the old `~/.codeium/windsurf/mcp_config.json` format isn't documented any more, so there's no confirmed format to write.
- **Zed** gets user-level settings only. Its docs don't say `context_servers` works in `.zed/settings.json`. SSE isn't written for Zed because its docs only describe HTTP.
- **VS Code** gets `.vscode/mcp.json` only. The user-level `mcp.json` lives in your active profile folder, which mcp-same-page doesn't try to guess. VS Code's docs now call this format the "Local harness" format and point new setups at `.mcp.json` (written for `claude-code`) and `~/.copilot/mcp-config.json` (`copilot`).
- **Claude Code** local scope (`projects["<path>"].mcpServers` in `~/.claude.json`) isn't managed, only project (`.mcp.json`) and user scope. If Claude Code is running it may rewrite `~/.claude.json` too; run mcp-same-page when it's idle.
- **Claude Desktop and Zed** have no documented `${VAR}` expansion, so mcp-same-page writes the real value from your environment into their (user-level) config. GUI apps on macOS also don't see your shell's env vars, so `${VAR}` references in other clients may need the variable set where the app is launched.
- **Codex** has no SSE transport and no interpolation. A reference that doesn't fit `env_vars`, `bearer_token_env_var` or `env_http_headers` (like `GH: ${GITHUB_TOKEN}`, renamed) is resolved in user scope and skipped in project scope. Project `.codex/config.toml` is only loaded for trusted projects. Servers defined inline (`[mcp_servers] x = {...}`) are refused rather than rewritten.
- **opencode** gets the current `mcp.servers` shape. Older `mcp.<name>` entries are read and moved over when mcp-same-page rewrites them.
- **Cursor and VS Code** predefined variables like `${workspaceFolder}` are passed through to those two clients. Other clients see them as ordinary env vars.
- Gemini's bare `$VAR` is rewritten as `${VAR}` (same meaning) the first time mcp-same-page writes that server.
- In a JSON file written on a single line (minified), servers are added and changed on that line too, even when the list starts empty. In the usual one-entry-per-line layout each new server gets its own lines. Either way nothing else moves.
- Secret detection is a heuristic. It can miss things (a short token in a URL path, say), and it flags things that aren't secrets (a UUID in a URL path). Pass `--allow-secrets` if you're sure.
- Removing a server from a JSON file takes out its lines and a comment at the end of its last line. Comments above it stay, even if they were about that server.
- In a Codex table that mcp-same-page rewrites, standalone comments are kept but moved below the new table, and comments at the end of a key line (`x = 1 # note`) are lost. When a Codex server is removed, the comments above its table stay and the comments inside it go, as in JSON.
- `restore` undoes the most recent write, whichever project it was in. It lists the files first, so check the list before adding `--yes`.
- The check for files changed by another program happens just before each file is swapped in. A write that lands in the few milliseconds after that check can still be lost.
- Gemini's MCP page only mentions `${VAR}` expansion in `env`; its configuration reference says every string in `settings.json` is expanded. mcp-same-page relies on the reference for `headers` and `url`.
- OAuth client settings and other auth blocks aren't modelled. Put them under `overrides.<client>.native`.

## Related

[Ruler](https://github.com/intellectronica/ruler) syncs agent rules files and can also push MCP servers from `ruler.toml` into project-level agent configs. mcp-same-page only does MCP config, and adds user-level files, importing from an existing client, per-client env var translation, secret checks and a CI-friendly `status`.

## Licence

MIT. See [LICENSE](LICENSE).

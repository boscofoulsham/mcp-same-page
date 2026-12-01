# Record with: vhs demo.tape   (https://github.com/charmbracelet/vhs)
Output demo.gif

Set Shell "bash"
Set FontSize 15
Set Width 1100
Set Height 720
Set TypingSpeed 40ms

# Setup, hidden: a throwaway HOME with Codex and Gemini installed, and a
# project that already has a Cursor MCP config.
Hide
Type "export HOME=$(mktemp -d) && mkdir -p $HOME/.codex $HOME/.gemini $HOME/.claude && mkdir -p $HOME/webapp/.cursor && cd $HOME/webapp" Enter
Type `printf '{"mcpServers":{"github":{"url":"https://api.githubcopilot.com/mcp/","headers":{"Authorization":"Bearer ${env:GITHUB_TOKEN}"}},"playwright":{"type":"stdio","command":"npx","args":["-y","@playwright/mcp@latest"]}}}' > .cursor/mcp.json` Enter
Type "clear" Enter
Show

Type "npx mcp-same-page import --from cursor" Sleep 400ms Enter
Sleep 2s
Type "cat mcp.yml" Sleep 400ms Enter
Sleep 3s
Type "npx mcp-same-page --only codex,gemini" Sleep 400ms Enter
Sleep 5s
Type "npx mcp-same-page --yes" Sleep 400ms Enter
Sleep 3s
Type "npx mcp-same-page status" Sleep 400ms Enter
Sleep 4s

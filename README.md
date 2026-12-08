# freehand-tui

A TypeScript 7 port of [microsoft/FreeHand](https://github.com/microsoft/FreeHand): an agent harness made of a short prompt, one `bash` tool, a model-editable transcript and a meter. The interactive UI uses [tui](https://github.com/vercel-labs/tui) that use [scriptc](https://github.com/vercel-labs/scriptc) to compile TypeScript to native. As a result Freehand-tui is a tiny 5mb executable that starts in 2ms.

## Running the Native build

- Download the latest build on the release page: https://github.com/pegaltier/Freehand-tui/releases

- **Linux:** Install the binary as `freeht` and run it from any terminal:
  ```sh
  mkdir -p "$HOME/.local/bin"
  install -m 755 freehand-linux-x64 "$HOME/.local/bin/freeht"
  chmod +x $HOME/.local/bin/freeht
  freeht
  ```
  Make sure `$HOME/.local/bin` is on your `PATH`.
- **Windows:** Open `freehand-windows-x64.exe`.
- **MacOS:** Open `freehand-macos-x64`.

## Running the Node.js build

Requires Node 24+.

```sh
npm install && npm run build
node dist/cli.js login openai     # or anthropic, openrouter, copilot, openai-chat
node dist/cli.js                  # interactive
node dist/cli.js -p "task"        # headless (--json, or "-" to read stdin)
```

## Ported

- Providers: OpenAI Responses, Anthropic Messages, OpenAI-compatible Chat Completions, OpenRouter (`OPENROUTER_API_KEY`) and GitHub Copilot (`COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`) (streaming, retry, images)
- One bash tool with timeout, detach to a log, output clipping
- Transcript the model can edit (`transcript.json` is reloaded before every request); meter line after each turn
- Sessions: continue, resume, fork, rewind, delete to trash; snapshots with diff and undo (shadow git repo)
- AGENTS.md/CLAUDE.md, skills, user commands, MCP client (`mcp add|remove|list|tools|call`)
- HTML export, `status`, `check`, `models`, `stats`, `doctor`, `gc`, `update`
- Interactive TUI: immediate prompt and progress feedback, slash commands, pickers, history, find, `/copy`, `/export`, login

## GitHub Copilot

1. Enable GitHub Copilot on your account. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) with the account permission **Copilot Requests** enabled. Use a short expiration and only the permissions you need.
2. Run `node dist/cli.js login copilot` and paste the token at the hidden prompt. Alternatively, set `COPILOT_GITHUB_TOKEN` in your environment without putting the token in shell history.
3. Run `node dist/cli.js --provider copilot -p "Say hello"`. Usage counts against your Copilot allowance.

For fine-grained tokens, the provider looks up the account's Copilot API endpoint and sends the token to that endpoint. OAuth tokens are exchanged for short-lived Copilot tokens. Both flows use GitHub's internal endpoints, which are not documented public APIs and may change. A custom `--api-base` receives the provider credential (the fine-grained token itself, or the short-lived token for OAuth). The supported Copilot SDK runs its own agent runtime instead of this harness.

## Not ported

Web UI, desktop app, ACP, Bedrock/Azure/Vertex providers, ChatGPT sign-in, vim mode, model metadata catalogs. Default models and prices are approximations.

## Development

`npm run typecheck`, `npm test`, `npm run build`. Build the native CLI with `npm run build:native` (or `npm run build:native:windows` on Windows).

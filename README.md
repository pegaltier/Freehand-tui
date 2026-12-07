# freehand-tui

A TypeScript 7 port of [microsoft/FreeHand](https://github.com/microsoft/FreeHand): an agent harness made of a short prompt, one `bash` tool, a model-editable transcript and a meter. The interactive UI uses [tui](https://github.com/vercel-labs/tui).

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
- Interactive TUI: slash commands, pickers, history, find, `/copy`, `/export`, login

## Not ported

Web UI, desktop app, ACP, Bedrock/Azure/Vertex providers, ChatGPT sign-in, vim mode, model metadata catalogs. Default models and prices are approximations.

## Development

`npm run typecheck`, `npm test`, `npm run build`.

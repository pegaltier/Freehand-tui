# freehand-tui

A TypeScript 7 port of [microsoft/FreeHand](https://github.com/microsoft/FreeHand): an agent harness made of a short prompt, one `bash` tool, a model-editable transcript and a meter. The interactive UI is built with [tui](https://github.com/vercel-labs/tui), which uses [scriptc](https://github.com/vercel-labs/scriptc) to compile TypeScript to a native executable. The result is a single native binary of about 7 MB that starts almost instantly.

## Running the native build

Download the latest build from the release page: https://github.com/pegaltier/Freehand-tui/releases

Release assets:

| Platform | Asset |
| --- | --- |
| Linux x64 | `freehand-linux-x64` |
| Linux arm64 | `freehand-linux-arm64` |
| macOS Apple Silicon | `freehand-macos-arm64` |
| macOS Intel | `freehand-macos-x64` |
| Windows x64 | `freehand-windows-x64.exe` |

Verify your download with `SHA256SUMS.txt`, which is published with each release.

- **Linux:** Install the binary as `freeht` and run it from any terminal:
  ```sh
  mkdir -p "$HOME/.local/bin"
  install -m 755 freehand-linux-x64 "$HOME/.local/bin/freeht"
  freeht
  ```
  Use `freehand-linux-arm64` on arm64. Make sure `$HOME/.local/bin` is on your `PATH`.
- **macOS:** Open Terminal, then make the downloaded file executable and run it. Use `freehand-macos-arm64` on Apple Silicon or `freehand-macos-x64` on Intel:
  ```sh
  chmod +x freehand-macos-arm64
  ./freehand-macos-arm64
  ```
  Optionally move it to `$HOME/.local/bin/freeht` as in the Linux steps.
- **Windows:** Run `freehand-windows-x64.exe` from PowerShell or Command Prompt. Double-clicking it opens a console window that closes when the program exits, so start it from a terminal:
  ```powershell
  .\freehand-windows-x64.exe
  ```

## Running the Node.js build

Requires Node 24+.

```sh
npm install && npm run build
node dist/cli.js login openai     # or anthropic, openrouter, copilot, openai-chat
node dist/cli.js                  # interactive
node dist/cli.js -p "task"        # headless (--json, or "-" to read stdin)
```

After `npm run build` you can also run the package's `freehand` bin entry from this directory with `npm link`.

### Headless JSON output

With `--json`, each event is written to stdout as one JSON object per line:

```sh
node dist/cli.js -p "list the TypeScript files" --json
```

## Keys

Keys in the message box, while Freehand is running:

| Key | Action |
| --- | --- |
| Enter | Send (while the model works, the message is delivered at its next step) |
| Alt+Enter, Ctrl-J | New line |
| ↑ ↓ | Go through what you sent |
| ↑ on empty input, while busy | Take back the last queued message |
| Ctrl-R | Search what you sent |
| Ctrl-F | Find words in the conversation (Enter: older) |
| Alt-↑ Alt-↓ | Previous / next message of yours |
| Ctrl-Right | Complete a `/command` or `@file` being typed (otherwise jumps one word right) |
| PgUp PgDn End | Scroll / back to newest |
| Alt-P | Switch model |
| Ctrl-L | Redraw |
| Ctrl-G | Write the message in `$VISUAL` or `$EDITOR` |
| Ctrl-Z | Suspend (`fg` brings it back) |
| Esc, Ctrl-C | Stop the turn |
| Esc Esc | Clear the input, or rewind |
| Ctrl-V | Paste an image |
| Ctrl-O | Show commands' output in full |
| Ctrl-D | Quit |
| `!cmd` / `!!cmd` | Run a command and share it / without sharing |

Tab is not used for completion: in tui 0.4 the focus system takes Tab before the message box sees it, so completion uses Ctrl-Right instead. Ctrl-I is not used either, because it sends the same byte as Tab.

## Providers and credentials

| Provider | Login command | Environment variable |
| --- | --- | --- |
| `openai` | `login openai` | `OPENAI_API_KEY` |
| `anthropic` | `login anthropic` | `ANTHROPIC_API_KEY` |
| `openai-chat` | `login openai-chat` | `OPENAI_API_KEY` by default, or the name given with `--api-key-env VAR`; use `--api-base URL` for a compatible endpoint |
| `openrouter` | `login openrouter` | `OPENROUTER_API_KEY` |
| `copilot` | `login copilot` | `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN` |

`login` saves the key for later use. An environment variable takes precedence over a saved key.

## Ported

- Providers: OpenAI Responses, Anthropic Messages, OpenAI-compatible Chat Completions, OpenRouter and GitHub Copilot (streaming, retry, images)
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

For fine-grained tokens, the provider looks up the account's Copilot API endpoint and sends the token to that endpoint. OAuth tokens are exchanged for short-lived Copilot tokens. Both flows use GitHub's internal endpoints, which are not documented public APIs and may change.

## Security

- A custom `--api-base` receives the provider credential: the fine-grained token itself, or the short-lived token for OAuth flows. Only point `--api-base` at endpoints you trust.
- Prefer environment variables over typing tokens on the command line, so they stay out of shell history.

## Not ported

- Web UI, desktop app, ACP
- Bedrock, Azure and Vertex providers
- ChatGPT sign-in
- Vim mode
- Model metadata catalogs. Default models and prices are approximations; see the defaults in `src/config.ts`.
- The supported Copilot SDK, which runs its own agent runtime instead of this harness

## Development

```sh
npm run typecheck   # type check
npm test            # tests
npm run build       # Node.js build into dist/
```

Native builds:

- `npm run build:native` compiles `src/cli.ts` to `dist/freehand` with scriptc. Release builds use the native tsconfig; see `.github/workflows/release.yml`.
- On Windows, use `npm run build:native:windows`, which uses `src/windows.ts` and `ffi/windows.json`.
- The Linux release is built in Docker: `docker build --target build -t freehand-build .`
- On Debian/Ubuntu hosts, install the minimal clang package with:
  ```sh
  sudo apt install -y --no-install-recommends clang
  ```

## License

MIT. See [LICENSE](LICENSE).

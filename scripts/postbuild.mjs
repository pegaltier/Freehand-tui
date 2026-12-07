import { chmodSync, readFileSync, writeFileSync } from "node:fs"
const cli = new URL("../dist/cli.js", import.meta.url)
const src = readFileSync(cli, "utf8")
if (!src.startsWith("#!")) writeFileSync(cli, `#!/usr/bin/env node\n${src}`)
chmodSync(cli, 0o755)

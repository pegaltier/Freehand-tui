import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { paths } from "./config.ts"

// Per-turn file snapshots in a shadow git directory, so /undo works without touching the project's
// own repository. A snapshot is a tree hash.
export class Snapshots {
  private gitDir: string
  private cwd: string

  constructor(sessionId: string, cwd: string) {
    this.gitDir = join(paths.snapshots(), sessionId)
    this.cwd = cwd
  }

  private gitEnvironment() {
    return {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "freehand",
      GIT_AUTHOR_EMAIL: "freehand@localhost",
      GIT_COMMITTER_NAME: "freehand",
      GIT_COMMITTER_EMAIL: "freehand@localhost",
    }
  }

  private git(args: string[], input?: string): string {
    return execFileSync("git", ["--git-dir", this.gitDir, "--work-tree", this.cwd, ...args], {
      cwd: this.cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: this.gitEnvironment(),
      input,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim()
  }

  private gitAsync(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", ["--git-dir", this.gitDir, "--work-tree", this.cwd, ...args], {
        cwd: this.cwd,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env: this.gitEnvironment(),
      }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout.trim())
      })
    })
  }

  private ready(): void {
    if (existsSync(join(this.gitDir, "HEAD"))) return
    mkdirSync(this.gitDir, { recursive: true })
    execFileSync("git", ["init", "--quiet", "--bare", this.gitDir], { stdio: "ignore" })
    this.git(["config", "core.excludesFile", join(this.gitDir, "exclude")])
  }

  /** Records the working directory and returns its tree id, or null if it cannot be recorded. */
  take(): string | null {
    try {
      this.ready()
      // The project's own .gitignore keeps node_modules and build output out of the snapshot.
      this.git(["add", "-A", "--", "."])
      return this.git(["write-tree"])
    } catch {
      return null
    }
  }

  /** Takes a snapshot without blocking the interactive UI. */
  async takeAsync(): Promise<string | null> {
    try {
      if (!existsSync(join(this.gitDir, "HEAD"))) {
        mkdirSync(this.gitDir, { recursive: true })
        await new Promise<void>((resolve, reject) => {
          execFile("git", ["init", "--quiet", "--bare", this.gitDir], (error) => error ? reject(error) : resolve())
        })
        await this.gitAsync(["config", "core.excludesFile", join(this.gitDir, "exclude")])
      }
      await this.gitAsync(["add", "-A", "--", "."])
      return await this.gitAsync(["write-tree"])
    } catch {
      return null
    }
  }

  /** Files that differ between two snapshots (or a snapshot and the working directory). */
  diff(from: string, to?: string | null, file?: string): string {
    try {
      const target = to ?? this.take()
      if (!target) return ""
      const args = ["diff", "--no-color", "--stat", "-p", from, target]
      if (file) args.push("--", file)
      return this.git(args)
    } catch {
      return ""
    }
  }

  changed(from: string, to?: string | null): string[] {
    try {
      const target = to ?? this.take()
      if (!target) return []
      const out = this.git(["diff", "--name-only", from, target])
      return out ? out.split("\n") : []
    } catch {
      return []
    }
  }

  /** Puts the files back as they were in the snapshot, deleting files created since. */
  restore(tree: string): string[] {
    const now = this.take()
    const touched = now ? this.changed(tree, now) : []
    this.git(["read-tree", tree])
    this.git(["checkout-index", "-a", "-f"])
    if (now) {
      const added = this.git(["diff", "--name-only", "--diff-filter=A", tree, now])
      for (const f of added ? added.split("\n") : []) {
        try {
          execFileSync("rm", ["-f", "--", join(this.cwd, f)])
        } catch {}
      }
    }
    return touched
  }
}

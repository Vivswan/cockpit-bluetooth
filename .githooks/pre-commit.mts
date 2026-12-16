#!/usr/bin/env bun
/// <reference types="bun" />
// Runs `bun run check` on the staged tree: the index is exported into a scratch copy, so what is checked is what
// the commit will contain, unstaged edits excluded. The hook writes nothing into the checkout and fails on any finding.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Untracked trees the gates read; linked into the copy rather than exported.
const LINKED = ["node_modules", "pkg", ".venv"];

function repositoryRoot(): string {
    const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });

    if (git.status !== 0) {
        throw new Error(`git rev-parse failed: ${git.stderr}`);
    }

    return git.stdout.trim();
}

function exportIndex(root: string, copy: string): void {
    const git = spawnSync("git", ["checkout-index", "--all", `--prefix=${copy}/`], { cwd: root, stdio: "inherit" });

    if (git.status !== 0) {
        throw new Error("git checkout-index failed");
    }

    for (const name of LINKED) {
        if (existsSync(join(root, name))) {
            symlinkSync(join(root, name), join(copy, name));
        }
    }
}

function main(): number {
    const root = repositoryRoot();
    const copy = mkdtempSync(join(tmpdir(), "pre-commit-"));

    try {
        exportIndex(root, copy);
        // the staged package.json owns the gate list; bun runs every script and exits non-zero when any failed
        const check = spawnSync(process.execPath, ["run", "check"], { cwd: copy, stdio: "inherit" });

        return check.status ?? 1;
    } finally {
        rmSync(copy, { recursive: true, force: true });
    }
}

process.exit(main());

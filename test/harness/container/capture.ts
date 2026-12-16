/// <reference types="bun" />
// A child run attached, both of its output streams in a file this process owns: how the e2e runner keeps a
// container's log however the container ends. The child writes the file itself, so it is whole once the child exited,
// and the tail and the copy beside a spec's artifacts are read after that.

import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CONTAINER_LOG = "container.log";
export const LOG_TAIL_LINES = 40;

/** What the decisions read of the attached client; a Bun.Subprocess has it all, and the unit tests fake it. */
export interface Attached {
    readonly exitCode: number | null;
    readonly signalCode: number | string | null;
    readonly exited: Promise<number>;
    kill(signal: "SIGTERM"): void;
}

/** Starts `argv` with stdout and stderr on `log`; the parent's descriptor closes once the child holds its own. */
export function startCaptured(argv: readonly string[], log: string): Bun.Subprocess {
    const fd = openSync(log, "w");
    try {
        return Bun.spawn([...argv], { stdin: "ignore", stdout: fd, stderr: fd });
    } finally {
        closeSync(fd);
    }
}

/** The child's end as text (`exit 1`, `exit SIGKILL`), or null while it runs. */
export function exitOf(child: Pick<Attached, "exitCode" | "signalCode">): string | null {
    if (child.exitCode === null && child.signalCode === null) return null;

    return `exit ${child.exitCode ?? child.signalCode}`;
}

/** The log's last LOG_TAIL_LINES lines, the ones a failure shows. */
export function logTail(log: string): string {
    return readFileSync(log, "utf8").trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n");
}

/**
 * Copies the whole log beside a spec's artifacts, where Playwright's own land.
 *
 * @returns the copy's path
 */
export function keepLog(log: string, artifacts: string): string {
    const kept = join(artifacts, CONTAINER_LOG);
    mkdirSync(artifacts, { recursive: true });
    copyFileSync(log, kept);

    return kept;
}

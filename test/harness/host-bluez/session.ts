/// <reference types="bun" />
// The bluetoothctl session that owns hci0's discovery: what the page relies on is read from D-Bus (Discovering, the
// devices hci0 knows), so the session's own row says only that the client lived through the scan: it was still
// running when `scan off` went in, took every write, and left with exit 0 and no signal. Its output is diagnostic
// text beside a failure, never evidence. The client is a Bun subprocess: the node adapter reports a numeric signal
// as exit 0, Bun's own spawn keeps the signal.
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { describe } from "../describe";
import { type Check, failedRow, ok, pending, type Reading, verdict } from "../reading";

/** How a child process ended, read once the event loop has seen its exit; Bun keeps a numeric signal as its number. */
export interface Exit {
    code: number | null;
    signal: string | number | null;
}

/** What a finished session left behind. */
export interface SessionEnd {
    /** Whether the client was still running when `scan off` was written. */
    aliveAtStop: boolean;
    /** The first write the client did not take, or "". */
    writeError: string;
    exit: Reading<Exit>;
    /** The last lines the client printed, for the row's text when it fails. */
    tail: string[];
}

const TAIL_LINES = 20;

export function showExit(exit: Exit): string {
    return `exit ${exit.code}, signal ${exit.signal}`;
}

/** A child stopped through SIGTERM ended as expected: exit 0 from its own handler (BlueZ's mainloop_quit) or the signal itself; any other exit or signal is a failure. */
export function expectedShutdown(exit: Exit): boolean {
    return (exit.code === 0 && exit.signal === null) || (exit.code === null && exit.signal === "SIGTERM");
}

/** The long-lived client on a pipe: every line written is awaited, every line read is kept for the tail. */
export class ScanClient {
    readonly #process: Bun.Subprocess<"pipe", "pipe", "pipe">;
    readonly #tail: string[] = [];
    #writeError = "";

    constructor(command: string[]) {
        this.#process = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        for (const stream of [this.#process.stdout, this.#process.stderr]) {
            const lines = createInterface({
                input: Readable.fromWeb(stream as unknown as WebReadableStream),
            });
            lines.on("line", (line) => this.#keep(line));
        }
    }

    #keep(line: string): void {
        this.#tail.push(line);
        this.#tail.splice(0, Math.max(0, this.#tail.length - TAIL_LINES));
    }

    #refuse(line: string, reason: string): void {
        if (this.#writeError === "") this.#writeError = `write "${line}" refused: ${reason}`;
    }

    get pid(): number {
        return this.#process.pid;
    }

    get alive(): boolean {
        return this.#process.exitCode === null && this.#process.signalCode === null;
    }

    get tail(): string[] {
        return [...this.#tail];
    }

    get writeError(): string {
        return this.#writeError;
    }

    /** Writes a line and waits for the pipe to take it; a line for a client that has ended, or one the pipe refuses, is the first write error. */
    async tell(line: string): Promise<void> {
        if (!this.alive) {
            this.#refuse(line, "the client had ended");
            return;
        }

        try {
            this.#process.stdin.write(`${line}\n`);
            await this.#process.stdin.flush();
        } catch (error) {
            this.#refuse(line, describe(error));
        }
    }

    /** Closes the client's stdin; a pipe already gone with the client is no failure of its own. */
    async close(): Promise<void> {
        try {
            await this.#process.stdin.end();
        } catch {
            // the exit reading says what became of the client
        }
    }

    /** The client's exit; pending while it still runs. */
    exit(): Reading<Exit> {
        if (this.alive) return pending("still running");

        return ok({ code: this.#process.exitCode, signal: this.#process.signalCode });
    }
}

/** The session passes only when it was alive at `scan off`, took every write and exited 0 without a signal. */
export function sessionVerdict(name: string, end: SessionEnd): Check {
    const tail = end.tail.join(" / ");
    if (!end.exit.ok) return failedRow(name, `${end.exit.error}; output: ${tail}`);

    const reasons = [
        end.aliveAtStop ? "" : "ended before scan off",
        end.writeError,
        end.exit.value.code === 0 && end.exit.value.signal === null ? "" : showExit(end.exit.value),
    ].filter((reason) => reason !== "");
    if (reasons.length > 0) return failedRow(name, `${reasons.join("; ")}; output: ${tail}`);

    return verdict(name, ok(showExit(end.exit.value)), () => true);
}

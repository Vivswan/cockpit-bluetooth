// What the developer session's helper children have in common: their streams are read line by line, and a command
// run to its end is detached from the terminal's process group.
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

/** Calls `onLine` for every line of `stream`, CRLF or LF ended; resolves at its end. */
export async function forEachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
    // Bun types its child streams without node's text() and json() helpers; the object is the same web stream.
    const input = Readable.fromWeb(stream as unknown as WebReadableStream<Uint8Array>);
    const lines = createInterface({ input, crlfDelay: Infinity });

    for await (const line of lines) {
        onLine(line);
    }
}

/** What a command asked for once the session's signal fired comes to: nothing runs. */
const NOT_RUN = "not run: the session is ending";

/** The end of a command: its exit status and both streams, trimmed. */
export interface Outcome {
    readonly status: number;
    readonly stdout: string;
    readonly stderr: string;
}

/**
 * Runs `argv` to its end, awaitable, so the panel answers while the engine works. Detached: a terminal's Ctrl-C
 * reaches the session's whole process group, and a helper killed mid-call would read as a failure of its own; the
 * attached `podman run` alone stays in the group, so the signal still reaches the container. Neither
 * test/harness/reading.ts's synchronous `run` nor Bun's `$` can detach a child.
 */
export async function runDetached(argv: readonly string[], signal: AbortSignal): Promise<Outcome> {
    if (signal.aborted) {
        return { status: -1, stdout: "", stderr: NOT_RUN };
    }

    // every child carries the session's signal: Bun refuses a spawn once it fired and kills the child when it fires,
    // so nothing starts after the shutdown and nothing outlives its deadline; the streams are read only until then,
    // since a descendant that inherited the pipes (an engine's helper) may hold them open past the child's death
    const child = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe", detached: true, killSignal: "SIGKILL", signal });
    const [stdout, stderr, status] = await Promise.all([readUntil(child.stdout, signal), readUntil(child.stderr, signal), child.exited]);

    return { status, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** `stream` as text, read to its end or to `signal`: whichever comes first ends the read. */
async function readUntil(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
    const reader = stream.getReader();
    const stop = (): void => void reader.cancel();
    signal.addEventListener("abort", stop, { once: true });
    const decoder = new TextDecoder();
    let text = "";
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                return text + decoder.decode();
            }

            text += decoder.decode(value, { stream: true });
        }
    } finally {
        signal.removeEventListener("abort", stop);
    }
}

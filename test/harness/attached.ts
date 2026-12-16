/// <reference types="bun" />
// A container run attached, as the harness runners share it: the child's two output streams in a file this process
// owns, so the log is kept however the container ends, and the two decisions, each a function of what it is handed,
// so the unit tests run them without an engine: readiness (the page answered 200 before the deadline and before the
// client's end) and teardown (the container was running, the client has exited by the post-stop deadline, nothing is
// left). The engine's commands come in as `run`.
//
// The child writes the log file itself, so it is whole once the child exited, and the tail and the copy beside a
// spec's artifacts are read after that.

import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe } from "./describe";
import type { Output, Reading } from "./reading";

export const CONTAINER_LOG = "container.log";
export const LOG_TAIL_LINES = 40;
const FIRST_DELAY_MS = 100;
const MAX_DELAY_MS = 1_000;

/** What the decisions read of the attached client; a Bun.Subprocess has it all, and the unit tests fake it. */
export interface Attached {
    readonly exitCode: number | null;
    readonly signalCode: number | string | null;
    readonly exited: Promise<number>;
    kill(signal: "SIGTERM"): void;
}

/** reading.ts's `run`: a command to completion as a reading. */
type Run = (command: string, args: string[], timeoutMs: number) => Reading<Output>;

export interface Readiness {
    readonly url: string;
    readonly client: Attached;
    /** Names the client in the failure, `podman run`. */
    readonly clientName: string;
    readonly timeoutMs: number;
    /** The probe; the tests hand in their own. */
    readonly fetch?: typeof fetch;
}

export interface Teardown {
    readonly engine: string;
    readonly client: Attached;
    /** The engine's cidfile: absent or empty until the container exists. */
    readonly cidfile: string;
    readonly run: Run;
    readonly timeoutMs: number;
}

/** What the teardown found: the problems that fail the run, and the notes that only go to the console. */
export interface TornDown {
    readonly problems: readonly string[];
    readonly notes: readonly string[];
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
function exitOf(child: Pick<Attached, "exitCode" | "signalCode">): string | null {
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

/** True when the client ended within `ms`, false when the delay passed first. */
function clientEndedWithin(client: Attached, ms: number): Promise<boolean> {
    return Promise.race([client.exited.then(() => true), Bun.sleep(Math.max(ms, 0)).then(() => false)]);
}

function endedEarly({ clientName, client, url }: Readiness): Error {
    return new Error(`${clientName} ${exitOf(client) ?? "ended"} before ${url} answered`);
}

/**
 * Resolves once `url` answers HTTP 200 itself within the deadline; a refused connection, a redirect, or any other
 * status retries after a capped exponential delay. Each attempt is aborted when the readiness ends for any reason, so
 * no probe outlives it; a 200 after the deadline or after the client's end is no pass, and the client's end is the
 * failure, with its reason in the log.
 */
export async function waitForReady(readiness: Readiness): Promise<void> {
    const { url, client, timeoutMs } = readiness;
    const probe = readiness.fetch ?? fetch;
    const deadline = Date.now() + timeoutMs;
    let delay = FIRST_DELAY_MS;

    for (let remaining = timeoutMs; remaining > 0; remaining = deadline - Date.now()) {
        const attempt = new AbortController();
        const cutoff = setTimeout(() => attempt.abort(), remaining);
        try {
            const status = await Promise.race([
                probe(url, { redirect: "manual", signal: attempt.signal })
                    .then((response) => response.status)
                    .catch(() => 0),
                client.exited.then(() => null),
            ]);
            if (status === null || exitOf(client) !== null) throw endedEarly(readiness);
            if (status === 200 && Date.now() < deadline) return;
        } finally {
            clearTimeout(cutoff);
            attempt.abort();
        }

        if (await clientEndedWithin(client, Math.min(delay, deadline - Date.now()))) throw endedEarly(readiness);
        delay = Math.min(delay * 2, MAX_DELAY_MS);
    }

    throw new Error(`${url} did not answer 200 within ${timeoutMs / 1000} s`);
}

/** The container's id from the cidfile: empty while the file is absent or unwritten, a problem when it cannot be read. */
export function containerId(cidfile: string): { readonly id: string; readonly problem: string | null } {
    try {
        return { id: readFileSync(cidfile, "utf8").trim(), problem: null };
    } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return { id: "", problem: null };

        return { id: "", problem: `the cidfile could not be read: ${describe(error)}` };
    }
}

/** Whether the engine's error says it has no container by the id; podman and docker both say "no such container". */
export function unknownContainer(error: string): boolean {
    return /no such container/i.test(error);
}

/** The state an inspect reported, or the engine's error, when it is anything but running; null when running. */
function notRunning(inspected: Reading<Output>): string | null {
    if (!inspected.ok) return inspected.error;

    return inspected.value.stdout === "running" ? null : inspected.value.stdout;
}

/**
 * What an inspect after the stop leaves to report. Absence is a completed inspect with a non-zero status whose error
 * says no such container; a command that did not complete (a timeout, a launch failure: no status) decides nothing
 * and is a problem naming it, as a container still there is.
 */
function leftover(inspected: Reading<Output>): string[] {
    if (inspected.ok) return [`the container is still there (${inspected.value.stdout})`];
    const absent = inspected.status !== null && inspected.status !== 0 && unknownContainer(inspected.error);

    return absent ? [] : [inspected.error];
}

/**
 * Ends the spec's container, the one path for every end, and judges it by the container's state, never by the stop
 * command's result: the container was running at teardown (one that stopped or left on its own is a failure,
 * whatever the spec said), the client has exited by the deadline after `stop --time 0`, and the engine has no
 * container by the id afterwards.
 *
 * Without an id (never created, or removed already: podman takes the cidfile with a --rm container) there is nothing
 * to inspect or stop; the client is sent SIGTERM and must end within the bound.
 */
export async function stopContainer(teardown: Teardown): Promise<TornDown> {
    const { engine, client, run, timeoutMs } = teardown;
    const problems: string[] = [];
    const notes: string[] = [];
    const inspect = (id: string): Reading<Output> =>
        run(engine, ["container", "inspect", "--format", "{{.State.Status}}", id], timeoutMs);
    const clientEnd = (): string => `${engine} run ${exitOf(client) ?? "is still attached"}`;
    const cid = containerId(teardown.cidfile);
    if (cid.problem !== null) problems.push(cid.problem);

    const action = cid.id === "" ? "SIGTERM" : "the stop";
    if (cid.id === "") {
        problems.push(`no container id at teardown (never created, or removed already); ${clientEnd()}`);
        client.kill("SIGTERM");
    } else {
        const state = notRunning(inspect(cid.id));
        if (state !== null) problems.push(`the container was not running at teardown (${state}); ${clientEnd()}`);
        const stopped = run(engine, ["stop", "--time", "0", cid.id], timeoutMs);
        notes.push(`${engine} stop: ${stopped.ok ? "done" : stopped.error}`);
    }

    if (!(await clientEndedWithin(client, timeoutMs))) {
        problems.push(`${engine} run is still attached ${timeoutMs / 1000} s after ${action}`);
    }
    if (cid.id !== "") problems.push(...leftover(inspect(cid.id)));

    return { problems, notes };
}

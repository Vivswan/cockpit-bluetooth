/// <reference types="bun" />
// A container run attached, as the harness runners share it: the child's two output streams in a file this process
// owns, so the log is kept however the container ends; readiness, the page answering 200 before the deadline and
// before the client's end; and the teardown, which establishes facts about the container's end and decides nothing,
// so each runner judges them with one pure function and the unit tests run every step without an engine. The
// engine's commands come in as `run`. The client's end is observed by one listener from the spawn on and read through
// one accessor, `endOf`, which turns the event loop first.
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
/** The clients observed, each by the one listener `observe` attached; `endOf` reads what it recorded after a turn, `onEnd` hears it as it is recorded. */
const OBSERVERS = new WeakMap<Attached, Observer>();

/** What the decisions read of the attached client; a Bun.Subprocess has it all, and the unit tests fake it. */
export interface Attached {
    readonly exitCode: number | null;
    readonly signalCode: number | string | null;
    readonly exited: Promise<number>;
    kill(signal: "SIGTERM"): void;
}

/** reading.ts's `run`: a command to completion as a reading. */
export type Run = (command: string, args: string[], timeoutMs: number) => Reading<Output>;

/** The client's end as the one listener recorded it: its exit text (`exit 137`), or the observation that failed (`exited` rejected). */
export type End = { readonly exit: string } | { readonly unobserved: string };

/** What the one listener holds for a client: the end once recorded, the promise that settles then, and the listeners told in the recording step. */
interface Observer {
    end: End | null;
    readonly ended: Promise<void>;
    readonly listeners: ((end: End) => void)[];
}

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
    /** The run's unique name: what the engine is asked about once the cidfile gave no id. */
    readonly name: string;
    readonly client: Attached;
    /** The engine's cidfile: absent or empty until the container exists. */
    readonly cidfile: string;
    readonly run: Run;
    readonly timeoutMs: number;
}

/** The client's end within a bound: as recorded, or still attached at the deadline. */
type ClientEnd = End | "attached";

/** The inspect after the stop: absent once the engine said no such container, a state still there, or the error of a command that did not complete. */
type Absence = "absent" | { readonly state: string } | { readonly undecided: string };

/** The facts a teardown by id established, for `problemsOf` to judge; none is a verdict by itself. */
interface TornDownById {
    readonly by: "id";

    /** The cidfile's id, which every command named. */
    readonly id: string;

    /** The client's end as recorded when the stop went out, after the inspect before it; null when it was still attached then. */
    readonly endedBefore: End | null;

    /** The engine's word on the container before the stop: `running`, another state, or its error. */
    readonly stateBefore: string;

    /** The stop: done, or the error of one that failed or did not complete. */
    readonly stop: "done" | { readonly failed: string };

    /** The client's end by the deadline after the stop went out: the race's winner, so an exit after the deadline reads as attached; an end recorded before the stop stands. */
    readonly endedAfter: ClientEnd;

    /** The inspect after the stop, asked whatever the client did. */
    readonly after: Absence;
}

/** How a teardown by name went after SIGTERM: the client's exit seen by the deadline (the race's winner), and the engine's word by name asked then; or any other end, and the name unasked, since a hanging client's container may still be its own. */
type NameOutcome =
    | { readonly end: { readonly exit: string }; readonly after: Absence }
    | { readonly end: "attached" | { readonly unobserved: string }; readonly after: "unasked" };

/** The facts a teardown by name established, once the cidfile gave no id. */
interface TornDownByName {
    readonly by: "name";

    /** The run's unique name, which the one inspect named. */
    readonly name: string;

    /** Why the cidfile could not be read; null when it was absent or empty. */
    readonly cidfileUnreadable: string | null;

    /** The client's end as recorded before SIGTERM; null when it was still attached then. */
    readonly endedBefore: End | null;

    /** The client's end by the deadline after SIGTERM went out, paired with what the engine was asked. */
    readonly outcome: NameOutcome;
}

export type TornDown = TornDownById | TornDownByName;

/** The child's end as text (`exit 1`, `exit SIGKILL`), or null while it runs. */
function exitOf(child: Pick<Attached, "exitCode" | "signalCode">): string | null {
    if (child.exitCode === null && child.signalCode === null) return null;

    return `exit ${child.exitCode ?? child.signalCode}`;
}

/** The one listener on a client's end, attached at its first observation (the spawn, through `startCaptured`): it records the exit, or the observation's failure, where `endOf` and `onEnd` read. */
function observe(client: Attached): Observer {
    const known = OBSERVERS.get(client);
    if (known !== undefined) return known;

    const record = (end: End): void => {
        observer.end = end;
        for (const listener of observer.listeners) listener(end);
    };
    const observer: Observer = {
        end: null,
        ended: client.exited.then(
            (code) => record({ exit: exitOf(client) ?? `exit ${code}` }),
            (reason) => record({ unobserved: describe(reason) }),
        ),
        listeners: [],
    };
    OBSERVERS.set(client, observer);

    return observer;
}

/**
 * The client's end delivered to `listener` as the one observer records it, in that same microtask: before any reading
 * that waits a turn (`endOf`, a readiness poll's next look) can see it. A listener added after the end runs at once with it.
 */
export function onEnd(client: Attached, listener: (end: End) => void): void {
    const observer = observe(client);
    if (observer.end !== null) {
        listener(observer.end);
        return;
    }

    observer.listeners.push(listener);
}

/** Settles once the client's end is recorded; it carries nothing, `endOf` reads the end. */
export function endedOf(client: Attached): Promise<void> {
    return observe(client).ended;
}

/**
 * The client's end as recorded, or null while it is attached: the one reading of it. The event loop turns first,
 * since bun records a child's exit only then, and a synchronous command that outlived the child leaves it unrecorded
 * until the next turn (observed on Bun 1.4.4 and 1.4.5; the real-child tests pin both windows, a probe's and an
 * inspect's).
 */
export async function endOf(client: Attached): Promise<End | null> {
    const observer = observe(client);
    await Bun.sleep(0);

    return observer.end;
}

/** The client's end as a line: "podman run exit 137", or "podman run's end could not be observed: <reason>". */
export function endLine(clientName: string, end: End): string {
    if ("exit" in end) return `${clientName} ${end.exit}`;

    return `${clientName}'s end could not be observed: ${end.unobserved}`;
}

/** Starts `argv` with stdout and stderr on `log`, its end observed from now on; the parent's descriptor closes once the child holds its own. */
export function startCaptured(argv: readonly string[], log: string): Bun.Subprocess {
    const fd = openSync(log, "w");
    try {
        const child = Bun.spawn([...argv], { stdin: "ignore", stdout: fd, stderr: fd });
        observe(child);

        return child;
    } finally {
        closeSync(fd);
    }
}

/** The log's last LOG_TAIL_LINES lines, the ones a failure shows; a log that cannot be read is one line saying so, since a diagnostic never throws. */
export function logTail(log: string): string {
    try {
        return readFileSync(log, "utf8").trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n");
    } catch (error) {
        return `log unreadable: ${describe(error)}`;
    }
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

/** True when the client's end was recorded within `ms`, false when the delay passed first. */
function endedWithin(client: Attached, ms: number): Promise<boolean> {
    return Promise.race([endedOf(client).then(() => true), Bun.sleep(Math.max(ms, 0)).then(() => false)]);
}

/**
 * The end, by `deadline`, of a client still attached at dispatch: the race's winner is the fact, so an exit recorded
 * after the deadline reads as attached at it, and a deadline already passed is attached without a race. A recorded
 * end is never overwritten: the callers keep the one read before the dispatch.
 */
async function endBy(client: Attached, deadline: number): Promise<ClientEnd> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "attached";

    if (!(await endedWithin(client, remaining))) return "attached";

    return (await endOf(client)) ?? "attached";
}

function endedEarly({ clientName, url }: Readiness, end: End): Error {
    return new Error(`${endLine(clientName, end)} before ${url} answered`);
}

/**
 * Resolves once `url` answers HTTP 200 itself within the deadline; a refused connection, a redirect, or any other
 * status retries after a capped exponential delay. Each attempt is aborted when the readiness ends for any reason, so
 * no probe outlives it, and none goes through an HTTP_PROXY, which must never answer for the loopback. A 200 after
 * the deadline or after the client's end is no pass, and the client's end, read through `endOf` after each probe and
 * each delay, is the failure, with its reason in the log.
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
                probe(url, { redirect: "manual", signal: attempt.signal, proxy: false })
                    .then((response) => response.status)
                    .catch(() => 0),
                endedOf(client).then(() => null),
            ]);
            const end = await endOf(client);
            if (end !== null) throw endedEarly(readiness, end);
            if (status === 200 && Date.now() < deadline) return;
        } finally {
            clearTimeout(cutoff);
            attempt.abort();
        }

        await endedWithin(client, Math.min(delay, deadline - Date.now()));
        const end = await endOf(client);
        if (end !== null) throw endedEarly(readiness, end);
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

/** What an inspect found: absence is a completed inspect with a non-zero status whose error says no such container; a command that did not complete (a timeout, a launch failure: no status) decides nothing. */
function absence(inspected: Reading<Output>): Absence {
    if (inspected.ok) return { state: inspected.value.stdout };
    const absent = inspected.status !== null && inspected.status !== 0 && unknownContainer(inspected.error);

    return absent ? "absent" : { undecided: inspected.error };
}

/**
 * Ends the run's container, the one path for every end, and reports what it found, never a verdict: the client's
 * end as the stop went out (read after the inspect before it, which may have outlived the client), the container's
 * state before the stop and the stop's own result (by id), the client's end by the deadline counted from the stop's
 * or SIGTERM's going out (the race's winner is the fact), and the engine's word on the container afterwards.
 *
 * Without an id (never created, or removed already: podman takes the cidfile with a --rm container) there is no id
 * to stop by; the client is sent SIGTERM, and absence is established by the run's name, since podman registers a
 * container before it writes the cidfile. By name the engine is asked only once the client's exit was seen: a hanging
 * client's container may still be its own. By id it is asked either way.
 */
export async function stopContainer(teardown: Teardown): Promise<TornDown> {
    const { engine, name, client, run, timeoutMs } = teardown;
    const inspect = (identity: string): Reading<Output> =>
        run(engine, ["container", "inspect", "--format", "{{.State.Status}}", identity], timeoutMs);
    const cid = containerId(teardown.cidfile);

    if (cid.id === "") {
        const endedBefore = await endOf(client);
        const deadline = Date.now() + timeoutMs;
        // a client that ended between the reading and the signal takes it harmlessly: kill on an exited child does
        // not throw (observed on Bun 1.4.4 and 1.4.5)
        if (endedBefore === null) client.kill("SIGTERM");
        const end = endedBefore ?? (await endBy(client, deadline));
        const outcome: NameOutcome =
            typeof end === "object" && "exit" in end ? { end, after: absence(inspect(name)) } : { end, after: "unasked" };

        return { by: "name", name, cidfileUnreadable: cid.problem, endedBefore, outcome };
    }

    const inspected = inspect(cid.id);
    const stateBefore = inspected.ok ? inspected.value.stdout : inspected.error;
    const endedBefore = await endOf(client);
    const deadline = Date.now() + timeoutMs;
    const stopped = run(engine, ["stop", "--time", "0", cid.id], timeoutMs);
    const stop = stopped.ok ? "done" : { failed: stopped.error };
    const endedAfter = endedBefore ?? (await endBy(client, deadline));

    return { by: "id", id: cid.id, endedBefore, stateBefore, stop, endedAfter, after: absence(inspect(cid.id)) };
}

/** Whether the engine said no such container after the stop: what a runner strikes from its books by. */
export function containerGone(torn: TornDown): boolean {
    return torn.by === "id" ? torn.after === "absent" : torn.outcome.after === "absent";
}

/** The problems a client's end after the stop or SIGTERM leaves: still attached at the deadline, or unobservable; an exit leaves none. */
function endProblems(client: string, timeoutMs: number, action: string, end: ClientEnd): string[] {
    if (end === "attached") return [`${client} is still attached ${timeoutMs / 1000} s after ${action}`];

    return "exit" in end ? [] : [endLine(client, end)];
}

/** The problems the inspect after the stop leaves: a container still there, or a command that did not complete. */
function absenceProblems(after: Absence): string[] {
    if (typeof after !== "object") return [];

    return "state" in after ? [`the container is still there (${after.state})`] : [after.undecided];
}

/**
 * What fails a run, from the facts, the same for every runner: the container was running when the stop went out
 * and its client still attached (one that stopped, left, or outlived its client on its own is a failure, whatever the
 * run said), the stop completed, the client's exit was seen within the bound, and the engine had no container by the
 * identity afterwards. A cidfile that could not be read and a command that did not complete are failures too: a
 * reading without a completed command decides nothing. Each line names its fact.
 */
export function problemsOf(teardown: Teardown, torn: TornDown): string[] {
    const { engine, timeoutMs } = teardown;
    const client = `${engine} run`;
    const before = torn.endedBefore === null ? `${client} is still attached` : endLine(client, torn.endedBefore);
    const problems: string[] = [];
    if (torn.by === "id") {
        if (torn.endedBefore !== null) problems.push(`${before} before the stop`);
        if (torn.stateBefore !== "running") {
            problems.push(`the container was not running at teardown (${torn.stateBefore}); ${before}`);
        }
        if (torn.stop !== "done") problems.push(`${engine} stop failed: ${torn.stop.failed}`);
        problems.push(...endProblems(client, timeoutMs, "the stop", torn.endedAfter), ...absenceProblems(torn.after));

        return problems;
    }

    if (torn.cidfileUnreadable !== null) problems.push(torn.cidfileUnreadable);
    problems.push(`no container id at teardown (never created, or removed already); ${before}`);
    if (torn.outcome.after === "unasked") {
        problems.push(...endProblems(client, timeoutMs, "SIGTERM", torn.outcome.end));
        problems.push(`${torn.name} may still be there: unasked while its client's exit is not seen`);

        return problems;
    }

    problems.push(...absenceProblems(torn.outcome.after));

    return problems;
}

/** The teardown's one line when nothing failed: "stopped, podman run exit 137, gone". */
export function tornDownText(engine: string, torn: TornDown): string {
    const client = `${engine} run`;
    const end = torn.by === "id" ? torn.endedAfter : torn.outcome.end;
    const ended = end === "attached" ? `${client} still attached` : endLine(client, end);
    const stopped = torn.by === "id" && torn.stop === "done" ? "stopped" : "no id to stop by";

    return `${stopped}, ${ended}, ${containerGone(torn) ? "gone" : "not gone"}`;
}

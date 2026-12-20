// The developer session: it owns the lifecycle driver and the panel's commands, decides the exit code once, and ends
// everything it started. Ownership: a container's identity is the ID its cidfile gave; the harness's run labels name
// this checkout, the kind and the harness port it serves, its own label the panel port of its session; every owned ID
// is removed at the end of every session and before the next run, never trusted to `--rm`; a client that leaves its
// container running is caught by observation (container.ts) and the session exits 1. The bound: one deadline for the
// whole shutdown (SHUTDOWN_DEADLINE_MS) from the moment it is requested, the removal by ID included; past it the
// lifecycle is closed, the child killed unless its exit is on record, every command still running aborted, and what
// the removal could not take is named, for the next session's preflight to remove by label and ID.
import { aborted } from "node:util";

import { describe } from "../../test/harness/describe";
import type { Reading } from "../../test/harness/reading";
import { type Cause, type CleanupOutcome, type ContainerEngine, HarnessContainer, type Leftover, type Shown } from "./container";

const PROBE_TIMEOUT_MS = 1_000;

// the e2e runner's bound on an engine command (run.mts STOP_TIMEOUT_MS), here the whole shutdown's
export const SHUTDOWN_DEADLINE_MS = 30_000;

const ENDING = "the session is ending";

// only the literal words: any other way of detaching is caught when the client leaves the container running
const DETACH_WORDS = new Set(["-d", "--detach"]);

/** What a probe of a panel port found: a panel (or anything else) answering, nothing listening, or no answer in time. */
export type Probe = "answers" | "free" | "unknown";

/** The preflight's line for a PODMAN_RUN_ARGS word that asks to detach in so many words; podman parses the rest. */
function detachRefusal(args: readonly string[]): string | undefined {
    if (args.some((word) => DETACH_WORDS.has(word))) {
        return "PODMAN_RUN_ARGS asks for --detach; the session runs the container attached, since the client's exit is the container's end";
    }

    return undefined;
}

/** Whether a PANEL_PORT names one port: 0 would let the panel bind anywhere, and the container's label would not name it. */
export function validPort(port: number): boolean {
    return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/**
 * Probes a panel port on the loopback through the panel's static alive route, which touches no engine: an HTTP
 * answer of any kind (a redirect included, followed nowhere) is a listener, a refused connection is a free port, and
 * anything else (a listener that never answers, the timeout) is unknown, which is no proof of a free port. No proxy:
 * an HTTP_PROXY in the environment must never answer for the loopback.
 */
export async function panelAnswers(port: number, { timeoutMs = PROBE_TIMEOUT_MS, signal }: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<Probe> {
    try {
        const bound = signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]);
        await fetch(`http://127.0.0.1:${port}/alive`, { signal: bound, proxy: false, redirect: "manual" });
        return "answers";
    } catch (error) {
        return (error as { code?: string }).code === "ECONNREFUSED" ? "free" : "unknown";
    }
}

/** The session's knobs as given. */
export interface Preflight {
    /** PODMAN_RUN_ARGS, word by word */
    readonly runArgs: readonly string[];

    /** HARNESS_PORT, Cockpit's */
    readonly harnessPort: number;

    /** PANEL_PORT, or HARNESS_PORT + 1 */
    readonly panelPort: number;

    /** PANEL_PORT as the environment gave it; undefined when the port is the computed default */
    readonly panelPortText: string | undefined;
}

declare const VALID_KNOBS: unique symbol;

/** The knobs `validKnobs` passed: the one shape the preflight and the clearance take, so the rules run once. */
export type ValidPreflight = Preflight & { readonly [VALID_KNOBS]: true };

/** The knobs' rules, once: no detach asked for in so many words, both ports valid and apart; the refusal's line, or the knobs as the preflight takes them. */
export function validKnobs(input: Preflight): { readonly refused: string } | { readonly knobs: ValidPreflight } {
    const refused = knobsRefusal(input);

    return refused === undefined ? { knobs: input as ValidPreflight } : { refused };
}

/** What the preflight asks the world: the panel port's probe, the engine's list of the dev containers for the harness port, and whether the harness port is free once they are gone. */
export interface Probes {
    readonly probe: (port: number) => Promise<Probe>;
    readonly leftovers: (harnessPort: number) => Promise<Leftover[]>;
    readonly free: (port: number) => Promise<Reading<string>>;
}

/** The preflight's verdict: the line that refuses the start, or the IDs of the leftovers to remove before it. */
export type Verdict = { readonly refused: string } | { readonly remove: readonly string[] };

/** The one line a signal before the session exists ends main with. */
export const STOPPING_EARLY = "stopping before the session began";


/**
 * The preflight as one cancellable unit: its decision, then the removals it calls for, all under `signal`; the line
 * that refuses the start, or undefined when the session may begin. A signal anywhere in it (before the session
 * exists) is the stopping line, never an engine failure; an engine failure without one is the caller's to throw.
 */
export async function clearance(input: ValidPreflight, probes: Probes, remove: (id: string) => Promise<void>, signal: AbortSignal): Promise<string | undefined> {
    try {
        const verdict = await preflight(input, probes);
        if ("refused" in verdict && !signal.aborted) {
            return verdict.refused;
        }

        for (const id of "remove" in verdict && !signal.aborted ? verdict.remove : []) {
            await remove(id);
        }

        // the harness port once this port's leftovers are gone: anything else holding it refuses the start, in the harness's
        // words; a signal that fired skips the probe, and one that fires during it ends the wait (the late answer is dropped)
        if (!signal.aborted) {
            const free = await Promise.race([probes.free(input.harnessPort), aborted(signal, signal).then(() => "aborted" as const)]);
            if (free !== "aborted" && !free.ok) {
                return free.error;
            }
        }
    } catch (error) {
        if (!signal.aborted) {
            throw error;
        }
    }

    return signal.aborted ? STOPPING_EARLY : undefined;
}

/** A probe's verdict as the refusal line's words, or undefined for a free port. */
function portTaken(probe: Probe, port: number): string | undefined {
    if (probe === "answers") {
        return `a panel answers on port ${port} already`;
    }

    return probe === "unknown" ? `port ${port} did not answer within a second` : undefined;
}

/** The knobs alone, before any engine is asked: no detach asked for in so many words, and a panel port the developer picked (never 0: Bun would bind anywhere and the label would not name it). */
function knobsRefusal(input: Preflight): string | undefined {
    const detach = detachRefusal(input.runArgs);
    if (detach !== undefined) {
        return detach;
    }

    // both ports valid first (the container's labels name them, and Cockpit's URL carries the harness port), then apart
    if (!validPort(input.harnessPort)) {
        return `the harness port is ${input.harnessPort}; HARNESS_PORT is a number from 1 to 65535`;
    }

    if (!validPort(input.panelPort)) {
        const given = input.panelPortText === undefined ? `${input.panelPort} (HARNESS_PORT + 1)` : input.panelPortText;
        return `the panel port is ${given}; PANEL_PORT is a number from 1 to 65535, since the container's label names it`;
    }

    // the panel on Cockpit's port would answer Cockpit's readiness probe itself
    if (input.panelPort === input.harnessPort) {
        return `the panel port equals the harness port (${input.harnessPort}): the panel would answer Cockpit's readiness probe; pick another PANEL_PORT`;
    }

    return undefined;
}

/**
 * What must hold before anything starts, the knobs validated already: this session's panel port free, and no dev
 * container for this harness port still running for a session that answers (its label names the panel port to
 * probe). Ownership travels with the container, so a second session on another panel port is refused too; the
 * leftovers of earlier runs are removed by ID before the start.
 */
export async function preflight(input: ValidPreflight, probes: Probes): Promise<Verdict> {
    const own = portTaken(await probes.probe(input.panelPort), input.panelPort);
    if (own !== undefined) {
        return { refused: `${own}; pick another PANEL_PORT` };
    }

    const leftovers = await probes.leftovers(input.harnessPort);
    for (const leftover of leftovers) {
        if (leftover.status === "running" && leftover.panel !== undefined) {
            const theirs = portTaken(await probes.probe(leftover.panel), leftover.panel);
            if (theirs !== undefined) {
                return { refused: `container ${leftover.id} is running for another session on port ${input.harnessPort}: ${theirs}; stop that session first` };
            }
        }
    }

    return { remove: leftovers.map((leftover) => leftover.id) };
}

/** What the session ends with: the deadline, and the controller whose signal ends every command still running at it. */
export interface Deadline {
    readonly ms: number;
    readonly abort: AbortController;
}

/** One owned container's state after the end-of-session removal, as the terminal gets it. */
function cleanupLine(outcome: CleanupOutcome): string {
    const removal = outcome.removal === undefined ? [] : [`the removal failed (${outcome.removal})`];
    if (outcome.presence === "present") {
        return [...removal, "still there"].join("; ");
    }

    if (outcome.presence === "absent") {
        return [...removal, "gone all the same"].join("; ");
    }

    return [...removal, `whether it is still there is unknown (${outcome.presence.failure})`].join("; ");
}

/** The line the terminal gets for a container's end of its own whose exit was seen. */
function causeLine(cause: { readonly exit: string } | { readonly abandoned: string }): string {
    if ("exit" in cause) {
        return `the container's client ended: ${cause.exit}`;
    }

    return `the attached client left while container ${cause.abandoned} was still running (a detached run?); it was stopped and removed`;
}

export class Session implements AsyncDisposable {
    /** The lifecycle driver the session owns and ends. */
    readonly harness: HarnessContainer;

    /** behind `done`: settled once, by the shutdown or by a code decided before one began */
    private readonly outcome = Promise.withResolvers<number>();

    /** the panel's commands still running, each with its name: the shutdown waits on them, the deadline names them */
    private readonly outstanding = new Map<Promise<unknown>, string>();

    /** the shutdown in flight, which every later `begin` joins */
    private ending: Promise<number> | undefined;

    /** the container's own end or its stranding was reported, so a start-up failure adds no line */
    private reported = false;

    /** an end that makes the session's code 1 whatever the shutdown says: abandoned by its client, or its exit unobservable */
    private fatal = false;

    /** the reason reported already (the start-up failure's, or the loss a stranding or an end named), so a later report of the same adds its disposition alone: one loss line per session */
    private named: string | undefined;

    constructor(
        private readonly engine: ContainerEngine,
        private readonly report: (text: string) => void,
        onShown: (shown: Shown) => void,
        private readonly deadline: Deadline = { ms: SHUTDOWN_DEADLINE_MS, abort: new AbortController() },
    ) {
        this.harness = new HarnessContainer(engine, {
            ended: (cause) => this.ended(cause),
            stranded: ({ lost, reason }) => {
                this.report(this.lossLine(lost, reason));
                this.reported = true;
                this.decide(1);
            },
            notice: report,
            shown: onShown,
        });
    }

    /** The session's exit code: 1 once the container's own end or its stranding (observation lost, the ID kept) was reported, else the shutdown's. */
    get done(): Promise<number> {
        return this.outcome.promise;
    }

    /** The shutdown's outcome once one began; undefined before. */
    get shutdown(): Promise<number> | undefined {
        return this.ending;
    }

    /**
     * Runs one of the panel's commands, tracked so the shutdown waits for it, under the signal that ends it at the
     * deadline; refused once the shutdown began.
     *
     * @throws {Error} the session is ending
     */
    command<T>(name: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
        if (this.ending !== undefined) {
            return Promise.reject(new Error(ENDING));
        }

        const work = run(this.deadline.abort.signal);
        this.outstanding.set(work, name);
        void work.finally(() => this.outstanding.delete(work)).catch(() => undefined);

        return work;
    }

    /** `work`'s value, or the session's exit code when the session ends first, so nothing waits past the shutdown. */
    untilDone<T>(work: Promise<T>): Promise<{ readonly value: T } | { readonly ended: number }> {
        return Promise.race([work.then((value) => ({ value })), this.done.then((ended) => ({ ended }))]);
    }

    /** Begins the shutdown, or joins the one in flight; its code is the session's, known once the panel's commands settled too. */
    begin(): Promise<number> {
        this.ending ??= this.end();
        void this.ending.then((code) => this.outcome.resolve(code));

        return this.ending;
    }

    /**
     * The whole shutdown, the graceful phase then the removal by ID, under one deadline past which only the kill's
     * reading (endOf's turn) is awaited; the code is the stop's only when every part went cleanly, else 1.
     */
    private async end(): Promise<number> {
        const deadline = Bun.sleep(this.deadline.ms).then(() => "deadline" as const);
        const graceful = Promise.all([this.harness.end(), Promise.allSettled([...this.outstanding.keys()])]).then(([code]) => ({ code }));
        const first = await Promise.race([graceful, deadline]);
        if (first === "deadline") {
            // the deadline during the graceful phase: a loss the lifecycle still holds (its disposition never came) is named
            // with the deadline's line, once; the removal left unrun and its targets named
            const loss = this.harness.loss;
            const { killed, pending } = await this.expire();
            // the containers still owed a removal: one removed before a restart is neither removed again nor confirmed absent; the end's
            // removal (rm --ignore) tolerates one gone meanwhile
            const owned = this.engine.owned();
            const removal = owned.length === 0 ? "no container to remove by ID" : `the removal by ID of ${owned.join(", ")} did not run`;
            const line = `the shutdown passed ${this.deadline.ms / 1000} s: ${killed ? "SIGKILL requested for the container's client" : "no client left to kill"}; ${pending.length} panel command(s) aborted (${pending.join(", ")}); ${removal}`;
            this.report(loss === undefined ? line : this.lossLine(loss, line));

            return 1;
        }

        const removal = this.engine.cleanup().then(
            (outcomes) => ({ outcomes }),
            (error: unknown) => ({ failure: describe(error) }),
        );
        const second = await Promise.race([removal, deadline]);
        if (second === "deadline") {
            // the deadline during the removal: its outcome, whenever it comes, is nobody's; what it was removing named
            const { killed } = await this.expire();
            this.report(`the shutdown passed ${this.deadline.ms / 1000} s during the removal by ID of ${this.engine.owned().join(", ")}: its commands aborted; ${killed ? "SIGKILL requested for the container's client" : "no client left to kill"}`);

            return 1;
        }

        // the removal done in time speaks; a client still attached to a container it left is killed, so a refused stop never leaves the session's child behind
        const unclean = this.reportRemoval(second);
        if (unclean > 0) {
            await this.harness.abandon();
        }

        return unclean === 0 && !this.fatal ? first.code : 1;
    }

    /**
     * Past the deadline: the lifecycle closed before anything is awaited, so no late answer acts; the client killed
     * unless its exit is on record (endOf's turn, the one wait); the panel commands still pending read then; every
     * command still running sent its abort last, so the kill precedes it.
     */
    private async expire(): Promise<{ readonly killed: boolean; readonly pending: string[] }> {
        this.harness.close();
        const killed = await this.harness.abandon();
        const pending = [...this.outstanding.values()];
        this.deadline.abort.abort();

        return { killed, pending };
    }

    /** What the removal that beat the deadline says: its failure, or each owned container not confirmed absent; the count of those, a failure counting one. */
    private reportRemoval(removal: { readonly outcomes: CleanupOutcome[] } | { readonly failure: string }): number {
        if ("failure" in removal) {
            this.report(`the end-of-session removal failed: ${removal.failure}`);

            return 1;
        }

        const unclean = removal.outcomes.filter((outcome) => outcome.removal !== undefined || outcome.presence !== "absent");
        for (const outcome of unclean) {
            this.report(`container ${outcome.id} after the end: ${cleanupLine(outcome)}`);
        }

        return unclean.length;
    }

    /** The exit code a start-up failure means: the shutdown's when one began; else 1, reported here unless the container's own end already was. */
    failed(error: unknown): Promise<number> {
        if (this.ending !== undefined) {
            return this.ending;
        }

        if (this.reported) {
            return this.done;
        }

        this.named = error instanceof Error ? error.message : describe(error);
        this.report(describe(error));

        return Promise.resolve(1);
    }

    /** A disposition with its loss: the loss named the first time only, the disposition every time. */
    private lossLine(lost: string, disposition: string): string {
        if (lost === this.named) {
            return disposition;
        }

        this.named = lost;

        return `${lost}; ${disposition}`;
    }

    /**
     * A container that went on its own: reported once (a loss named already adds its outcome alone), and 1 unless a
     * shutdown owns the code; one abandoned by its client, or whose exit could not be observed, makes the session's
     * code 1 either way.
     */
    private ended(cause: Cause): void {
        if (cause === "stopped") {
            return;
        }

        this.report("lost" in cause ? this.lossLine(cause.lost, cause.outcome) : causeLine(cause));
        this.reported = true;
        if (!("exit" in cause)) {
            this.fatal = true;
        }

        this.decide(1);
    }

    private decide(code: number): void {
        if (this.ending === undefined) {
            this.outcome.resolve(code);
        }
    }

    async [Symbol.asyncDispose](): Promise<void> {
        await this.begin();
    }
}

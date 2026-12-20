// The fake engine the driver and the session are tested against: every answer the test gives by hand, per container,
// and a second command while one is out refused, which the lifecycle promises never to send.
import { type Cause, type Child, type CleanupOutcome, type ContainerEngine, type ContainerState, HarnessContainer, type Shown, type Stranding } from "../../../../scripts/dev/container";

/** The fake's child: `exited` counts its reads, so a test can pin the one observer (test/harness/attached.ts) as its only reader. */
export type FakeChild = Child & { readonly exitedReads: number };

/** An attached child as the engine's `run` returns it: never ends unless `exited` says so; nothing reads its kill. */
export function childAt(cidfile: string, exited: Promise<number> = new Promise(() => undefined), onKill: (signal: string) => void = () => undefined): FakeChild {
    let reads = 0;

    return {
        cidfile,
        get exited() {
            reads += 1;
            return exited;
        },
        get exitedReads() {
            return reads;
        },
        exitCode: null,
        signalCode: null,
        kill: onKill,
    };
}

/**
 * One container the fake engine knows: what the test did to it, and the answers the driver still awaits.
 *
 * creationFailed  -> the creation rejected: the cidfile could not be read
 * running         -> false once stopped or removed, still true for a detached one after its client left
 * saidStopped     -> the engine's word was "stopped" (there, not running). With `exists`, the driver owes it a removal by ID
 * removedById     -> a removal by ID succeeded, before a later run or a reclaim: the real binding records it and names the container no more
 * ready           -> the readiness probe answered yes: the one way the driver may call the container running
 * readyCalls      -> how many times the driver awaited its readiness: one observer per child
 */
export interface Record {
    readonly child: FakeChild;
    readonly id: string;
    readonly creation: ReturnType<typeof Promise.withResolvers<string | undefined>>;
    readonly readiness: ReturnType<typeof Promise.withResolvers<void>>;
    readonly exit: ReturnType<typeof Promise.withResolvers<number>>;
    created: boolean;
    creationFailed: boolean;
    killed: string | false;
    kills: number;
    exists: boolean;
    running: boolean;
    saidStopped: boolean;
    removedById: boolean;
    alive: boolean;
    lost: boolean;
    readyAnswered: boolean;
    ready: boolean;
    readyCalls: number;
    stopCalls: number;
    stop: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    state: ReturnType<typeof Promise.withResolvers<ContainerState>> | undefined;
    reclaim: ReturnType<typeof Promise.withResolvers<void>> | undefined;
}

/** A fresh container for the fake engine, nothing answered yet; its promises never reject unhandled. */
function newRecord(id: string): Record {
    const exit = Promise.withResolvers<number>();
    exit.promise.catch(() => undefined);
    const record: Record = {
        child: childAt(`${id}.cid`, exit.promise, (signal) => {
            record.killed = signal;
            record.kills += 1;
        }),
        id,
        creation: Promise.withResolvers<string | undefined>(),
        readiness: Promise.withResolvers<void>(),
        exit,
        created: false,
        creationFailed: false,
        killed: false,
        kills: 0,
        exists: false,
        running: false,
        saidStopped: false,
        removedById: false,
        alive: true,
        lost: false,
        readyAnswered: false,
        ready: false,
        readyCalls: 0,
        stopCalls: 0,
        stop: undefined,
        state: undefined,
        reclaim: undefined,
    };
    record.readiness.promise.catch(() => undefined);

    return record;
}

interface Wire {
    /** the command out at the engine, if any: the fake refuses a second one, which the lifecycle promises never to send */
    inflight: Record | undefined;

    /** the answers that failed a command or a wait */
    failures: number;
}

/** What the fake's end-of-session removal did and found; a test sets what it leaves behind and which removals fail. */
interface Cleanup {
    /** the IDs removed, at the session's end or before a run */
    readonly removed: string[];

    /** the IDs the fake reports as still there */
    leaves: string[];

    /** the IDs whose end-of-session removal fails, with the engine's words */
    failures: { [id: string]: string };

    /** how many times the session's end asked for the removal */
    calls: number;

    /** the IDs whose removal before the next run fails, with the engine's words */
    removalFails: { [id: string]: string };
}

/** The containers still owed a removal: created, and not yet removed by ID; what run(), cleanup() and owned() act on, as the real binding's ownedBy. */
function ownedRecords(records: Record[]): Record[] {
    return records.filter((candidate) => candidate.created && !candidate.removedById);
}

/**
 * The removals before a run, each an awaited command, as the real engine does: the containers still owed one go by ID;
 * one removed before an earlier restart is asked nothing again. A removal set to fail throws, as the real binding's does.
 */
async function removePrevious(records: Record[], log: string[], cleanup: Cleanup): Promise<void> {
    for (const previous of ownedRecords(records)) {
        await Promise.resolve();
        log.push(`remove ${previous.id}`);
        const failure = cleanup.removalFails[previous.id];
        if (failure !== undefined) {
            throw new Error(failure);
        }
        if (previous.exists) {
            previous.exists = false;
            previous.running = false;
            cleanup.removed.push(previous.id);
        }
        previous.removedById = true;
    }
}

function engineOver(records: Record[], wire: Wire, log: string[], cleanup: Cleanup): ContainerEngine {
    const byId = (id: string): Record => {
        const found = records.find((record) => record.id === id);
        if (found === undefined) throw new Error(`no container ${id}`);
        return found;
    };
    const oneAtATime = (record: Record): void => {
        if (wire.inflight !== undefined) throw new Error(`a command for ${wire.inflight.id} is still out`);
        wire.inflight = record;
    };

    return {
        async run(user) {
            await removePrevious(records, log, cleanup);
            log.push(`run ${user}`);
            const record = newRecord(`id${records.length + 1}`);
            records.push(record);
            return record.child;
        },
        ready() {
            log.push("ready?");
            const last = records.at(-1);
            if (last === undefined) throw new Error("ready() before any run");
            last.readyCalls += 1;
            return last.readiness.promise;
        },
        created(child) {
            const record = records.find((candidate) => candidate.child === child);
            if (record === undefined) throw new Error("created() asked about an unknown child");
            return record.creation.promise;
        },
        stop(id) {
            const record = byId(id);
            oneAtATime(record);
            log.push(`stop ${id}`);
            record.stopCalls += 1;
            record.stop = Promise.withResolvers<void>();
            return record.stop.promise;
        },
        state(id) {
            const record = byId(id);
            oneAtATime(record);
            log.push(`state? ${id}`);
            record.state = Promise.withResolvers<ContainerState>();
            return record.state.promise;
        },
        reclaim(id) {
            const record = byId(id);
            oneAtATime(record);
            log.push(`reclaim ${id}`);
            record.reclaim = Promise.withResolvers<void>();
            return record.reclaim.promise;
        },
        async cleanup() {
            cleanup.calls += 1;
            log.push("cleanup");
            const outcomes: CleanupOutcome[] = [];
            for (const record of ownedRecords(records)) {
                const failure = cleanup.failures[record.id];
                if (failure === undefined && record.exists) {
                    record.exists = false;
                    record.running = false;
                    cleanup.removed.push(record.id);
                }
                const presence = cleanup.leaves.includes(record.id) || failure !== undefined ? "present" : "absent";
                outcomes.push({ id: record.id, removal: failure, presence });
            }
            return outcomes;
        },
        owned() {
            return ownedRecords(records).map((record) => record.id);
        },
    };
}

/** A readiness still awaited when the child ended fails, as the real probe's does. */
function endReadiness(record: Record): void {
    if (!record.readyAnswered) {
        record.readyAnswered = true;
        record.readiness.reject(new Error("podman run ended before Cockpit answered"));
    }
}

/** What happens to a container and its child, by the test's hand: its creation, Cockpit's answer, its end in each of its ways; none of it answers a command. */
function happenings(wire: Wire) {
    return {
        create: (record: Record) => {
            record.created = true;
            record.exists = true;
            record.running = true;
            record.creation.resolve(record.id);
        },
        failCreation: (record: Record, error: Error) => {
            wire.failures += 1;
            record.creationFailed = true;
            record.creation.reject(error);
        },
        answer: (record: Record) => {
            record.readyAnswered = true;
            record.ready = true;
            record.readiness.resolve();
        },
        fail: (record: Record, error: Error) => {
            wire.failures += 1;
            record.readyAnswered = true;
            record.readiness.reject(error);
        },
        // the engine's order on a child's end: the exit observer first, then the creation poll, then the readiness
        // probe, which lifecycle.ts's waitForReady ends with the client
        die: (record: Record, code: number) => {
            record.alive = false;
            record.exists = false;
            record.running = false;
            record.exit.resolve(code);
            record.creation.resolve(record.created ? record.id : undefined);
            endReadiness(record);
        },
        /** the container ends but stays (a run without --rm): its client exits, the container is there, stopped */
        dieKeeping: (record: Record, code: number) => {
            record.alive = false;
            record.running = false;
            record.exit.resolve(code);
            record.creation.resolve(record.created ? record.id : undefined);
            endReadiness(record);
        },
        /** the client exits while the container runs on (a detached run, a client crash) */
        detach: (record: Record) => {
            record.alive = false;
            record.exit.resolve(0);
            record.creation.resolve(record.created ? record.id : undefined);
            endReadiness(record);
        },
        /** a container nobody observes any more (its client left, or its exit observation was lost) ends on its own: removed by --rm, or kept */
        endsUnseen: (record: Record, kept: boolean) => {
            record.running = false;
            if (!kept) {
                record.exists = false;
            }
        },
        loseExit: (record: Record, error: Error) => {
            record.alive = false;
            record.lost = true;
            record.exit.reject(error);
            record.creation.resolve(record.created ? record.id : undefined);
            endReadiness(record);
        },
    };
}

/** The engine's answers to the command in flight, by the test's hand: each settles it one way. */
function answers(wire: Wire) {
    /** Settles the command in flight for `record`, both kinds, both ways. */
    const settle = (record: Record, answer: () => void): void => {
        if (wire.inflight !== record) throw new Error("answering a command that is not out");
        wire.inflight = undefined;
        answer();
        record.stop = undefined;
        record.state = undefined;
        record.reclaim = undefined;
    };

    return {
        stopOk: (record: Record) => {
            settle(record, () => {
                record.exists = false;
                record.running = false;
                record.stop?.resolve();
            });
        },
        /** the stop agreed to, but the container stays (a run without --rm): stopped, still there */
        stopOkKeeping: (record: Record) => {
            settle(record, () => {
                record.running = false;
                record.stop?.resolve();
            });
        },
        stopRefused: (record: Record, error: Error) =>
            settle(record, () => {
                wire.failures += 1;
                record.stop?.reject(error);
            }),
        /** the state question's three answers and its failure */
        stillRunning: (record: Record) => settle(record, () => record.state?.resolve("running")),
        stopped: (record: Record) =>
            settle(record, () => {
                record.saidStopped = true;
                record.state?.resolve("stopped");
            }),
        gone: (record: Record) => settle(record, () => record.state?.resolve("gone")),
        stateUnknown: (record: Record, error: Error) =>
            settle(record, () => {
                wire.failures += 1;
                record.state?.reject(error);
            }),
        reclaimed: (record: Record) =>
            settle(record, () => {
                record.exists = false;
                record.running = false;
                record.removedById = true;
                record.reclaim?.resolve();
            }),
        reclaimFailed: (record: Record, error: Error) =>
            settle(record, () => {
                wire.failures += 1;
                record.reclaim?.reject(error);
            }),
    };
}

/** An engine whose every answer the test gives by hand, per container, and which refuses a second command while one is out. */
export function fakeEngine() {
    const records: Record[] = [];
    const log: string[] = [];
    const wire: Wire = { inflight: undefined, failures: 0 };
    const cleanup: Cleanup = { removed: [], leaves: [], failures: {}, calls: 0, removalFails: {} };
    const engine = engineOver(records, wire, log, cleanup);

    const current = (): Record => {
        const last = records.at(-1);
        if (last === undefined) throw new Error("no container was run");
        return last;
    };

    return {
        engine,
        log,
        records,
        cleanup,
        current,
        get inflight() {
            return wire.inflight;
        },
        /** how many answers failed a command or a wait: each is at most one report nobody awaited */
        get failures() {
            return wire.failures;
        },
        ...happenings(wire),
        ...answers(wire),
    };
}

export type Fake = ReturnType<typeof fakeEngine>;

/** A cause as one line, for the test's log of ends. */
function causeText(cause: Cause): string {
    if (cause === "stopped") {
        return cause;
    }

    if ("exit" in cause) {
        return cause.exit;
    }

    if ("abandoned" in cause) {
        return `abandoned: ${cause.abandoned}`;
    }

    return `lost: ${cause.lost}; ${cause.outcome}`;
}

export function harnessWith(fake: Fake): { harness: HarnessContainer; ends: string[]; notices: string[]; stranded: string[]; phases: string[] } {
    const ends: string[] = [];
    const notices: string[] = [];
    const stranded: string[] = [];
    const phases: string[] = [];
    const reports = {
        ended: (cause: Cause) => void ends.push(causeText(cause)),
        notice: (text: string) => void notices.push(text),
        stranded: ({ lost, reason }: Stranding) => void stranded.push(`${lost}; ${reason}`),
        // the phases as they change; what else the lifecycle shows (retryable, the reason) the session tests read off the harness
        shown: (shown: Shown) => {
            if (phases.at(-1) !== shown.phase) phases.push(shown.phase);
        },
    };
    return { harness: new HarnessContainer(fake.engine, reports), ends, notices, stranded, phases };
}

/** A macrotask turn, so every promise reaction the last answer caused has run. */
export async function flush(): Promise<void> {
    await Bun.sleep(0);
    await Bun.sleep(0);
}

/** Starts a container and brings it up, the way the session does. */
export async function up(fake: Fake, harness: HarnessContainer, user: "root" | "limited" = "root"): Promise<Record> {
    const started = harness.start(user);
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.answer(record);
    await started;
    return record;
}

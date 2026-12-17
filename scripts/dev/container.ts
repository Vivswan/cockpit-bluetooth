// The one harness container of a developer session: a pure reducer over events moves it between absent, spawning,
// starting, running, verifying, reclaiming, stopping, draining and ended (the comment above `State` says what each
// is); a thin driver dispatches the events, performs the effects the reducer asks for against a small engine
// interface, and exposes the state. Every command after the spawn (the stop, the state check, the removal, the
// panel's exec) names the container by the ID its cidfile gave, never by name, and the lifecycle keeps one in flight
// at a time. A container the engine cannot account for is stranded: its exit observation lost, its ID kept (it may
// still run), so a stop can try again and the end removes it. dev.mts binds the engine to podman, the unit tests to
// a fake and to event sequences, hand-written and generated.
import { randomBytes } from "node:crypto";
import { dequal } from "dequal/lite";

import { type Attached, containerId, endedOf, endOf, onEnd, unknownContainer, waitForReady } from "../../test/harness/attached";
import { type Engine, type HarnessImage, READY_TIMEOUT_MS, READY_URL, ROOT, RUN_KNOBS, type RunKnobs, runArgs, runLabels } from "../../test/harness/container/engine";
import type { SessionUser } from "../../test/harness/container/session-user";
import { SYSFS_CLASS_IN_CONTAINER } from "../../test/harness/container/sysfs";
import { describe } from "../../test/harness/describe";
import { forEachLine, type Outcome, runDetached } from "./util";

// The page is the checkout's dist/, which build.js removes and recreates on every build; a bind mount of dist/
// itself would keep the removed directory, so the mount is the checkout and the container follows the path.
const TREE_IN_CONTAINER = "/src/tree";
// where entrypoint.sh sends the mock's call log in login mode; a host file is mounted there, so the panel tails it
// with no exec session in the container (one open at stop time blocks the container's removal on some hosts)
const MOCK_LOG_IN_CONTAINER = "/run/dbusmock.log";
const STOPPED_BEFORE_READY = "the container was stopped before Cockpit answered";
// the labels a dev container carries: the harness's run labels (the checkout's, the run's for this checkout, kind dev
// and the harness port it serves, which a later session on that port lists by, and the owner's pid) and the panel port
// of the session that owns it (what that session probes); its name is unique per run, its identity the ID
const PANEL_LABEL = "cockpit-bluetooth-dev-panel";
const LEFTOVERS_FORMAT = `{{.ID}} {{.State}} {{.Label "${PANEL_LABEL}"}}`;
export const NO_ID = "the container has no ID: its child ended before the engine wrote one";
const ENDING = "the session is ending";
// the cidfile is written at creation, moments after the spawn; the poll doubles from a quick look to a cap
const CIDFILE_POLL_MS = [20, 40, 80, 160, 320, 500];
export const CLIENT_LEFT = "the attached client left while the container was still running (a detached run?)";
// What became of a container whose exit could not be observed: the engine's word on it, after the reason it could not.
const GONE_UNSEEN = "the container is gone";
const STOPPED_UNSEEN = "it was found stopped and removed by ID";
const NO_ID_AFTER_TERMINATE = "it was told to end and no ID came for it";
/** Why an exit can no longer be observed once it was: the engine's word afterwards left the ID owned. */
const EXITED_ALREADY = "the container's client exited already";
const LAST_POLL = CIDFILE_POLL_MS.length - 1;

/** The attached engine child whose exit is the container's end (or the client's alone), and the file the engine writes its ID to. */
export interface Child extends Attached {
    readonly cidfile: string;
    kill(signal: "SIGTERM" | "SIGKILL"): void;
}

/** What the lifecycle asks of the container engine; every command after `run` names the container by ID. */
export interface ContainerEngine {
    /** Starts the container for `user`, attached, with a fresh cidfile, once the previous owned containers are removed by ID; rejects when that removal or the spawn fails. */
    run(user: SessionUser): Promise<Child>;

    /** Resolves once Cockpit answers; rejects when it never does, or when the child ends first. */
    ready(child: Child): Promise<void>;

    /** The container's ID once the engine created it, or undefined once the child is gone without one; rejects when the cidfile cannot be read. */
    created(child: Child): Promise<string | undefined>;

    /** Asks the engine to stop the container; resolves when it agreed, rejects when it refused. */
    stop(id: string): Promise<void>;

    /** The container's state by ID: running, there but not running (stopped and not removed), or gone; rejects when the engine cannot tell. */
    state(id: string): Promise<ContainerState>;

    /** Stops and removes the container by ID, whatever its state; rejects when the engine refused. */
    reclaim(id: string): Promise<void>;

    /** The end of the session: every container still owed a removal removed by force, by ID; what each removal and the presence check after it said. */
    cleanup(): Promise<CleanupOutcome[]>;

    /**
     * What the end's removal would take: the containers still owed one, each by ID, or by its cidfile when the ID could
     * not be read; named when the deadline leaves the removal unrun. One removed before a restart is neither removed
     * again nor confirmed absent.
     */
    owned(): readonly string[];
}

/** One owned container at the end of the session: the removal's failure, if it failed, and the presence check after it. */
export interface CleanupOutcome {
    readonly id: string;
    readonly removal: string | undefined;
    readonly presence: Presence;
}

/** What an engine's presence check said: the container is there, gone, or the engine could not tell. */
export type Presence = "present" | "absent" | { readonly failure: string };

/** What the engine's state check said about a container by ID. */
export type ContainerState = "running" | "stopped" | "gone";

/**
 * What binds a podman or docker engine to `bun run dev`'s container: the engine, the image and the container's name;
 * the login the container creates as `user:password`; the host file that receives the mock's call log; the scratch
 * directory the cidfiles go to; and the sink for every line the container writes on either stream.
 */
export interface PodmanBinding {
    readonly engine: Engine;
    readonly image: HarnessImage;
    /** what every container's name starts with; a random suffix makes each run's name unique, and its ID is its identity */
    readonly name: string;
    readonly login: string;
    readonly mockLog: string;
    /** the session's panel port, the container's own label beside the harness's run labels (which carry Cockpit's port, the one the run arguments publish) */
    readonly panelPort: number;
    /** the session's sysfs class tree (sysfs.ts), mounted over /sys/class */
    readonly sysfsClass: string;
    readonly scratch: string;
    readonly onLine: (line: string) => void;
    /** the shutdown's deadline: a lifecycle command still running then is ended */
    readonly signal: AbortSignal;
}

/** Where the container is. */
export type Phase = State["phase"];

/** What the panel renders of the lifecycle, as one value, so a change to any part of it reaches the panel. */
export interface Shown {
    readonly phase: Phase;
    readonly retryable: boolean;
    readonly reason: string | undefined;
}

/**
 * Why the container is gone: a stop or shutdown asked for, its own exit, its exit unobservable (`lost` says why) and
 * the engine's word on it (`outcome`), or its client gone while it ran (a detached run, a client crash), so it was
 * stopped and removed by ID.
 */
export type Cause = "stopped" | { readonly exit: string } | Lost | { readonly abandoned: string };

/** An end whose exit could not be observed: why not, and the engine's word on the container. */
interface Lost {
    readonly lost: string;
    readonly outcome: string;
}

/** A container the engine could not account for: why its exit cannot be observed, and what the engine said; the session prints the loss once. */
export interface Stranding {
    readonly lost: string;
    readonly reason: string;
}

/** What the lifecycle reports beside its state. */
export interface Reports {
    /** the container is gone, and why */
    readonly ended: (cause: Cause) => void;
    /** a failure nobody awaits (a cleanup's or a shutdown's refusal): the text says what happened; a lost exit observation travels with the end or the stranding instead */
    readonly notice: (text: string) => void;
    /** nothing can still report on the container: its exit observation is lost and the engine could not tell what became of it (it may still run); the ID stays owned */
    readonly stranded: (stranding: Stranding) => void;
    /** what the panel renders of the lifecycle changed: the phase, whether a stop may be tried again, the words it is held with */
    readonly shown: (shown: Shown) => void;
}

/** Who waits for the stop under way: a caller of stop(), the shutdown (which, once settled, keeps a start from following), neither for a cleanup. */
interface Asked {
    readonly stop: boolean;
    readonly shutdown: "no" | "asked" | "settled";
}

/** Whether the child's exit can still be observed, and when not, why: the wait error, or the exit came already. */
type Observer = "alive" | { readonly lost: string };

/** How the client left: on its own (the container's end is its own, or an abandonment), or while a stop was under way (its end is the stop's). */
type Left = "unasked" | "stopping";

/**
 * What a stopping container waits for; the exit is awaited only with an observer, and a refusal rides on the state
 * check that decides it. An exit awaited after the engine called the container stopped but there brings a removal by
 * ID before the end (`reclaim`): the engine's word is an obligation the exit alone does not discharge.
 */
type Work =
    | { readonly kind: "stop"; readonly observer: Observer }
    | { readonly kind: "state"; readonly observer: Observer; readonly refusal: string | undefined }
    | { readonly kind: "exit"; readonly reclaim: boolean }
    | { readonly kind: "idle"; readonly observer: Observer; readonly reason: string };

/**
 * Before the engine created the container nothing can be sent to it: a stop or shutdown asked for and a cleanup due
 * are held, an early readiness is remembered, and an exit observation lost meanwhile makes the creation bring a
 * state check instead of a stop. Once no ID will come (`none`) the child was told to end; its exit ends it.
 */
type Creation =
    | { readonly kind: "pending"; readonly asked: Asked; readonly cleanup: boolean; readonly ready: boolean; readonly observer: Observer }
    | { readonly kind: "created"; readonly id: string }
    | { readonly kind: "none"; readonly asked: Asked };

// verifying: the client exited with no command out (unasked, or with a stop held or idle); the engine's word on the
// container decides between its end, the stop's end and a reclaim.
// reclaiming: the container is removed by ID (it ran on without its client, or the engine found it stopped but there
// while a stop was waited for or its exit unobservable); `cause` is the end reported once it is gone.
// draining: the client exited while a stop or state command for the container is still out; the command's answer
// decides: agreed to or gone is the stop, stopped but there is reclaimed by ID, anything else (running, refused,
// unknown) sends the container to a verification by ID.
// spawning: the engine's run is under way (the previous owned containers removed first); a stop or shutdown asked for is held
type State =
    | { readonly phase: "absent" }
    | { readonly phase: "spawning"; readonly user: SessionUser; readonly asked: Asked }
    | { readonly phase: "starting"; readonly user: SessionUser; readonly child: Child; readonly creation: Creation }
    | { readonly phase: "running"; readonly user: SessionUser; readonly child: Child; readonly id: string }
    | { readonly phase: "verifying"; readonly user: SessionUser; readonly child: Child; readonly id: string | undefined; readonly exit: string; readonly asked: Asked; readonly startOpen: boolean; readonly left: Left }
    | { readonly phase: "reclaiming"; readonly user: SessionUser; readonly child: Child; readonly id: string; readonly asked: Asked; readonly startOpen: boolean; readonly cause: Cause }
    | { readonly phase: "stopping"; readonly user: SessionUser; readonly child: Child; readonly id: string; readonly asked: Asked; readonly work: Work; readonly ready: boolean }
    | { readonly phase: "draining"; readonly user: SessionUser; readonly child: Child; readonly id: string; readonly exit: string; readonly asked: Asked }
    | { readonly phase: "ended" };

/**
 * What happens to the container: the driver's three requests, and answers that each carry the child they are about,
 * so an answer about a child that is no longer the container's changes nothing.
 */
export type Event =
    | { readonly type: "start-requested"; readonly user: SessionUser }
    | { readonly type: "stop-requested" }
    | { readonly type: "shutdown-requested" }
    | { readonly type: "spawned"; readonly child: Child }
    | { readonly type: "run-failed"; readonly error: string }
    | { readonly type: "created"; readonly child: Child; readonly id: string }
    | { readonly type: "creation-failed"; readonly child: Child; readonly error: string }
    | { readonly type: "ready"; readonly child: Child }
    | { readonly type: "readiness-failed"; readonly child: Child; readonly error: string }
    | { readonly type: "stop-ok"; readonly child: Child }
    | { readonly type: "stop-refused"; readonly child: Child; readonly error: string }
    | { readonly type: "exited"; readonly child: Child; readonly exit: string }
    | { readonly type: "exit-failed"; readonly child: Child; readonly error: string }
    | { readonly type: "running"; readonly child: Child }
    | { readonly type: "stopped"; readonly child: Child }
    | { readonly type: "gone"; readonly child: Child }
    | { readonly type: "state-unknown"; readonly child: Child; readonly error: string }
    | { readonly type: "reclaimed"; readonly child: Child }
    | { readonly type: "reclaim-failed"; readonly child: Child; readonly error: string };

/** What the reducer asks the driver to do: engine calls, reports, and the settlement of a pending start, stop or shutdown. */
export type Effect =
    | { readonly kind: "run"; readonly user: SessionUser }
    | { readonly kind: "await-creation"; readonly child: Child }
    | { readonly kind: "await-ready"; readonly child: Child }
    | { readonly kind: "stop"; readonly child: Child; readonly id: string }
    | { readonly kind: "check-state"; readonly child: Child; readonly id: string }
    | { readonly kind: "reclaim"; readonly child: Child; readonly id: string }
    | { readonly kind: "terminate"; readonly child: Child }
    | { readonly kind: "ended"; readonly cause: Cause }
    | { readonly kind: "notice"; readonly text: string }
    | { readonly kind: "stranded"; readonly lost: string; readonly reason: string }
    | { readonly kind: "start-settled"; readonly error?: string }
    | { readonly kind: "stop-settled"; readonly error?: string }
    | { readonly kind: "shutdown-settled"; readonly code: 0 | 1 };

/** A state with the effects its transition asks for. */
export interface Step {
    readonly state: State;
    readonly effects: readonly Effect[];
}

/** A pending start or stop: the promise its caller holds and the hands that settle it. */
type Settlement = ReturnType<typeof Promise.withResolvers<void>>;

type Spawning = State & { phase: "spawning" };
type Starting = State & { phase: "starting" };
type Running = State & { phase: "running" };
type Verifying = State & { phase: "verifying" };
type Reclaiming = State & { phase: "reclaiming" };
type Stopping = State & { phase: "stopping" };
type Draining = State & { phase: "draining" };

const ABSENT: State = { phase: "absent" };
const ENDED: State = { phase: "ended" };
const NOBODY: Asked = { stop: false, shutdown: "no" };

/** The text of an engine's answer: an error's message alone, since the events carry text and a settlement wraps it in an Error of its own. */
function reasonOf(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }

    return describe(error);
}

/** The command that asks the engine whether the container is there, read by `presenceOf`. */
function presenceCommand(engine: Engine, id: string): string[] {
    if (engine === "podman") {
        return [engine, "container", "exists", id];
    }

    return [engine, "container", "inspect", id];
}

/**
 * Reads the presence command's end: podman's `container exists` says 0 present, 1 absent, anything else a failure;
 * docker's `container inspect` says 0 present and 1 for both a missing container and a failure, told apart by its
 * diagnostic.
 */
export function presenceOf(engine: Engine, status: number, stderr: string): Presence {
    if (status === 0) {
        return "present";
    }

    if (engine === "podman" && status === 1) {
        return "absent";
    }

    // docker's one diagnostic for a container it does not have; any other failure of its inspect is the engine's
    if (engine === "docker" && status === 1 && unknownContainer(stderr)) {
        return "absent";
    }

    return { failure: `${engine} exited with ${status}: ${stderr.trim()}` };
}

/** The cidfile's content, empty until the engine wrote it; throws when it cannot be read. */
function idIn(cidfile: string): string {
    const cid = containerId(cidfile);
    if (cid.problem !== null) {
        throw new Error(cid.problem);
    }

    return cid.id;
}

/**
 * The container's ID once the engine wrote the cidfile, polled; undefined once the child is gone (its exit seen, or
 * its wait failed) with the file still empty, read once more then, since the ID may land in the same moment.
 *
 * @throws {Error} the cidfile cannot be read
 */
export async function awaitCreation(child: Child): Promise<string | undefined> {
    const gone = endedOf(child).then(() => "gone" as const);
    for (let attempt = 0; ; attempt += 1) {
        const id = idIn(child.cidfile);
        if (id !== "") {
            return id;
        }

        const slept = await Promise.race([gone, Bun.sleep(CIDFILE_POLL_MS[Math.min(attempt, LAST_POLL)])]);
        if (slept === "gone") {
            const late = idIn(child.cidfile);
            return late === "" ? undefined : late;
        }
    }
}

/** A dev container for this harness port that an earlier run left: its ID, its state, and the panel port of the session that made it. */
export interface Leftover {
    readonly id: string;
    readonly status: string;
    readonly panel: number | undefined;
}

/** The ps listing's lines (`<id> <state> <panel label>`) as leftovers; a failed listing is the engine's failure. */
export function leftoversFrom(engine: Engine, port: number, listed: Outcome): Leftover[] {
    if (listed.status !== 0) {
        throw new Error(`${engine} ps for the containers of port ${port} exited with ${listed.status}: ${listed.stderr}`);
    }

    return listed.stdout
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
            const [id = "", status = "", label = ""] = line.split(" ");
            const panel = Number(label);

            return { id, status, panel: label !== "" && Number.isInteger(panel) ? panel : undefined };
        });
}

/** The dev containers of this checkout for this harness port, in any state, by the harness's run label every run of `bun run dev` sets. */
export async function leftoversOf(engine: Engine, port: number, signal: AbortSignal): Promise<Leftover[]> {
    // under the session's signal: a listing cut short by it (a signal during the preflight) is the engine's failure, read by leftoversFrom
    const argv = [engine, "ps", "--all", "--filter", runLabels({ kind: "dev", port }).filter, "--format", LEFTOVERS_FORMAT];

    return leftoversFrom(engine, port, await runDetached(argv, signal));
}

/** The flags that make `rm --force` of a container the engine no longer has a quiet success: podman's `--ignore`; docker says "No such container" and the caller reads it. */
function removeArgs(engine: Engine, id: string): string[] {
    return [engine, "rm", "--force", ...(engine === "podman" ? ["--ignore"] : []), id];
}

/**
 * The order of a run: every previous owned container removed first, each awaited, and the spawn only after the last
 * succeeded; a removal that fails fails the run and nothing spawns.
 */
export async function removeThenSpawn<T>(ids: readonly string[], remove: (id: string) => Promise<void>, spawn: () => T): Promise<T> {
    for (const id of ids) {
        await remove(id);
    }

    return spawn();
}

/** What a removal by ID came to: undefined once the container is gone (removed now, or the engine no longer had it), else the engine's words; the one reading for every removal. */
function removalFailure(engine: Engine, id: string, removed: Outcome): string | undefined {
    return removed.status !== 0 && !unknownContainer(removed.stderr) ? `${engine} rm ${id} exited with ${removed.status}: ${removed.stderr}` : undefined;
}

/**
 * Removes a container by ID, whatever its state; one the engine no longer has is no failure.
 *
 * @throws {Error} the engine refused
 */
export async function removeById(engine: Engine, id: string, signal: AbortSignal): Promise<void> {
    const failure = removalFailure(engine, id, await runDetached(removeArgs(engine, id), signal));
    if (failure !== undefined) {
        throw new Error(failure);
    }
}

/**
 * The end of a session: every owned container removed by ID and its absence checked, each on its own, so one failure
 * neither stops the rest nor hides behind them; `command` runs one engine command to its end.
 */
export function cleanupContainers(engine: Engine, ids: readonly string[], command: (argv: string[]) => Promise<Outcome>): Promise<CleanupOutcome[]> {
    const failed = (error: unknown): Outcome => ({ status: -1, stdout: "", stderr: describe(error) });
    // every target at once, each its removal then its own presence check, so one that stalls starves no other
    return Promise.all(
        ids.map(async (id): Promise<CleanupOutcome> => {
            const removal = removalFailure(engine, id, await command(removeArgs(engine, id)).catch(failed));
            const checked = await command(presenceCommand(engine, id)).catch(failed);

            return { id, removal, presence: presenceOf(engine, checked.status, checked.stderr) };
        }),
    );
}

/**
 * The dev container's run arguments after the engine's `run`: the shared harness arguments, with the checkout, the
 * mock log and the session's sysfs tree mounted, login mode, and the label that names the session's panel port.
 */
export function devRunArguments(binding: PodmanBinding, user: SessionUser, run: { readonly name: string; readonly cidfile: string }, knobs: RunKnobs = RUN_KNOBS): string[] {
    const { image, login, mockLog, panelPort, sysfsClass } = binding;
    const env = { HARNESS_SESSION: "login", HARNESS_LOGIN: login, HARNESS_PAGE: `${TREE_IN_CONTAINER}/dist` };
    const volumes = [`${ROOT}:${TREE_IN_CONTAINER}:ro,z`, `${mockLog}:${MOCK_LOG_IN_CONTAINER}:z`, `${sysfsClass}:${SYSFS_CLASS_IN_CONTAINER}:rw,z`];
    // the run labels carry the port the run arguments publish, one source for both; the panel label is the dev's own
    const labels = { ...runLabels({ kind: "dev", port: knobs.port }).labels, [PANEL_LABEL]: String(panelPort) };

    return runArgs({ name: run.name, cidfile: run.cidfile, user, volumes, env, labels }, image, knobs);
}

/** One spawn of the session's engine, by its cidfile: unresolved while no ID was read from the file, identified once one was (kept whatever becomes of the file), removed once a removal by that ID completed. */
type Spawn =
    | { readonly cidfile: string; readonly state: "unresolved" }
    | { readonly cidfile: string; readonly state: "identified"; readonly id: string }
    | { readonly cidfile: string; readonly state: "removed"; readonly id: string };

/**
 * The containers still owed a removal: the IDs identified already, and those read now from the cidfiles of the spawns
 * still unresolved (a spawn so identified stays so); an unresolved one whose cidfile cannot be read is named by the
 * file. A stopped container stays owed until the next run or the end removes it by ID: the Stop row adds no removal
 * of its own. A spawn whose removal by ID completed (before a later run, or by a reclaim) is owed nothing and named
 * nowhere.
 */
function ownedBy(spawns: Spawn[]): { ids: string[]; unreadable: CleanupOutcome[] } {
    const ids: string[] = [];
    const unreadable: CleanupOutcome[] = [];
    for (const [index, spawn] of spawns.entries()) {
        if (spawn.state === "removed") {
            continue;
        }

        if (spawn.state === "identified") {
            ids.push(spawn.id);
            continue;
        }

        try {
            const id = idIn(spawn.cidfile);
            if (id !== "") {
                spawns[index] = { cidfile: spawn.cidfile, state: "identified", id };
                ids.push(id);
            }
        } catch (error) {
            unreadable.push({ id: spawn.cidfile, removal: describe(error), presence: { failure: "its ID is unknown" } });
        }
    }

    return { ids, unreadable };
}

/** The spawns of one binding and what is owed for them: the removal targets now, a fresh spawn's cidfile, a spawn's ID once observed, and a removal by ID that completed. */
function ownershipOf(engine: Engine, scratch: string, signal: AbortSignal) {
    const spawns: Spawn[] = [];

    return {
        owned: (): { ids: string[]; unreadable: CleanupOutcome[] } => ownedBy(spawns),
        /** a fresh cidfile per spawn (Docker refuses one that exists; podman truncates it); its spawn is unresolved until the file reads an ID */
        spawn(): string {
            const cidfile = `${scratch}/container-${spawns.length + 1}.cid`;
            spawns.push({ cidfile, state: "unresolved" });

            return cidfile;
        },
        /** the ID the engine wrote for the spawn of `cidfile`, kept from now on whatever becomes of the file */
        identified(cidfile: string, id: string): void {
            const index = spawns.findIndex((candidate) => candidate.cidfile === cidfile);
            const spawn = spawns[index];
            if (spawn?.state === "unresolved") {
                spawns[index] = { cidfile, state: "identified", id };
            }
        },
        /** the removal by ID: one that completed (the container removed, or the engine no longer had it) ends the spawn's ownership; one refused leaves it owed */
        async remove(id: string): Promise<void> {
            await removeById(engine, id, signal);
            for (const [index, spawn] of spawns.entries()) {
                if (spawn.state === "identified" && spawn.id === id) {
                    spawns[index] = { ...spawn, state: "removed" };
                }
            }
        },
    };
}

/**
 * The engine bound to the developer session's containers. Every container this engine ran is removed by ID once:
 * before the next run, by a reclaim, or at the end of the session (the normal, SIGINT and SIGTERM paths alike), and a
 * completed removal ends its ownership. What an earlier session left for this harness port, the preflight removes by
 * ID before anything starts.
 */
export function containerEngine(binding: PodmanBinding): ContainerEngine {
    const { engine, name, onLine, scratch, signal } = binding;
    // podman's --ignore keeps a container that already left out of stderr; docker has no such flag.
    const ignore = engine === "podman" ? ["--ignore"] : [];
    const spawns = ownershipOf(engine, scratch, signal);

    return {
        run(user) {
            // the containers still owed a removal go first, by ID, and a removal that fails fails the start: a session never
            // relies on --rm (the run arguments may have eaten it); one removed before a restart is neither removed again nor
            // confirmed absent at the end; one whose ID cannot be known cannot be removed, so nothing spawns over it
            const { ids, unreadable } = spawns.owned();
            if (unreadable.length > 0) {
                return Promise.reject(new Error(`a previous container's ID could not be read: ${unreadable.map((outcome) => `${outcome.id}: ${outcome.removal}`).join("; ")}`));
            }

            return removeThenSpawn(ids, spawns.remove, () => {
                // a fresh name, since a stopped namesake may still be there
                const cidfile = spawns.spawn();
                const run = { name: `${name}-${randomBytes(4).toString("hex")}`, cidfile };
                // The one child in the terminal's process group: its Ctrl-C reaches podman, and podman passes it on. Under
                // the session's signal: refused once it fired (the removals before it may have ended at the deadline, a
                // descendant holding a pipe letting one exit 0 late), ended when it fires
                const child = Bun.spawn([engine, "run", ...devRunArguments(binding, user, run)], { stdout: "pipe", stderr: "pipe", signal });
                void forEachLine(child.stdout, onLine);
                void forEachLine(child.stderr, onLine);

                return Object.assign(child, { cidfile });
            });
        },
        ready(child) {
            return waitForReady({ url: READY_URL, client: child, clientName: `${engine} run`, timeoutMs: READY_TIMEOUT_MS });
        },
        created(child) {
            return awaitCreation(child).then((id) => {
                if (id !== undefined) {
                    spawns.identified(child.cidfile, id);
                }

                return id;
            });
        },
        async stop(id) {
            const stop = await runDetached([engine, "stop", "-t", "0", ...ignore, id], signal);
            if (stop.status !== 0) {
                throw new Error(`${engine} stop ${id} exited with ${stop.status}: ${stop.stderr}`);
            }
        },
        async state(id) {
            const inspected = await runDetached([engine, "container", "inspect", "--format", "{{.State.Status}}", id], signal);
            if (inspected.status !== 0) {
                if (unknownContainer(inspected.stderr)) {
                    return "gone";
                }

                throw new Error(`${engine} container inspect ${id} exited with ${inspected.status}: ${inspected.stderr}`);
            }

            return inspected.stdout === "running" ? "running" : "stopped";
        },
        async reclaim(id) {
            await spawns.remove(id);
        },
        async cleanup() {
            // under the session's one signal: at the deadline its commands are aborted, and the session awaits nothing more of it
            const { ids, unreadable } = spawns.owned();
            const outcomes = await cleanupContainers(engine, ids, (argv) => runDetached(argv, signal));

            return [...outcomes, ...unreadable];
        },

        owned() {
            const { ids, unreadable } = spawns.owned();

            return [...ids, ...unreadable.map((outcome) => `${outcome.id} (ID unreadable)`)];
        },

    };
}

/** Whether a start settled already: a stop, a shutdown or a cleanup each failed it, as did a creation that failed. */
function startSettled(creation: Creation): boolean {
    if (creation.kind === "created") {
        return false;
    }

    return creation.kind === "none" || creation.asked.stop || creation.asked.shutdown !== "no" || creation.cleanup;
}

/** Nobody waits any more: the shutdown, if it was asked, settled. */
function settled(asked: Asked): Asked {
    return { stop: false, shutdown: asked.shutdown === "no" ? "no" : "settled" };
}

/**
 * The settlement a failure means for whoever waits: a rejection for a caller, a shutdown's 1 once; `report` tells the
 * terminal why, unless a caller alone hears it through the rejection.
 */
function failedFor(asked: Asked, error: string, report: Effect = { kind: "notice", text: error }): { readonly asked: Asked; readonly effects: Effect[] } {
    const effects: Effect[] = [];
    if (asked.stop) {
        effects.push({ kind: "stop-settled", error });
    }

    if (!asked.stop || asked.shutdown === "asked" || report.kind === "stranded") {
        effects.push(report);
    }

    if (asked.shutdown === "asked") {
        effects.push({ kind: "shutdown-settled", code: 1 });
    }

    return { asked: settled(asked), effects };
}

/** The container is gone: whoever waits is settled, the end reported, and a shutdown makes the state terminal. */
function goneFor(asked: Asked, cause: Cause): Step {
    const effects: Effect[] = [{ kind: "ended", cause }];
    if (asked.stop) {
        effects.push({ kind: "stop-settled" });
    }

    if (asked.shutdown === "asked") {
        effects.push({ kind: "shutdown-settled", code: 0 });
    }

    return { state: asked.shutdown === "no" ? ABSENT : ENDED, effects };
}

/**
 * The client's exit while the container is being stopped. With the stop agreed to already, the exit is its doing and
 * the container is gone; with the engine's word that it is stopped but there, the exit brings its removal by ID
 * first. With a command still out, its answer decides (draining); with nothing out and nothing agreed, the container
 * may still be there without its client, so it is verified by ID.
 */
function exitWhileStopping(state: Stopping, exit: string): Step {
    const { work } = state;
    if (work.kind === "exit") {
        return work.reclaim ? reclaiming(state, state.id, "stopped") : goneFor(state.asked, "stopped");
    }

    if (work.kind === "idle") {
        // a child that never passed readiness and was held after a refused cleanup ends on its own: its exit is the cause
        return verify({ phase: "verifying", user: state.user, child: state.child, id: state.id, exit, asked: state.asked, startOpen: false, left: state.ready ? "stopping" : "unasked" });
    }

    const draining: State = { phase: "draining", user: state.user, child: state.child, id: state.id, exit, asked: state.asked };
    return { state: draining, effects: [] };
}

/** A stop, shutdown or cleanup that found the container created: the command goes out; `ready` says whether this child passed readiness, the one way back to running. */
function stopNow(state: Running | Stopping | Starting, id: string, asked: Asked, observer: Observer, ready: boolean): Step {
    const stopping: State = { phase: "stopping", user: state.user, child: state.child, id, asked, work: { kind: "stop", observer }, ready };

    return { state: stopping, effects: [{ kind: "stop", child: state.child, id }] };
}

/** Who waits now, on top of who waited before. */
function askedBy(before: Asked, now: "stop" | "shutdown"): Asked {
    if (now === "stop") {
        return { ...before, stop: true };
    }

    return { ...before, shutdown: before.shutdown === "no" ? "asked" : before.shutdown };
}

function whenAbsent(event: Event): Step {
    if (event.type === "start-requested") {
        return { state: { phase: "spawning", user: event.user, asked: NOBODY }, effects: [{ kind: "run", user: event.user }] };
    }

    if (event.type === "shutdown-requested") {
        return { state: ENDED, effects: [{ kind: "shutdown-settled", code: 0 }] };
    }

    return { state: ABSENT, effects: [] };
}

/** The engine's run is under way: the child's arrival starts the container (with what was asked meanwhile held), its failure fails the start. */
function whenSpawning(state: Spawning, event: Event): Step {
    if (event.type === "stop-requested" || event.type === "shutdown-requested") {
        return { state: { ...state, asked: askedBy(state.asked, event.type === "stop-requested" ? "stop" : "shutdown") }, effects: [] };
    }

    if (event.type === "spawned") {
        const creation: Creation = { kind: "pending", asked: state.asked, cleanup: false, ready: false, observer: "alive" };
        const effects: Effect[] = [{ kind: "await-creation", child: event.child }, { kind: "await-ready", child: event.child }];
        if (askedFor(state.asked)) {
            effects.push({ kind: "start-settled", error: STOPPED_BEFORE_READY });
        }

        return { state: { phase: "starting", user: state.user, child: event.child, creation }, effects };
    }

    if (event.type === "run-failed") {
        // nothing spawned: the start fails with the reason, a stop asked for has nothing to do, a shutdown is done
        const effects: Effect[] = [{ kind: "start-settled", error: event.error }];
        if (state.asked.stop) {
            effects.push({ kind: "stop-settled" });
        }

        if (state.asked.shutdown === "asked") {
            effects.push({ kind: "shutdown-settled", code: 0 });
        }

        return { state: state.asked.shutdown === "no" ? ABSENT : ENDED, effects };
    }

    return { state, effects: [] };
}

/** Whether a stop or shutdown was asked for. */
function askedFor(asked: Asked): boolean {
    return asked.stop || asked.shutdown !== "no";
}

/** The container was created: what was held goes out now; a readiness that came early completes the start. */
function whenCreated(state: Starting, id: string): Step {
    if (state.creation.kind !== "pending") {
        return { state, effects: [] };
    }

    const { asked, ready, observer } = state.creation;
    if (observer !== "alive") {
        const work: Work = { kind: "state", observer, refusal: undefined };
        const stopping: State = { phase: "stopping", user: state.user, child: state.child, id, asked, work, ready };
        return { state: stopping, effects: [{ kind: "check-state", child: state.child, id }] };
    }

    if (startSettled(state.creation)) {
        return stopNow(state, id, asked, "alive", ready);
    }

    if (ready) {
        return { state: { phase: "running", user: state.user, child: state.child, id }, effects: [{ kind: "start-settled" }] };
    }

    return { state: { ...state, creation: { kind: "created", id } }, effects: [] };
}

/** A stop or shutdown while starting: the start fails as stopped; the command waits for the container's ID. */
function stopWhileStarting(state: Starting, who: "stop" | "shutdown"): Step {
    const failed: Effect = { kind: "start-settled", error: STOPPED_BEFORE_READY };
    if (state.creation.kind === "created") {
        const step = stopNow(state, state.creation.id, askedBy(NOBODY, who), "alive", false);
        return { state: step.state, effects: [...step.effects, failed] };
    }

    const effects: Effect[] = startSettled(state.creation) ? [] : [failed];
    const creation: Creation = { ...state.creation, asked: askedBy(state.creation.asked, who) };

    return { state: { ...state, creation }, effects };
}

/** Cockpit answered: the start completes once the container is created; an early answer is remembered until then. */
function readyWhileStarting(state: Starting): Step {
    if (state.creation.kind === "created") {
        return { state: { phase: "running", user: state.user, child: state.child, id: state.creation.id }, effects: [{ kind: "start-settled" }] };
    }

    if (state.creation.kind === "none") {
        return { state, effects: [] };
    }

    return { state: { ...state, creation: { ...state.creation, ready: true } }, effects: [] };
}

/** Cockpit never answered: the start fails, and the container is stopped as a cleanup, now or once created. */
function readinessFailedWhileStarting(state: Starting, error: string): Step {
    const failed: Effect = { kind: "start-settled", error };
    if (state.creation.kind === "created") {
        const step = stopNow(state, state.creation.id, NOBODY, "alive", false);
        return { state: step.state, effects: [...step.effects, failed] };
    }

    if (state.creation.kind === "none" || startSettled(state.creation)) {
        return { state, effects: [] };
    }

    return { state: { ...state, creation: { ...state.creation, cleanup: true } }, effects: [failed] };
}

/**
 * The client exited before Cockpit answered. Its state is checked once its ID is known, whether or not a stop,
 * shutdown or cleanup was asked for: the container may still run without its client (a detached run), and a request
 * held settles only with the engine's word; with no ID ever, the client's end was the container's.
 */
function exitWhileStarting(state: Starting, exit: string): Step {
    const { creation } = state;
    if (creation.kind === "none") {
        // the child was told to end: its exit is that end
        return goneFor(creation.asked, { exit });
    }

    // a stop, shutdown or cleanup held before the ID settles only once the late ID is verified (startSettled says the
    // start was answered, nothing more); with no request the exit may be the container's own end or a detached run
    const asked = creation.kind === "pending" ? creation.asked : NOBODY;
    const settled = startSettled(creation);
    const id = creation.kind === "created" ? creation.id : undefined;
    return verify({ phase: "verifying", user: state.user, child: state.child, id, exit, asked, startOpen: !settled, left: settled ? "stopping" : "unasked" });
}

/** The verification begins once the ID is known: the engine says whether the container still runs. */
function verify(state: Verifying): Step {
    if (state.id === undefined) {
        return { state, effects: [] };
    }

    return { state, effects: [{ kind: "check-state", child: state.child, id: state.id }] };
}

/** The verdict on a client exit whose container is not running: the container's own end, with its code, or the stop's when the client left during one. */
function verdict(state: Verifying, own: Cause & { readonly exit: string }): Step {
    const cause: Cause = state.left === "stopping" ? "stopped" : own;
    const effects: Effect[] = state.startOpen ? [{ kind: "start-settled", error: startErrorOf(cause) }] : [];
    const gone = goneFor(state.asked, cause);

    return { state: gone.state, effects: [...effects, ...gone.effects] };
}

/** The loss a cause carries, if it is one. */
function lossOf(cause: Cause): string | undefined {
    return typeof cause !== "string" && "lost" in cause ? cause.lost : undefined;
}

/**
 * The engine could not say what became of a container whose ID is known: it stays owned, stopping and idle with its
 * exit unobservable (a loss on record stays the reason; otherwise the exit was seen already), so a stop can try again
 * and the end-of-session removal takes it by ID; whoever waits is settled, the session hears it is stranded.
 */
function strandedWithId(state: Verifying | Reclaiming, id: string, error: string, effects: Effect[]): Step {
    const lost = (state.phase === "reclaiming" ? lossOf(state.cause) : undefined) ?? EXITED_ALREADY;
    const failed = failedFor(state.asked, error, { kind: "stranded", lost, reason: error });
    // never back to running without an observable exit, so the child's readiness is moot here
    const stopping: State = { phase: "stopping", user: state.user, child: state.child, id, asked: failed.asked, work: { kind: "idle", observer: { lost }, reason: error }, ready: false };

    return { state: stopping, effects: [...effects, ...failed.effects] };
}

function whenVerifying(state: Verifying, event: Event): Step {
    if (event.type === "stop-requested" || event.type === "shutdown-requested") {
        return { state: { ...state, asked: askedBy(state.asked, event.type === "stop-requested" ? "stop" : "shutdown") }, effects: [] };
    }

    if (!("child" in event) || event.child !== state.child) {
        return { state, effects: [] };
    }

    switch (event.type) {
        case "created":
            return state.id === undefined ? verify({ ...state, id: event.id }) : { state, effects: [] };
        case "creation-failed":
            // no container to check: the client's end was the container's
            return state.id === undefined ? verdict(state, { exit: state.exit }) : { state, effects: [] };
        case "running":
        case "stopped":
        case "gone":
        case "state-unknown":
            // an answer with no question out (the ID not known yet) changes nothing
            return state.id === undefined ? { state, effects: [] } : stateAnswered(state, state.id, event);
        default:
            return { state, effects: [] };
    }
}

/**
 * The engine's word on the container after its client left. Running on: reclaimed. Stopped but there (a run without
 * --rm): reclaimed too when a stop was under way or is waited for, in either order of the client's exit and the
 * engine's answers, so no stop settles while the container the engine called stopped is there; with nobody waiting
 * its exit is the verdict and the ID stays owned for the next run or the end. Gone: the verdict. Unknown: stranded.
 */
function stateAnswered(state: Verifying, id: string, event: Event & { type: "running" | "stopped" | "gone" | "state-unknown" }): Step {
    const own: Cause = { exit: state.exit };
    if (event.type === "running") {
        return reclaiming(state, id, state.left === "stopping" ? "stopped" : { abandoned: id });
    }

    if (event.type === "stopped" && (state.left === "stopping" || askedFor(state.asked))) {
        return reclaiming(state, id, state.left === "stopping" ? "stopped" : own);
    }

    if (event.type === "state-unknown") {
        const effects: Effect[] = state.startOpen ? [{ kind: "start-settled", error: event.error }] : [];
        return strandedWithId(state, id, event.error, effects);
    }

    return verdict(state, own);
}

/** The one transition into the removal by ID, from wherever the engine's word called for it; `cause` is the end the session hears once the container is gone. */
function reclaiming(state: Verifying | Stopping | Draining, id: string, cause: Cause): Step {
    const startOpen = state.phase === "verifying" ? state.startOpen : false;
    const next: State = { phase: "reclaiming", user: state.user, child: state.child, id, asked: state.asked, startOpen, cause };

    return { state: next, effects: [{ kind: "reclaim", child: state.child, id }] };
}

/** What a start still open fails with when the container's end is `cause`. */
function startErrorOf(cause: Cause): string {
    if (cause === "stopped") {
        return STOPPED_BEFORE_READY;
    }

    if ("exit" in cause) {
        return `the container's client ended: ${cause.exit} before Cockpit answered`;
    }

    return "abandoned" in cause ? CLIENT_LEFT : cause.lost;
}

function whenReclaiming(state: Reclaiming, event: Event): Step {
    if (event.type === "stop-requested" || event.type === "shutdown-requested") {
        return { state: { ...state, asked: askedBy(state.asked, event.type === "stop-requested" ? "stop" : "shutdown") }, effects: [] };
    }

    if (!("child" in event) || event.child !== state.child || (event.type !== "reclaimed" && event.type !== "reclaim-failed")) {
        return { state, effects: [] };
    }

    const effects: Effect[] = state.startOpen ? [{ kind: "start-settled", error: startErrorOf(state.cause) }] : [];
    if (event.type === "reclaimed") {
        const gone = goneFor(state.asked, state.cause);
        return { state: gone.state, effects: [...effects, ...gone.effects] };
    }

    return strandedWithId(state, state.id, event.error, effects);
}

/**
 * No ID will come (the child ended or its wait failed before the engine wrote one, or the cidfile cannot be read):
 * the start fails with the reason. A child still observable is told to end, and its exit (or the loss of its
 * observer) ends the container; one already unobservable counts as lost at once, the end's cause carrying why the
 * exit could not be observed and the reason no ID came, so nothing else repeats either.
 */
function creationFailedWhileStarting(state: Starting, error: string): Step {
    if (state.creation.kind !== "pending") {
        return { state, effects: [] };
    }

    const { asked, observer } = state.creation;
    const effects: Effect[] = startSettled(state.creation) ? [] : [{ kind: "start-settled", error }];
    if (observer === "alive") {
        // never absent with a live child: it is told to end, and its exit (or the loss of its observer) ends it
        effects.push({ kind: "terminate", child: state.child });
        return { state: { ...state, creation: { kind: "none", asked } }, effects };
    }

    return lostContainer(asked, { lost: observer.lost, outcome: error }, effects);
}

/** The container counts as lost (no ID and no observable exit): whoever waits is settled, the end's cause carries why and what the engine last said. */
function lostContainer(asked: Asked, cause: Lost, effects: Effect[]): Step {
    effects.push({ kind: "ended", cause });
    if (asked.stop) {
        effects.push({ kind: "stop-settled", error: `${cause.lost}; ${cause.outcome}` });
    }

    if (asked.shutdown === "asked") {
        effects.push({ kind: "shutdown-settled", code: 1 });
    }

    return { state: asked.shutdown === "no" ? ABSENT : ENDED, effects };
}

/**
 * The exit can no longer be observed before Cockpit answered: the start, if still open, fails with the wait error,
 * which is then its caller's to report; the end's cause carries the error with the engine's word, the one report of
 * the loss otherwise. With an ID the state check begins, else the creation brings it.
 */
function observerLostWhileStarting(state: Starting, error: string): Step {
    const failed: Effect = { kind: "start-settled", error };
    if (state.creation.kind === "none") {
        return lostContainer(state.creation.asked, { lost: error, outcome: NO_ID_AFTER_TERMINATE }, []);
    }

    if (state.creation.kind === "created") {
        const { id } = state.creation;
        const work: Work = { kind: "state", observer: { lost: error }, refusal: undefined };
        const stopping: State = { phase: "stopping", user: state.user, child: state.child, id, asked: NOBODY, work, ready: false };
        return { state: stopping, effects: [{ kind: "check-state", child: state.child, id }, failed] };
    }

    const wasSettled = startSettled(state.creation);
    const creation: Creation = { ...state.creation, cleanup: true, observer: { lost: error } };
    return { state: { ...state, creation }, effects: wasSettled ? [] : [failed] };
}

function whenStarting(state: Starting, event: Event): Step {
    if (event.type === "stop-requested" || event.type === "shutdown-requested") {
        return stopWhileStarting(state, event.type === "stop-requested" ? "stop" : "shutdown");
    }

    if (!("child" in event) || event.child !== state.child) {
        return { state, effects: [] };
    }

    switch (event.type) {
        case "created":
            return whenCreated(state, event.id);
        case "creation-failed":
            return creationFailedWhileStarting(state, event.error);
        case "ready":
            return readyWhileStarting(state);
        case "readiness-failed":
            return readinessFailedWhileStarting(state, event.error);
        case "exited":
            return exitWhileStarting(state, event.exit);
        case "exit-failed":
            return observerLostWhileStarting(state, event.error);
        default:
            return { state, effects: [] };
    }
}

function whenRunning(state: Running, event: Event): Step {
    if (event.type === "stop-requested" || event.type === "shutdown-requested") {
        return stopNow(state, state.id, askedBy(NOBODY, event.type === "stop-requested" ? "stop" : "shutdown"), "alive", true);
    }

    if (!("child" in event) || event.child !== state.child) {
        return { state, effects: [] };
    }

    if (event.type === "exited") {
        // the client left unasked: the container may run on without it
        return verify({ phase: "verifying", user: state.user, child: state.child, id: state.id, exit: event.exit, asked: NOBODY, startOpen: false, left: "unasked" });
    }

    if (event.type === "exit-failed") {
        // the state check becomes the way to know the container's end; its cause will carry why the exit could not be observed
        const work: Work = { kind: "state", observer: { lost: event.error }, refusal: undefined };
        const stopping: State = { phase: "stopping", user: state.user, child: state.child, id: state.id, asked: NOBODY, work, ready: true };
        return { state: stopping, effects: [{ kind: "check-state", child: state.child, id: state.id }] };
    }

    return { state, effects: [] };
}

/** A caller asks while a stop is under way: joins it, or sends the command again when nothing is in flight. */
function askedWhileStopping(state: Stopping, who: "stop" | "shutdown"): Step {
    const asked = askedBy(state.asked, who);
    if (state.work.kind === "idle") {
        const work: Work = { kind: "stop", observer: state.work.observer };
        return { state: { ...state, asked, work }, effects: [{ kind: "stop", child: state.child, id: state.id }] };
    }

    return { state: { ...state, asked }, effects: [] };
}

/** The engine's answer to the stop: agreed, so the exit (or, with it unobservable, the state check) tells the end; refused, so the state check decides. */
function whenStopAnswered(state: Stopping, work: Work & { kind: "stop" }, event: Event & { type: "stop-ok" | "stop-refused" }): Step {
    if (event.type === "stop-refused") {
        const next: Work = { kind: "state", observer: work.observer, refusal: event.error };
        return { state: { ...state, work: next }, effects: [{ kind: "check-state", child: state.child, id: state.id }] };
    }

    if (work.observer === "alive") {
        return { state: { ...state, work: { kind: "exit", reclaim: false } }, effects: [] };
    }

    const next: Work = { kind: "state", observer: work.observer, refusal: undefined };
    return { state: { ...state, work: next }, effects: [{ kind: "check-state", child: state.child, id: state.id }] };
}

/**
 * The engine's answer to the state check. Gone: the end (awaited as the exit while observable). Stopped but still
 * there (a run without --rm): removed by ID, never stopped again; with the client still attached its exit, due now,
 * comes first; with the exit unobservable the end's cause stays the loss, whoever asked for the stop. Running with
 * no refusal on record (the exit unobservable): the stop goes out again. Running after a refusal, or unknown:
 * whoever waits hears why, the loss with it.
 */
function whenStateAnswered(state: Stopping, work: Work & { kind: "state" }, event: Event & { type: "running" | "stopped" | "gone" | "state-unknown" }): Step {
    if (event.type === "gone") {
        if (work.observer === "alive") {
            return { state: { ...state, work: { kind: "exit", reclaim: false } }, effects: [] };
        }

        return goneFor(state.asked, { lost: work.observer.lost, outcome: GONE_UNSEEN });
    }

    if (event.type === "stopped") {
        if (work.observer === "alive") {
            return { state: { ...state, work: { kind: "exit", reclaim: true } }, effects: [] };
        }

        return reclaiming(state, state.id, { lost: work.observer.lost, outcome: STOPPED_UNSEEN });
    }

    if (event.type === "running" && work.refusal === undefined) {
        return { state: { ...state, work: { kind: "stop", observer: work.observer } }, effects: [{ kind: "stop", child: state.child, id: state.id }] };
    }

    let error = work.refusal ?? "";
    if (event.type === "state-unknown") {
        error = work.refusal === undefined ? event.error : `${work.refusal}; ${event.error}`;
    }

    // with the exit unobservable nothing can still report: the session hears it is stranded, and why the exit is unobservable
    const report: Effect = work.observer === "alive" ? { kind: "notice", text: error } : { kind: "stranded", lost: work.observer.lost, reason: error };
    const failed = failedFor(state.asked, error, report);
    // running again only for a child that passed readiness: a failed start whose cleanup was refused stays held, with
    // the reason, for a stop or a reset to try again
    if (work.observer === "alive" && failed.asked.shutdown === "no" && state.ready) {
        return { state: { phase: "running", user: state.user, child: state.child, id: state.id }, effects: failed.effects };
    }

    return { state: { ...state, asked: failed.asked, work: { kind: "idle", observer: work.observer, reason: error } }, effects: failed.effects };
}

/**
 * The exit can no longer be observed: the state check becomes the way to know the container's end, whose cause will
 * carry why; a container the engine called stopped already owes only its removal, which goes out now with the loss.
 */
function observerLost(state: Stopping, error: string): Step {
    const { work } = state;
    if (work.kind === "exit" && work.reclaim) {
        return reclaiming(state, state.id, { lost: error, outcome: STOPPED_UNSEEN });
    }

    if (work.kind === "exit" || work.kind === "idle") {
        const next: Work = { kind: "state", observer: { lost: error }, refusal: undefined };
        return { state: { ...state, work: next }, effects: [{ kind: "check-state", child: state.child, id: state.id }] };
    }

    return { state: { ...state, work: { ...work, observer: { lost: error } } }, effects: [] };
}

/**
 * Cockpit answered, or gave up, while a stop was under way. The container is evidently there while its exit was
 * awaited, so the stop goes out again, unless the engine already called it stopped (then only the removal follows
 * the exit). A readiness success is the one thing that makes running reachable: a container held after a refusal
 * (nothing in flight, no shutdown on record) is running from here, with no start to settle; elsewhere it is kept.
 */
function readinessWhileStopping(state: Stopping, ready: boolean): Step {
    const { work } = state;
    if (ready && work.kind === "idle" && work.observer === "alive" && state.asked.shutdown === "no") {
        return { state: { phase: "running", user: state.user, child: state.child, id: state.id }, effects: [] };
    }

    const next: Stopping = ready ? { ...state, ready: true } : state;
    if (work.kind === "exit" && !work.reclaim) {
        return { state: { ...next, work: { kind: "stop", observer: "alive" } }, effects: [{ kind: "stop", child: state.child, id: state.id }] };
    }

    return { state: next, effects: [] };
}

function whenStopping(state: Stopping, event: Event): Step {
    if (event.type === "stop-requested" || event.type === "shutdown-requested") {
        return askedWhileStopping(state, event.type === "stop-requested" ? "stop" : "shutdown");
    }

    if (!("child" in event) || event.child !== state.child) {
        return { state, effects: [] };
    }

    const { work } = state;
    switch (event.type) {
        case "ready":
        case "readiness-failed":
            return readinessWhileStopping(state, event.type === "ready");
        case "exited":
            return exitWhileStopping(state, event.exit);
        case "exit-failed":
            return observerLost(state, event.error);
        case "stop-ok":
        case "stop-refused":
            return work.kind === "stop" ? whenStopAnswered(state, work, event) : { state, effects: [] };
        case "running":
        case "stopped":
        case "gone":
        case "state-unknown":
            return work.kind === "state" ? whenStateAnswered(state, work, event) : { state, effects: [] };
        default:
            return { state, effects: [] };
    }
}

/**
 * The command's answer after the client left: agreed to, or gone, is the stop; stopped but there is reclaimed by ID;
 * anything else (running, refused, unknown) sends the container to a verification by ID.
 */
function afterClientLeft(state: Draining, event: Event): Step {
    if (event.type === "stop-ok" || event.type === "gone") {
        return goneFor(state.asked, "stopped");
    }

    if (event.type === "stopped") {
        return reclaiming(state, state.id, "stopped");
    }

    return verify({ phase: "verifying", user: state.user, child: state.child, id: state.id, exit: state.exit, asked: state.asked, startOpen: false, left: "stopping" });
}

function whenDraining(state: Draining, event: Event): Step {
    if (event.type === "stop-requested" || event.type === "shutdown-requested") {
        return { state: { ...state, asked: askedBy(state.asked, event.type === "stop-requested" ? "stop" : "shutdown") }, effects: [] };
    }

    if (!("child" in event) || event.child !== state.child) {
        return { state, effects: [] };
    }

    switch (event.type) {
        case "stop-ok":
        case "stop-refused":
        case "running":
        case "stopped":
        case "gone":
        case "state-unknown":
            return afterClientLeft(state, event);
        default:
            return { state, effects: [] };
    }
}

function whenEnded(event: Event): Step {
    if (event.type === "shutdown-requested") {
        return { state: ENDED, effects: [{ kind: "shutdown-settled", code: 0 }] };
    }

    if (event.type === "start-requested") {
        return { state: ENDED, effects: [{ kind: "start-settled", error: ENDING }] };
    }

    return { state: ENDED, effects: [] };
}

/**
 * The lifecycle's one step: the next state and the effects it asks for. Total: an event that means nothing in a
 * state, or that is about a child the container no longer has, changes nothing. The exit observer is attached once,
 * at spawn, for the child's whole life; the container is left only by the current child's exit, or after it by the
 * engine's word (stopped, gone, reclaimed), or by no ID ever coming for it; an engine that cannot tell leaves the ID
 * owned; a shutdown makes the end terminal.
 */
export function reduce(state: State, event: Event): Step {
    switch (state.phase) {
        case "absent":
            return whenAbsent(event);
        case "spawning":
            return whenSpawning(state, event);
        case "starting":
            return whenStarting(state, event);
        case "running":
            return whenRunning(state, event);
        case "verifying":
            return whenVerifying(state, event);
        case "reclaiming":
            return whenReclaiming(state, event);
        case "stopping":
            return whenStopping(state, event);
        case "draining":
            return whenDraining(state, event);
        case "ended":
            return whenEnded(event);
    }
}

/** The container's lifecycle: a driver over `reduce`. */
export class HarnessContainer {
    private state: State = ABSENT;
    /** the shutdown settled, or the session's deadline passed: the lifecycle's generation is closed, and whatever the client or the engine still says is stale */
    private closed = false;
    private starting: Settlement | undefined;
    private stopping: Settlement | undefined;
    private shutdown: ReturnType<typeof Promise.withResolvers<0 | 1>> | undefined;

    constructor(
        private readonly engine: ContainerEngine,
        private readonly reports: Reports,
    ) {}

    get phase(): Phase {
        return this.state.phase;
    }

    /** The session user of a container that exists. */
    get user(): SessionUser | undefined {
        if ("user" in this.state) {
            return this.state.user;
        }

        return undefined;
    }

    /** The ID of the container that is there, for the panel's commands; undefined before the engine wrote one and after the end. */
    get id(): string | undefined {
        if (this.state.phase === "starting") {
            return this.state.creation.kind === "created" ? this.state.creation.id : undefined;
        }

        return "id" in this.state ? this.state.id : undefined;
    }

    /**
     * The shutdown's deadline passed, or the end-of-session removal left a container: SIGKILL is requested for the
     * current child unless its exit was recorded, read through the harness's observer after the loop turn bun needs to
     * record one (test/harness/attached.ts); whether it was requested.
     */
    async abandon(): Promise<boolean> {
        if (!("child" in this.state)) {
            return false;
        }

        // an exit recorded is a child gone; an end unobserved (the wait failed) or none yet leaves a client that may live
        const { child } = this.state;
        const end = await endOf(child);
        if (end !== null && "exit" in end) {
            return false;
        }

        child.kill("SIGKILL");

        return true;
    }

    /**
     * The shutdown settled (closed in the same tick as its effect, so an exit already queued behind it slips through
     * to nothing) or the session's deadline passed: from here the lifecycle is terminal. A late exit or answer changes
     * nothing and starts nothing, the same rule as for a child that is no longer the container's; whoever still waits
     * hears the end (a start as ending, a stop as done, a shutdown the deadline cut short as 1); the child stays
     * known, for `abandon`.
     */
    close(): void {
        this.closed = true;
        this.settle(this.starting, ENDING);
        this.starting = undefined;
        this.settle(this.stopping, undefined);
        this.stopping = undefined;
        this.shutdown?.resolve(1);
    }

    /** Why the container's exit cannot be observed, while the lifecycle still holds the container and no end reported it: for the deadline's line. */
    get loss(): string | undefined {
        const { state } = this;
        if (state.phase === "stopping" && state.work.kind !== "exit" && state.work.observer !== "alive") {
            return state.work.observer.lost;
        }

        if (state.phase === "starting" && state.creation.kind === "pending" && state.creation.observer !== "alive") {
            return state.creation.observer.lost;
        }

        return state.phase === "reclaiming" ? lossOf(state.cause) : undefined;
    }

    /** Whether a stop asked for now would try the engine again: nothing is in flight after it refused or could not tell. */
    get retryable(): boolean {
        return this.state.phase === "stopping" && this.state.work.kind === "idle";
    }

    /** Why the container is held where it is (a refusal, the engine's silence) when it is: the words whoever waited heard. */
    get reason(): string | undefined {
        return this.state.phase === "stopping" && this.state.work.kind === "idle" ? this.state.work.reason : undefined;
    }

    /** What the panel renders, as one value. */
    get shown(): Shown {
        return { phase: this.phase, retryable: this.retryable, reason: this.reason };
    }

    /**
     * Starts the container and resolves once Cockpit answers; the previous owned containers are removed by ID first.
     *
     * @throws {Error} a container is there, the session is ending, the removal or the run failed, or this one ended, never answered, or was stopped before Cockpit answered
     */
    start(user: SessionUser): Promise<void> {
        if (this.closed) {
            return Promise.reject(new Error(ENDING));
        }

        if (this.state.phase !== "absent" && this.state.phase !== "ended") {
            return Promise.reject(new Error(`the container is ${this.state.phase}; stop it first`));
        }

        if (this.starting !== undefined) {
            return Promise.reject(new Error("a start is already waiting"));
        }

        this.starting = Promise.withResolvers<void>();
        const started = this.starting.promise;
        this.dispatch({ type: "start-requested", user });

        return started;
    }

    /**
     * Stops the container and resolves once it is gone; callers of a stop under way join it.
     *
     * @throws {Error} the engine refused, or could not tell whether the container is still there; it stays for another try
     */
    stop(): Promise<void> {
        if (this.closed || this.state.phase === "absent" || this.state.phase === "ended") {
            return Promise.resolve();
        }

        this.stopping ??= Promise.withResolvers<void>();
        const stopped = this.stopping.promise;
        this.dispatch({ type: "stop-requested" });

        return stopped;
    }

    /** Stops the container for good: 0 once it is gone, 1 when the engine refused or could not tell; no start follows. */
    end(): Promise<0 | 1> {
        if (this.shutdown === undefined) {
            this.shutdown = Promise.withResolvers<0 | 1>();
            if (this.closed) {
                this.shutdown.resolve(1);
            } else {
                this.dispatch({ type: "shutdown-requested" });
            }
        }

        return this.shutdown.promise;
    }

    private dispatch(event: Event): void {
        if (this.closed) {
            return;
        }

        const before = this.shown;
        const step = reduce(this.state, event);
        this.state = step.state;
        const after = this.shown;
        if (!dequal(after, before)) {
            this.reports.shown(after);
        }

        for (const effect of step.effects) {
            this.perform(effect);
        }
    }

    /** The effects, at the edge: engine calls answer with events about their child; settlements wake the pending start, stop or shutdown. */
    private perform(effect: Effect): void {
        switch (effect.kind) {
            case "run":
                this.engine.run(effect.user).then(
                    (child) => this.spawned(child),
                    (error: unknown) => this.dispatch({ type: "run-failed", error: reasonOf(error) }),
                );
                return;
            case "await-creation":
                this.engine.created(effect.child).then(
                    (id) => this.dispatch(id === undefined ? { type: "creation-failed", child: effect.child, error: NO_ID } : { type: "created", child: effect.child, id }),
                    (error: unknown) => this.dispatch({ type: "creation-failed", child: effect.child, error: reasonOf(error) }),
                );
                return;
            case "await-ready":
                this.engine.ready(effect.child).then(
                    () => this.dispatch({ type: "ready", child: effect.child }),
                    (error: unknown) => this.dispatch({ type: "readiness-failed", child: effect.child, error: reasonOf(error) }),
                );
                return;
            case "stop":
                this.engine.stop(effect.id).then(
                    () => this.dispatch({ type: "stop-ok", child: effect.child }),
                    (error: unknown) => this.dispatch({ type: "stop-refused", child: effect.child, error: reasonOf(error) }),
                );
                return;
            case "check-state":
                this.engine.state(effect.id).then(
                    (found) => this.dispatch({ type: found, child: effect.child }),
                    (error: unknown) => this.dispatch({ type: "state-unknown", child: effect.child, error: reasonOf(error) }),
                );
                return;
            case "reclaim":
                this.engine.reclaim(effect.id).then(
                    () => this.dispatch({ type: "reclaimed", child: effect.child }),
                    (error: unknown) => this.dispatch({ type: "reclaim-failed", child: effect.child, error: reasonOf(error) }),
                );
                return;
            case "terminate":
                effect.child.kill("SIGTERM");
                return;
            case "ended":
                this.reports.ended(effect.cause);
                return;
            case "notice":
                this.reports.notice(effect.text);
                return;
            case "stranded":
                this.reports.stranded({ lost: effect.lost, reason: effect.reason });
                return;
            case "start-settled":
                this.settle(this.starting, effect.error);
                this.starting = undefined;
                return;
            case "stop-settled":
                this.settle(this.stopping, effect.error);
                this.stopping = undefined;
                return;
            case "shutdown-settled":
                this.shutdown?.resolve(effect.code);
                this.close();
                return;
        }
    }

    /** The child arrived: the harness's one observer tells its end (an exit, or the wait's failure, which is no exit code), then the event. */
    private spawned(child: Child): void {
        if (this.closed) {
            // a run that landed after the close: told to end here, at the boundary, since no event reaches the reducer any more
            void endedOf(child);
            child.kill("SIGTERM");
            return;
        }

        // the client's end as the harness's one observer records it, in that same microtask: an exit, or the wait's failure
        onEnd(child, (end) => {
            this.dispatch("exit" in end ? { type: "exited", child, exit: end.exit } : { type: "exit-failed", child, error: `the container's exit could not be observed: ${end.unobserved}` });
        });
        this.dispatch({ type: "spawned", child });
    }

    private settle(waiter: Settlement | undefined, error: string | undefined): void {
        if (waiter === undefined) {
            return;
        }

        if (error === undefined) {
            waiter.resolve();
        } else {
            waiter.reject(new Error(error));
        }
    }
}

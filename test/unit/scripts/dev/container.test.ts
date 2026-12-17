/// <reference types="bun" />
// The lifecycle's promise, which no type carries: one container at a time, none left behind, every end accounted
// once, whatever order the engine's answers and the child's end arrive in. The reducer is driven with hand-written
// event sequences and with generated ones under four invariants; the driver with a fake engine, by hand and through
// a model run over generated command sequences.
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import fc from "fast-check";
import { dequal } from "dequal/lite";

import {
    awaitCreation,
    type Cause,
    type Child,
    cleanupContainers,
    CLIENT_LEFT,
    containerEngine,
    type ContainerEngine,
    devRunArguments,
    type Effect,
    type Event,
    HarnessContainer,
    leftoversFrom,
    leftoversOf,
    NO_ID,
    presenceOf,
    reduce,
    removeThenSpawn,
    type Reports,
    type Shown,
    type Stranding,
} from "../../../../scripts/dev/container";
import type { Outcome } from "../../../../scripts/dev/util";
import { ROOT } from "../../../../test/harness/container/engine";
import { commandsKnobs, fuzz, reportDirectory } from "../../fuzz";
import { startCaptured } from "../../../harness/attached";
import { runLabels } from "../../../harness/container/engine";
import { type Fake, type Record, childAt, fakeEngine, flush, harnessWith, up } from "./fake-engine";

const property = fuzz(import.meta.path);

const CHILD = childAt("a.cid");
const OTHER = childAt("b.cid");
const STOPPED_BEFORE_READY = "the container was stopped before Cockpit answered";
const WAIT_ERROR = "the container's exit could not be observed: Error: waitpid failed";
const GONE = "the container is gone";

/** Folds the events through the reducer from a requested start and returns the last phase with every effect in order. */
function play(events: readonly Event[]): { phase: string; effects: Effect[] } {
    let state = reduce({ phase: "absent" }, { type: "start-requested", user: "root" }).state;
    const effects: Effect[] = [];
    for (const event of events) {
        const step = reduce(state, event);
        state = step.state;
        effects.push(...step.effects);
    }

    return { phase: state.phase, effects };
}

const spawned: Event = { type: "spawned", child: CHILD };
const created: Event = { type: "created", child: CHILD, id: "idA" };
const ready: Event = { type: "ready", child: CHILD };
const unanswered: Event = { type: "readiness-failed", child: CHILD, error: "did not answer 200 within 120 s" };
const stopRequested: Event = { type: "stop-requested" };
const shutdownRequested: Event = { type: "shutdown-requested" };
const stopOk: Event = { type: "stop-ok", child: CHILD };
const refused: Event = { type: "stop-refused", child: CHILD, error: "podman stop exited with 125" };
const exited = (code: number): Event => ({ type: "exited", child: CHILD, exit: `exit ${code}` });
const exitFailed: Event = { type: "exit-failed", child: CHILD, error: "wait error" };
const stillRunning: Event = { type: "running", child: CHILD };
const stopped: Event = { type: "stopped", child: CHILD };
const gone: Event = { type: "gone", child: CHILD };
const unknown: Event = { type: "state-unknown", child: CHILD, error: "podman exited with 125" };
const stateUnknown: Event = { type: "state-unknown", child: CHILD, error: "inspect failed" };
const reclaimed: Event = { type: "reclaimed", child: CHILD };
const reclaimFailed: Event = { type: "reclaim-failed", child: CHILD, error: "rm failed" };
const creationFailed: Event = { type: "creation-failed", child: CHILD, error: NO_ID };
const UNREADABLE = "the cidfile could not be read: EACCES";
const unreadable: Event = { type: "creation-failed", child: CHILD, error: UNREADABLE };

const AWAIT_CREATION: Effect = { kind: "await-creation", child: CHILD };
const AWAIT_READY: Effect = { kind: "await-ready", child: CHILD };
const STOP: Effect = { kind: "stop", child: CHILD, id: "idA" };
const CHECK: Effect = { kind: "check-state", child: CHILD, id: "idA" };
const RECLAIM: Effect = { kind: "reclaim", child: CHILD, id: "idA" };
const ENDED_ABANDONED: Effect = { kind: "ended", cause: { abandoned: "idA" } };
const EXITED_BEFORE_READY = (code: number): Effect => ({ kind: "start-settled", error: `the container's client ended: exit ${code} before Cockpit answered` });
const STARTED: Effect = { kind: "start-settled" };
const STOPPED: Effect = { kind: "stop-settled" };
const STOPPED_EARLY: Effect = { kind: "start-settled", error: STOPPED_BEFORE_READY };
const REFUSED: Effect = { kind: "stop-settled", error: "podman stop exited with 125" };
const ENDED_STOPPED: Effect = { kind: "ended", cause: "stopped" };
const EXITED_0: Effect = { kind: "ended", cause: { exit: "exit 0" } };
/** The end of a container whose exit observation failed with "wait error": its cause carries that with the engine's word. */
const UNSEEN = (outcome: string): Effect => ({ kind: "ended", cause: { lost: "wait error", outcome } });
const ENDED_LOST = UNSEEN(GONE);
const ENDED_STOPPED_UNSEEN = UNSEEN("it was found stopped and removed by ID");
const ENDED_NO_ID = UNSEEN(NO_ID);
const NOTICE_REFUSED: Effect = { kind: "notice", text: "podman stop exited with 125" };
const STRANDED: Effect = { kind: "stranded", lost: "wait error", reason: "podman exited with 125" };
/** A stranding of a container whose client's exit was seen before the engine lost track of it. */
const STRANDED_SEEN = (reason: string): Effect => ({ kind: "stranded", lost: "the container's client exited already", reason });
const TERMINATE: Effect = { kind: "terminate", child: CHILD };
const FAILED_UNREADABLE: Effect = { kind: "start-settled", error: UNREADABLE };
const SHUTDOWN_0: Effect = { kind: "shutdown-settled", code: 0 };
const SHUTDOWN_1: Effect = { kind: "shutdown-settled", code: 1 };
const UP: Effect[] = [AWAIT_CREATION, AWAIT_READY, STARTED];

// Every ordering with a corner in it, and the plain paths beside them: the phase and the effects are the whole
// outcome, so an end reported twice, never, or as a code it was not would show here.
test.each<[string, Event[], string, Effect[]]>([
    ["a start that answers", [spawned, created, ready], "running", UP],
    ["readiness before the cidfile", [spawned, ready, created], "running", UP],
    ["a stop before creation waits for the ID, then goes out", [spawned, stopRequested, created, stopOk, exited(0)], "absent", [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, STOP, ENDED_STOPPED, STOPPED]],
    ["a second stop before creation joins the first", [spawned, stopRequested, stopRequested, created, stopOk, exited(0)], "absent", [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, STOP, ENDED_STOPPED, STOPPED]],
    ["a stop agreed to, then readiness: the container is there, the stop goes out again", [spawned, created, stopRequested, stopOk, ready, stopOk, exited(0)], "absent", [AWAIT_CREATION, AWAIT_READY, STOP, STOPPED_EARLY, STOP, ENDED_STOPPED, STOPPED]],
    ["a stop agreed to, then the exit", [spawned, created, ready, stopRequested, stopOk, exited(0)], "absent", [...UP, STOP, ENDED_STOPPED, STOPPED]],
    ["a stop refused while the container is there: running again, the refusal thrown", [spawned, created, ready, stopRequested, refused, stillRunning], "running", [...UP, STOP, CHECK, REFUSED]],
    ["a stop refused but the container already gone: the exit ends it", [spawned, created, ready, stopRequested, refused, gone, exited(0)], "absent", [...UP, STOP, CHECK, ENDED_STOPPED, STOPPED]],
    ["a stop refused, running again, then the container's own end", [spawned, created, ready, stopRequested, refused, stillRunning, exited(1), stopped], "absent", [...UP, STOP, CHECK, REFUSED, CHECK, { kind: "ended", cause: { exit: "exit 1" } }]],
    ["readiness fails before creation: the cleanup waits for the ID", [spawned, unanswered, created, stopOk, exited(0)], "absent", [AWAIT_CREATION, AWAIT_READY, { kind: "start-settled", error: "did not answer 200 within 120 s" }, STOP, ENDED_STOPPED]],
    ["readiness fails after creation: the cleanup goes out at once", [spawned, created, unanswered, stopOk, exited(0)], "absent", [AWAIT_CREATION, AWAIT_READY, STOP, { kind: "start-settled", error: "did not answer 200 within 120 s" }, ENDED_STOPPED]],
    [
        "a cleanup refused and the container there: held, not running, the refusal noticed",
        [spawned, created, unanswered, refused, stillRunning],
        "stopping",
        [AWAIT_CREATION, AWAIT_READY, STOP, { kind: "start-settled", error: "did not answer 200 within 120 s" }, CHECK, NOTICE_REFUSED],
    ],
    [
        "a cleanup refused and the engine unable to tell: held, both reasons noticed",
        [spawned, created, unanswered, refused, unknown],
        "stopping",
        [AWAIT_CREATION, AWAIT_READY, STOP, { kind: "start-settled", error: "did not answer 200 within 120 s" }, CHECK, { kind: "notice", text: "podman stop exited with 125; podman exited with 125" }],
    ],
    [
        "a stop refused before Cockpit answered, the container there: held, the stop rejected",
        [spawned, created, stopRequested, refused, stillRunning],
        "stopping",
        [AWAIT_CREATION, AWAIT_READY, STOP, STOPPED_EARLY, CHECK, REFUSED],
    ],
    [
        "a container held after a stop refused before its readiness answered, which then answers: running from there, no start to settle; a refused stop leaves it running",
        [spawned, created, stopRequested, refused, stillRunning, ready, stopRequested, refused, stillRunning],
        "running",
        [AWAIT_CREATION, AWAIT_READY, STOP, STOPPED_EARLY, CHECK, REFUSED, STOP, CHECK, REFUSED],
    ],
    [
        "a never-ready container held after a refused cleanup dies on its own: its exit is the cause",
        [spawned, created, unanswered, refused, stillRunning, exited(1), stopped],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, STOP, { kind: "start-settled", error: "did not answer 200 within 120 s" }, CHECK, NOTICE_REFUSED, CHECK, { kind: "ended", cause: { exit: "exit 1" } }],
    ],
    [
        "a container that dies before Cockpit answers",
        [spawned, created, exited(137), stopped],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, CHECK, EXITED_BEFORE_READY(137), { kind: "ended", cause: { exit: "exit 137" } }],
    ],
    ["the client exits before the ID is known: the state is checked once it is", [spawned, exited(0), created, stopped], "absent", [AWAIT_CREATION, AWAIT_READY, CHECK, EXITED_BEFORE_READY(0), { kind: "ended", cause: { exit: "exit 0" } }]],
    ["the client exits and no ID ever comes: its end was the container's", [spawned, exited(0), creationFailed], "absent", [AWAIT_CREATION, AWAIT_READY, EXITED_BEFORE_READY(0), { kind: "ended", cause: { exit: "exit 0" } }]],
    [
        "the client exits while the container runs on (a detached run): reclaimed by ID, the start fails, abandoned",
        [spawned, created, exited(0), stillRunning, reclaimed],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, CHECK, RECLAIM, { kind: "start-settled", error: CLIENT_LEFT }, ENDED_ABANDONED],
    ],
    ["a running container's client leaves: reclaimed, abandoned", [spawned, created, ready, exited(0), stillRunning, reclaimed], "absent", [...UP, CHECK, RECLAIM, ENDED_ABANDONED]],
    ["a shutdown asked for while reclaiming: terminal once reclaimed", [spawned, created, ready, exited(0), stillRunning, shutdownRequested, reclaimed], "ended", [...UP, CHECK, RECLAIM, ENDED_ABANDONED, SHUTDOWN_0]],
    ["a reclaim the engine refused: the ID stays owned, stranded with the engine's reason", [spawned, created, ready, exited(0), stillRunning, reclaimFailed], "stopping", [...UP, CHECK, RECLAIM, STRANDED_SEEN("rm failed")]],
    ["the engine cannot tell whether the container runs on: the ID stays owned, stranded with the reason", [spawned, created, ready, exited(0), stateUnknown], "stopping", [...UP, CHECK, STRANDED_SEEN("inspect failed")]],
    [
        "a stop asked for while an unknown state left the ID owned goes out again; the container stopped and there is reclaimed, the end naming the exit seen already",
        [spawned, created, ready, exited(0), stateUnknown, stopRequested, stopOk, stopped, reclaimed],
        "absent",
        [...UP, CHECK, STRANDED_SEEN("inspect failed"), STOP, CHECK, RECLAIM, { kind: "ended", cause: { lost: "the container's client exited already", outcome: "it was found stopped and removed by ID" } }, STOPPED],
    ],
    ["a stop asked for while draining joins the pending stop", [spawned, created, ready, stopRequested, exited(0), stopRequested, stopOk], "absent", [...UP, STOP, ENDED_STOPPED, STOPPED]],
    [
        "a stop asked for while the engine's run is under way is held, and the start fails as stopped once the child is there",
        [stopRequested, spawned, created, stopOk, exited(0)],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, STOP, ENDED_STOPPED, STOPPED],
    ],
    ["a run that fails fails the start with the engine's reason", [{ type: "run-failed", error: "podman rm exited with 125: in use" }], "absent", [{ kind: "start-settled", error: "podman rm exited with 125: in use" }]],
    ["a shutdown while the run is under way, then the run fails: terminal", [shutdownRequested, { type: "run-failed", error: "no image" }], "ended", [{ kind: "start-settled", error: "no image" }, SHUTDOWN_0]],
    [
        "a stop asked for while the exit is verified: the container the engine calls stopped is reclaimed, then the stop settles with the verdict",
        [spawned, created, ready, exited(0), stopRequested, stopped, reclaimed],
        "absent",
        [...UP, CHECK, RECLAIM, { kind: "ended", cause: { exit: "exit 0" } }, STOPPED],
    ],
    [
        "the exit observation fails before creation: the start fails once, the creation brings the state check",
        [spawned, exitFailed, created, gone],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, { kind: "start-settled", error: "wait error" }, CHECK, ENDED_LOST],
    ],
    ["the exit observation fails while running: the engine says gone; the end carries the loss", [spawned, created, ready, exitFailed, gone], "absent", [...UP, CHECK, ENDED_LOST]],
    ["the exit observation fails while running: present, so a stop, agreed, gone", [spawned, created, ready, exitFailed, stillRunning, stopOk, gone], "absent", [...UP, CHECK, STOP, CHECK, ENDED_LOST]],
    [
        "the exit observation fails and the engine cannot tell: stranded with both reasons; a stop asked for later succeeds",
        [spawned, created, ready, exitFailed, unknown, stopRequested, stopOk, gone],
        "absent",
        [...UP, CHECK, STRANDED, STOP, CHECK, ENDED_LOST, STOPPED],
    ],
    ["the exit observation fails while a stop is in flight", [spawned, created, ready, stopRequested, exitFailed, stopOk, gone], "absent", [...UP, STOP, CHECK, ENDED_LOST, STOPPED]],
    [
        "the engine cannot tell after a refusal: running again with both reasons",
        [spawned, created, ready, stopRequested, refused, unknown],
        "running",
        [...UP, STOP, CHECK, { kind: "stop-settled", error: "podman stop exited with 125; podman exited with 125" }],
    ],
    ["a shutdown: terminal once the container is gone", [spawned, created, ready, shutdownRequested, stopOk, exited(0)], "ended", [...UP, STOP, ENDED_STOPPED, SHUTDOWN_0]],
    [
        "a shutdown refused while the container is there: noticed, 1 once, terminal; its later end is verified, the container reclaimed, the end reported",
        [spawned, created, ready, shutdownRequested, refused, stillRunning, exited(1), stopped, reclaimed],
        "ended",
        [...UP, STOP, CHECK, NOTICE_REFUSED, SHUTDOWN_1, CHECK, RECLAIM, ENDED_STOPPED],
    ],
    ["a shutdown before creation waits for the ID", [spawned, shutdownRequested, created, stopOk, exited(0)], "ended", [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, STOP, ENDED_STOPPED, SHUTDOWN_0]],
    ["a stop, then a shutdown on top of it: both settle once the container is gone", [spawned, stopRequested, shutdownRequested, created, stopOk, exited(0)], "ended", [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, STOP, ENDED_STOPPED, STOPPED, SHUTDOWN_0]],
    ["a shutdown settles once when the exit lands before the stop's answer", [spawned, shutdownRequested, created, exited(0), stopOk], "ended", [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, STOP, ENDED_STOPPED, SHUTDOWN_0]],
    [
        "a stop, then a shutdown on top of it, the client gone before the stop's answer: both settle once it landed",
        [spawned, created, ready, stopRequested, shutdownRequested, exited(0), stopOk],
        "ended",
        [...UP, STOP, ENDED_STOPPED, STOPPED, SHUTDOWN_0],
    ],
    [
        "no ID after the exit observation failed: the start failed once already; lost",
        [spawned, exitFailed, creationFailed],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, { kind: "start-settled", error: "wait error" }, ENDED_NO_ID],
    ],
    ["a shutdown waiting for an ID that never comes: lost, 1, terminal", [spawned, shutdownRequested, exitFailed, creationFailed], "ended", [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, ENDED_NO_ID, SHUTDOWN_1]],
    [
        "a stop waiting while no ID comes for a live child: told to end, the stop settles with its exit",
        [spawned, stopRequested, creationFailed, exited(143)],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, TERMINATE, { kind: "ended", cause: { exit: "exit 143" } }, STOPPED],
    ],
    [
        "the cidfile unreadable while the child lives: the start fails with the reason, the child is told to end, its exit ends it",
        [spawned, unreadable, ready, exited(143)],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, FAILED_UNREADABLE, TERMINATE, { kind: "ended", cause: { exit: "exit 143" } }],
    ],
    [
        "a stop asked for while the child told to end is still there settles with its exit",
        [spawned, unreadable, stopRequested, exited(143)],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, FAILED_UNREADABLE, TERMINATE, { kind: "ended", cause: { exit: "exit 143" } }, STOPPED],
    ],
    ["a shutdown asked for while the child told to end is still there: terminal once it exited", [spawned, unreadable, shutdownRequested, exited(0)], "ended", [AWAIT_CREATION, AWAIT_READY, FAILED_UNREADABLE, TERMINATE, EXITED_0, SHUTDOWN_0]],
    ["the child told to end loses its exit observer: lost", [spawned, unreadable, exitFailed], "absent", [AWAIT_CREATION, AWAIT_READY, FAILED_UNREADABLE, TERMINATE, UNSEEN("it was told to end and no ID came for it")]],
    ["a creation failure once the ID is known changes nothing", [spawned, created, creationFailed, ready], "running", UP],
    ["the client exits while the stop command is still out: the stop settles with the engine's agreement", [spawned, created, ready, stopRequested, exited(0), stopOk], "absent", [...UP, STOP, ENDED_STOPPED, STOPPED]],
    ["a shutdown while draining settles once the answer landed", [spawned, created, ready, stopRequested, exited(0), shutdownRequested, stopOk], "ended", [...UP, STOP, ENDED_STOPPED, STOPPED, SHUTDOWN_0]],
    [
        "the client exits while the stop command is still out and the engine refuses: the container is verified, runs on, is reclaimed, and that is the stop",
        [spawned, created, ready, stopRequested, exited(0), refused, stillRunning, reclaimed],
        "absent",
        [...UP, STOP, CHECK, RECLAIM, ENDED_STOPPED, STOPPED],
    ],
    [
        "the client exits while a state check is out and the container runs on: verified, reclaimed, that is the stop",
        [spawned, created, ready, stopRequested, refused, exited(0), stillRunning, stillRunning, reclaimed],
        "absent",
        [...UP, STOP, CHECK, CHECK, RECLAIM, ENDED_STOPPED, STOPPED],
    ],
    [
        "the client exits while a state check is out and the container is there, stopped: reclaimed by ID, never stopped again",
        [spawned, created, ready, stopRequested, refused, exited(0), stopped, reclaimed],
        "absent",
        [...UP, STOP, CHECK, RECLAIM, ENDED_STOPPED, STOPPED],
    ],
    [
        "a stop agreed to, the exit unobservable, the container there but stopped (a run without --rm): reclaimed once, never stopped again, the end the loss",
        [spawned, created, ready, stopRequested, stopOk, exitFailed, stopped, reclaimed],
        "absent",
        [...UP, STOP, CHECK, RECLAIM, ENDED_STOPPED_UNSEEN, STOPPED],
    ],
    [
        "the exit observation fails while running and the engine finds the container stopped but there: reclaimed, the end the loss, nobody asked",
        [spawned, created, ready, exitFailed, stopped, reclaimed],
        "absent",
        [...UP, CHECK, RECLAIM, ENDED_STOPPED_UNSEEN],
    ],
    [
        "the exit observation fails while running: present, so a stop, agreed, found stopped but there: reclaimed, the end the loss",
        [spawned, created, ready, exitFailed, stillRunning, stopOk, stopped, reclaimed],
        "absent",
        [...UP, CHECK, STOP, CHECK, RECLAIM, ENDED_STOPPED_UNSEEN],
    ],
    [
        "a stop refused, the container stopped but there, its client still attached: its exit, due now, is awaited, then the container is removed by ID, then the stop settles",
        [spawned, created, ready, stopRequested, refused, stopped, exited(0), reclaimed],
        "absent",
        [...UP, STOP, CHECK, RECLAIM, ENDED_STOPPED, STOPPED],
    ],
    [
        "a stop refused, the container stopped but there, then the exit observation fails: removed by ID at once, never checked again, the end the loss",
        [spawned, created, ready, stopRequested, refused, stopped, exitFailed, reclaimed],
        "absent",
        [...UP, STOP, CHECK, RECLAIM, ENDED_STOPPED_UNSEEN, STOPPED],
    ],
    [
        "a stop agreed to, the exit unobservable, the container found stopped, the removal refused: stranded with the loss and the engine's reason; the loss stays the reason through a later stop",
        [spawned, created, ready, stopRequested, stopOk, exitFailed, stopped, reclaimFailed, stopRequested, stopOk, gone],
        "absent",
        [...UP, STOP, CHECK, RECLAIM, { kind: "stop-settled", error: "rm failed" }, { kind: "stranded", lost: "wait error", reason: "rm failed" }, STOP, CHECK, ENDED_LOST, STOPPED],
    ],
    [
        "a stop refused before Cockpit answered, the container stopped but there: a readiness then sends nothing; the exit, the removal by ID, the stop",
        [spawned, created, stopRequested, refused, stopped, ready, exited(0), reclaimed],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, STOP, STOPPED_EARLY, CHECK, RECLAIM, ENDED_STOPPED, STOPPED],
    ],
    [
        "the client exits while the stop command is still out and the engine refuses after; the container stopped but there: reclaimed, then the stop settles",
        [spawned, created, ready, stopRequested, exited(0), refused, stopped, reclaimed],
        "absent",
        [...UP, STOP, CHECK, RECLAIM, ENDED_STOPPED, STOPPED],
    ],
    [
        "a stop held before the ID, the client gone before it: settled only once the late ID is verified, by a reclaim",
        [stopRequested, spawned, exited(0), created, stillRunning, reclaimed],
        "absent",
        [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, CHECK, RECLAIM, ENDED_STOPPED, STOPPED],
    ],
    [
        "a shutdown held before the ID, the client gone before it, the late ID gone too: settled as the stop",
        [shutdownRequested, spawned, exited(0), created, gone],
        "ended",
        [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, CHECK, ENDED_STOPPED, SHUTDOWN_0],
    ],
    ["a stop held before the ID, the client gone, and no ID ever: settled, nothing to stop", [stopRequested, spawned, exited(0), creationFailed], "absent", [AWAIT_CREATION, AWAIT_READY, STOPPED_EARLY, ENDED_STOPPED, STOPPED]],
    [
        "the client exits with nothing out after a failed stop: verified at once",
        [spawned, created, ready, stopRequested, refused, unknown, exited(0), stopped],
        "absent",
        [...UP, STOP, CHECK, { kind: "stop-settled", error: "podman stop exited with 125; podman exited with 125" }, CHECK, { kind: "ended", cause: { exit: "exit 0" } }],
    ],
    ["a stale child's answers change nothing", [spawned, created, ready, { type: "exited", child: OTHER, exit: "exit 9" }, { type: "stop-ok", child: OTHER }, { type: "ready", child: OTHER }], "running", UP],
    [
        "a previous child's readiness failure does not stop its replacement",
        [spawned, created, exited(125), stopped, { type: "start-requested", user: "root" }, { type: "spawned", child: OTHER }, unanswered],
        "starting",
        [AWAIT_CREATION, AWAIT_READY, CHECK, EXITED_BEFORE_READY(125), { kind: "ended", cause: { exit: "exit 125" } }, { kind: "run", user: "root" }, { kind: "await-creation", child: OTHER }, { kind: "await-ready", child: OTHER }],
    ],
    ["an answer to no pending question changes nothing", [spawned, created, ready, stopRequested, stillRunning, unknown, stopOk, stopOk, exited(0)], "absent", [...UP, STOP, ENDED_STOPPED, STOPPED]],
])("%s", (_name, events, phase, effects) => {
    expect(play(events)).toEqual({ phase, effects });
});

test("a shutdown of nothing is terminal at once, and a start after it is refused", () => {
    const ended = reduce({ phase: "absent" }, shutdownRequested);
    expect(ended).toEqual({ state: { phase: "ended" }, effects: [SHUTDOWN_0] });
    expect(reduce(ended.state, { type: "start-requested", user: "root" })).toEqual({ state: { phase: "ended" }, effects: [{ kind: "start-settled", error: "the session is ending" }] });
});

// the current child three times in four: a stale child's events change nothing, so they only dilute a sequence
const anyChild = fc.constantFrom(CHILD, CHILD, CHILD, OTHER);
const anyEvent: fc.Arbitrary<Event> = fc.oneof(
    fc.constant<Event>({ type: "start-requested", user: "root" }),
    fc.constant<Event>({ type: "run-failed", error: "no image" }),
    fc.constant<Event>(stopRequested),
    fc.constant<Event>(shutdownRequested),
    anyChild.map((child): Event => ({ type: "spawned", child })),
    anyChild.map((child): Event => ({ type: "created", child, id: `id-${child.cidfile}` })),
    anyChild.map((child): Event => ({ type: "creation-failed", child, error: "no ID" })),
    anyChild.map((child): Event => ({ type: "ready", child })),
    anyChild.map((child): Event => ({ type: "readiness-failed", child, error: "no answer" })),
    anyChild.map((child): Event => ({ type: "stop-ok", child })),
    anyChild.map((child): Event => ({ type: "stop-refused", child, error: "refused" })),
    fc.tuple(anyChild, fc.integer({ min: 0, max: 255 })).map(([child, code]): Event => ({ type: "exited", child, exit: `exit ${code}` })),
    anyChild.map((child): Event => ({ type: "exit-failed", child, error: "lost" })),
    anyChild.map((child): Event => ({ type: "running", child })),
    anyChild.map((child): Event => ({ type: "stopped", child })),
    anyChild.map((child): Event => ({ type: "gone", child })),
    anyChild.map((child): Event => ({ type: "state-unknown", child, error: "unknown" })),
    anyChild.map((child): Event => ({ type: "reclaimed", child })),
    anyChild.map((child): Event => ({ type: "reclaim-failed", child, error: "refused" })),
);

type Lifecycle = ReturnType<typeof reduce>["state"];

/** The child a state is about, if any. */
function childOf(state: Lifecycle): Child | undefined {
    return "child" in state ? state.child : undefined;
}

/** (c) an answer about a child that is not the container's changes nothing. */
function staleChangesNothing(state: Lifecycle, event: Event, step: ReturnType<typeof reduce>): void {
    if ("child" in event && event.type !== "spawned" && event.child !== childOf(state)) {
        expect(step).toEqual({ state, effects: [] });
    }
}

/** What may take a state with a container to absent, ended or draining: the current child's exit, or the engine's word about that child afterwards. */
function leaving(state: Lifecycle, event: Event): boolean {
    if (!("child" in event) || !("child" in state) || event.child !== state.child) {
        return false;
    }

    switch (state.phase) {
        case "starting":
            return (
                (event.type === "exited" && state.creation.kind === "none") ||
                (event.type === "creation-failed" && state.creation.kind === "pending" && state.creation.observer !== "alive") ||
                (event.type === "exit-failed" && state.creation.kind === "none")
            );
        case "running":
            return false;
        case "verifying":
            return event.type === "stopped" || event.type === "gone" || (event.type === "creation-failed" && state.id === undefined);
        case "reclaiming":
            return event.type === "reclaimed";
        case "stopping":
            return (event.type === "exited" && state.work.kind === "exit" && !state.work.reclaim) || (event.type === "gone" && state.work.kind === "state" && state.work.observer !== "alive");
        case "draining":
            return event.type === "stop-ok" || event.type === "gone";
        default:
            return false;
    }
}

/** (a) a container is left (for absent or ended) only by the current child's exit or by the engine's word about it afterwards (not running, reclaimed, gone, unknowable), or by no ID and no exit ever coming. */
function leftOnlyByExit(state: Lifecycle, event: Event, next: Lifecycle): void {
    const hadContainer = "child" in state;
    const leaves = next.phase === "absent" || next.phase === "ended";
    if (!hadContainer || !leaves) {
        return;
    }

    expect(leaving(state, event)).toBe(true);
}

/** (b) a stopping container with an observable exit always waits for something, unless its shutdown already failed or it never passed readiness (held after a refused cleanup, for a stop or a reset to try again). */
function nothingStuck(next: Lifecycle): void {
    if (next.phase === "stopping" && next.work.kind === "idle" && next.work.observer === "alive") {
        expect(next.asked.shutdown === "settled" || !next.ready).toBe(true);
    }
}

/** (e) running means the current child passed readiness: no refusal or silence of the engine puts a container there. */
function runningImpliesReady(next: Lifecycle, ready: ReadonlySet<Child>): void {
    if (next.phase === "running") {
        expect(ready.has(next.child)).toBe(true);
    }
}

interface Open {
    start: boolean;
    stop: boolean;
    shutdown: boolean;
}

/** What the event opens: a start by its request (the engine's run follows, or a refusal settles it at once), a stop by a request the state takes, a shutdown by its request. */
function opens(open: Open, state: Lifecycle, event: Event): void {
    const stopAccepted = state.phase !== "absent" && state.phase !== "ended";
    // a start is taken when absent (the run follows) or answered at once when ended; elsewhere the driver refuses it before the reducer sees it
    const startTaken = state.phase === "absent" || state.phase === "ended";
    if (event.type === "start-requested" && startTaken) open.start = true;
    if (event.type === "stop-requested" && stopAccepted) open.stop = true;
    if (event.type === "shutdown-requested") open.shutdown = true;
}

/** How many effects of `kind` the step carries. */
function countEffects(step: ReturnType<typeof reduce>, kind: Effect["kind"]): number {
    return step.effects.filter((effect) => effect.kind === kind).length;
}

/** (d) one settlement per start and per stop, never one without a request, none open outside starting or stopping; a shutdown settles only once asked. */
function settlesOnce(open: Open, state: Lifecycle, event: Event, step: ReturnType<typeof reduce>): void {
    opens(open, state, event);
    const starts = countEffects(step, "start-settled");
    const stops = countEffects(step, "stop-settled");
    const shutdowns = countEffects(step, "shutdown-settled");

    expect(starts).toBeLessThanOrEqual(open.start ? 1 : 0);
    expect(stops).toBeLessThanOrEqual(open.stop ? 1 : 0);
    expect(shutdowns).toBeLessThanOrEqual(open.shutdown ? 1 : 0);
    if (starts === 1) open.start = false;
    if (stops === 1) open.stop = false;
    if (shutdowns === 1 && event.type !== "shutdown-requested") open.shutdown = false;
    // a start waits while the engine runs, until Cockpit answers, and through the verification and removal that a client's early exit brings
    const startMayWait = new Set(["spawning", "starting", "verifying", "reclaiming"]);
    if (!startMayWait.has(step.state.phase)) expect(open.start).toBe(false);
    // a stop asked for before creation is held while starting, until the ID is known; one asked for during a verification waits for the verdict
    const stopMayWait = new Set(["spawning", "stopping", "starting", "verifying", "reclaiming", "draining"]);
    if (!stopMayWait.has(step.state.phase)) expect(open.stop).toBe(false);
}

/** The driver's side of a `run` effect, in one of its orders: the engine's run succeeds and the spawn is the next event (the generated events supply the other orders: a run that fails, a stop or shutdown asked for meanwhile). */
function spawnAfter(step: ReturnType<typeof reduce>): Lifecycle {
    const run = step.effects.find((effect) => effect.kind === "run");
    if (run === undefined) {
        return step.state;
    }

    const spawned = reduce(step.state, { type: "spawned", child: CHILD });
    // the whole list: one observer of the creation and one of the readiness, nothing else, nothing twice
    expect(spawned.effects.map((effect) => effect.kind)).toEqual(["await-creation", "await-ready"]);

    return spawned.state;
}

/** One observer per wait in any step: a run, a creation and a readiness are each awaited by one effect at most, so no answer arrives twice. */
function oneObserverPerWait(step: ReturnType<typeof reduce>): void {
    for (const wait of ["run", "await-creation", "await-ready"] as const) {
        expect(countEffects(step, wait)).toBeLessThanOrEqual(1);
    }
}

property(
    "over any event sequence: a container left only by its exit, by gone after a lost exit or by no ID, nothing stuck while stopping, stale children change nothing, every start and stop settles once",
    fc.record({ spawnFirst: fc.boolean(), steps: fc.array(fc.tuple(anyEvent, fc.boolean()), { minLength: 8, maxLength: 40 }) }),
    ({ spawnFirst, steps }) => {
        const open = { start: true, stop: false, shutdown: false };
        // the children that passed readiness; a child spawned again is a new generation, ready no more
        const ready = new Set<Child>();
        const started = reduce({ phase: "absent" }, { type: "start-requested", user: "root" });
        oneObserverPerWait(started);
        let state = spawnFirst ? spawnAfter(started) : started.state;

        // each step's boolean says whether the engine's run, when one is out, completes before the next event; when it
        // does not, the spawning state survives and the generated events (a spawn, a run failure, a stop, a shutdown) reach it
        for (const [event, spawnNow] of steps) {
            // a spawn the reducer takes (while spawning) is a new generation of its child; a stale one changes nothing
            if (event.type === "spawned" && state.phase === "spawning") ready.delete(event.child);
            if (event.type === "ready" && "child" in state && event.child === state.child) ready.add(event.child);
            const step = reduce(state, event);
            oneObserverPerWait(step);
            staleChangesNothing(state, event, step);
            leftOnlyByExit(state, event, step.state);
            nothingStuck(step.state);
            runningImpliesReady(step.state, ready);
            settlesOnce(open, state, event, step);
            if (spawnNow && step.effects.some((effect) => effect.kind === "run")) ready.delete(CHILD);
            state = spawnNow ? spawnAfter(step) : step.state;
        }
    },
);

test("a restart stops the running container by ID before the next starts, reports every phase once, and the end it caused is 'stopped'", async () => {
    const fake = fakeEngine();
    const { harness, ends, phases } = harnessWith(fake);
    const first = await up(fake, harness);

    const stopped = harness.stop();
    await flush();
    fake.stopOk(first);
    await flush();
    fake.die(first, 0);
    await stopped;
    const second = await up(fake, harness, "limited");

    expect(fake.log).toEqual(["run root", "ready?", "stop id1", "remove id1", "run limited", "ready?"]);
    expect([harness.phase, harness.user, second.id, ends]).toEqual(["running", "limited", "id2", ["stopped"]]);
    expect(phases).toEqual(["spawning", "starting", "running", "stopping", "absent", "spawning", "starting", "running"]);
});

test("a run removes every previous container first, each awaited; a removal held holds the spawn, one that fails spawns nothing", async () => {
    const order: string[] = [];
    const held = Promise.withResolvers<void>();
    const remove = (id: string): Promise<void> => {
        order.push(`remove ${id}`);
        return id === "id-a" ? held.promise : Promise.resolve();
    };
    const spawn = (): string => {
        order.push("spawn");
        return "child";
    };

    const run = removeThenSpawn(["id-a", "id-b"], remove, spawn);
    await flush();
    expect(order).toEqual(["remove id-a"]);
    held.resolve();
    expect([await run, order]).toEqual(["child", ["remove id-a", "remove id-b", "spawn"]]);

    const failing: string[] = [];
    const refuse = (id: string): Promise<void> => {
        failing.push(id);
        return Promise.reject(new Error(`rm ${id} refused`));
    };
    const refused = removeThenSpawn(["id-c", "id-d"], refuse, () => failing.push("spawn"));
    await expect(refused).rejects.toThrow("rm id-c refused");
    expect(failing).toEqual(["id-c"]);
});

test("a restart whose removal of the previous container fails spawns nothing and fails with the engine's reason", async () => {
    const fake = fakeEngine();
    const { harness } = harnessWith(fake);
    const first = await up(fake, harness);
    const stopped = harness.stop();
    await flush();
    fake.stopOk(first);
    await flush();
    fake.die(first, 0);
    await stopped;

    fake.cleanup.removalFails = { id1: "podman rm id1 exited with 125: container is in use" };
    await expect(harness.start("limited")).rejects.toThrow("container is in use");
    expect([harness.phase, fake.log.slice(-2)]).toEqual(["absent", ["stop id1", "remove id1"]]);
});

test("once closed, the lifecycle is terminal: a late exit changes nothing and starts nothing, a start is refused as ending, a stop has nothing to do, a child whose exit was seen is not killed", async () => {
    const fake = fakeEngine();
    const { harness, ends, phases } = harnessWith(fake);
    const record = await up(fake, harness);
    harness.close();
    fake.die(record, 137);
    await flush();
    expect([harness.phase, ends, fake.inflight, fake.log]).toEqual(["running", [], undefined, ["run root", "ready?"]]);
    await expect(harness.start("limited")).rejects.toThrow("the session is ending");
    await harness.stop();
    expect(await harness.end()).toBe(1);
    expect([await harness.abandon(), record.killed, phases]).toEqual([false, false, ["spawning", "starting", "running"]]);
});

test("a run that lands after the close: its child is told to end at the boundary, nothing reaches the reducer, the start had rejected as ending", async () => {
    const fake = fakeEngine();
    const { harness, phases } = harnessWith(fake);
    const started = harness.start("root");
    harness.close();
    await expect(started).rejects.toThrow("the session is ending");
    await flush();
    expect([fake.current().killed, fake.log, phases]).toEqual(["SIGTERM", ["run root"], ["spawning"]]);
});

test.each([
    ["a state check", (_fake: Fake, _record: Record) => undefined],
    ["a reclaim", (fake: Fake, record: Record) => fake.stillRunning(record)],
])("closed with %s out for a client that left before Cockpit answered: the start waiting on it rejects as ending", async (_name, before) => {
    const fake = fakeEngine();
    const { harness } = harnessWith(fake);
    const started = harness.start("root");
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.detach(record);
    await flush();
    before(fake, record);
    await flush();
    expect([fake.inflight, Bun.peek.status(started)]).toEqual([record, "pending"]);
    harness.close();
    await expect(started).rejects.toThrow("the session is ending");
});

test("a stop asked for while the client's exit drains joins the pending stop and settles with the engine's answer", async () => {
    const fake = fakeEngine();
    const { harness } = harnessWith(fake);
    const record = await up(fake, harness);
    const first = harness.stop();
    await flush();
    fake.detach(record);
    await flush();
    const second = harness.stop();
    await flush();
    expect([Bun.peek.status(first), Bun.peek.status(second), harness.phase]).toEqual(["pending", "pending", "draining"]);
    // the driver alone refuses a start while the container drains; the reducer never sees one
    await expect(harness.start("limited")).rejects.toThrow("the container is draining; stop it first");
    fake.stopOk(record);
    await Promise.all([first, second]);
    expect(harness.phase).toBe("absent");
});

test.each([
    ["the client's exit, then the refusal", (fake: Fake, record: Record) => {
        fake.dieKeeping(record, 0);
        fake.stopRefused(record, new Error("podman stop exited with 125"));
    }],
    ["the refusal, then the client's exit", (fake: Fake, record: Record) => {
        fake.stopRefused(record, new Error("podman stop exited with 125"));
        fake.dieKeeping(record, 0);
    }],
])("a stop refused around the client's exit (%s), the container stopped but there: reclaimed by ID, and only then the stop settles", async (_order, answers) => {
    const fake = fakeEngine();
    const { harness, ends } = harnessWith(fake);
    const record = await up(fake, harness);
    const stopped = harness.stop();
    await flush();
    answers(fake, record);
    await flush();
    expect(fake.log.at(-1)).toBe("state? id1");
    fake.stopped(record);
    await flush();
    expect([Bun.peek.status(stopped), harness.phase, fake.log.at(-1), record.exists]).toEqual(["pending", "reclaiming", "reclaim id1", true]);
    fake.reclaimed(record);
    await stopped;

    expect([harness.phase, record.exists, ends]).toEqual(["absent", false, ["stopped"]]);
});

test("a stop before the container was created waits for its ID, then goes out by ID", async () => {
    const fake = fakeEngine();
    const { harness, ends } = harnessWith(fake);
    const started = harness.start("root");
    started.catch(() => undefined);
    await flush();
    const record = fake.current();
    const stopped = harness.stop();
    await flush();
    expect(fake.log).toEqual(["run root", "ready?"]);

    fake.create(record);
    await flush();
    expect(fake.log).toEqual(["run root", "ready?", "stop id1"]);
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);
    await expect(started).rejects.toThrow(STOPPED_BEFORE_READY);
    await stopped;
    expect([harness.phase, ends]).toEqual(["absent", ["stopped"]]);
});

test("a container that dies while running ends with its code, reported once; a later stop has nothing to do", async () => {
    const fake = fakeEngine();
    const { harness, ends } = harnessWith(fake);
    const record = await up(fake, harness);

    fake.die(record, 137);
    await flush();
    fake.gone(record);
    await flush();
    await harness.stop();

    expect(fake.log).toEqual(["run root", "ready?", "state? id1"]);
    expect([harness.phase, ends]).toEqual(["absent", ["exit 137"]]);
});

test("a stop the engine refuses while the container is there rejects and leaves it running for another try", async () => {
    const fake = fakeEngine();
    const { harness, ends } = harnessWith(fake);
    const record = await up(fake, harness);

    const stopping = harness.stop();
    await flush();
    fake.stopRefused(record, new Error("podman stop exited with 125"));
    await flush();
    fake.stillRunning(record);
    await expect(stopping).rejects.toThrow("exited with 125");
    expect([harness.phase, harness.user]).toEqual(["running", "root"]);

    const again = harness.stop();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);
    await again;
    expect(fake.log).toEqual(["run root", "ready?", "stop id1", "state? id1", "stop id1"]);
    expect([harness.phase, ends]).toEqual(["absent", ["stopped"]]);
});

test("Cockpit never answering stops the container as a cleanup and fails the start with the wait's error", async () => {
    const fake = fakeEngine();
    const { harness, ends } = harnessWith(fake);
    const started = harness.start("root");
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.fail(record, new Error("did not answer 200 within 120 s"));

    await expect(started).rejects.toThrow("did not answer 200 within 120 s");
    await flush();
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);
    await flush();
    expect(fake.log).toEqual(["run root", "ready?", "stop id1"]);
    expect([harness.phase, ends]).toEqual(["absent", ["stopped"]]);
});

test("an exit the engine cannot observe is carried by the end: the engine's word on the container ends it, never an exit code, and nothing is noticed", async () => {
    const fake = fakeEngine();
    const { harness, ends, notices } = harnessWith(fake);
    const record = await up(fake, harness);

    fake.loseExit(record, new Error("waitpid failed"));
    await flush();
    fake.stillRunning(record);
    await flush();
    fake.stopOk(record);
    await flush();
    fake.gone(record);
    await flush();

    expect([harness.phase, ends, notices]).toEqual(["absent", [`lost: ${WAIT_ERROR}; ${GONE}`], []]);
    expect(fake.log).toEqual(["run root", "ready?", "state? id1", "stop id1", "state? id1"]);
});

test("a lost exit before the ID exists fails the start, counts the container as lost, and leaves a shutdown nothing to stop", async () => {
    const fake = fakeEngine();
    const { harness, ends, notices } = harnessWith(fake);
    const started = harness.start("root");
    await flush();
    fake.loseExit(fake.current(), new Error("waitpid failed"));

    await expect(started).rejects.toThrow("waitpid failed");
    await flush();
    expect([harness.phase, ends, notices]).toEqual(["absent", [`lost: ${WAIT_ERROR}; ${NO_ID}`], []]);
    expect(await harness.end()).toBe(0);
    expect(fake.log).toEqual(["run root", "ready?"]);
});

test("a lost exit and an engine that cannot tell: stranded with both reasons, retryable; a stop asked for then fails naming the container", async () => {
    const fake = fakeEngine();
    const { harness, notices, stranded } = harnessWith(fake);
    const record = await up(fake, harness);

    fake.loseExit(record, new Error("waitpid failed"));
    await flush();
    fake.stateUnknown(record, new Error("whether cockpit-bluetooth-dev-9690 is still there is unknown"));
    await flush();
    expect([harness.phase, harness.retryable, notices, stranded]).toEqual(["stopping", true, [], [`${WAIT_ERROR}; whether cockpit-bluetooth-dev-9690 is still there is unknown`]]);

    const stopping = harness.stop();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.stateUnknown(record, new Error("whether cockpit-bluetooth-dev-9690 is still there is unknown"));
    await expect(stopping).rejects.toThrow("whether cockpit-bluetooth-dev-9690 is still there is unknown");
    expect([harness.phase, harness.retryable]).toEqual(["stopping", true]);
});

test("an unreadable cidfile with a live child: the start fails with the reason, the child is told to end, and its exit ends the container", async () => {
    const fake = fakeEngine();
    const { harness, ends } = harnessWith(fake);
    const started = harness.start("root");
    await flush();
    const record = fake.current();
    fake.failCreation(record, new Error(UNREADABLE));

    await expect(started).rejects.toThrow("could not be read");
    expect([record.killed, harness.phase, ends]).toEqual(["SIGTERM", "starting", []]);
    fake.die(record, 143);
    await flush();
    expect([harness.phase, ends, fake.log]).toEqual(["absent", ["exit 143"], ["run root", "ready?"]]);
});

test("a shutdown settles only once the stop's answer drained, though the container's exit came first", async () => {
    const fake = fakeEngine();
    const { harness } = harnessWith(fake);
    const record = await up(fake, harness);
    const code = harness.end();
    await flush();

    fake.die(record, 0);
    await flush();
    expect([Bun.peek.status(code), harness.phase]).toEqual(["pending", "draining"]);
    fake.stopOk(record);
    expect([await code, harness.phase]).toEqual([0, "ended"]);
});

test("a client that leaves its container running (a detached run) is caught: the container is reclaimed by ID and the end is abandoned", async () => {
    const fake = fakeEngine();
    const { harness, ends, phases } = harnessWith(fake);
    const record = await up(fake, harness);

    fake.detach(record);
    await flush();
    expect([harness.phase, fake.log.at(-1)]).toEqual(["verifying", "state? id1"]);
    fake.stillRunning(record);
    await flush();
    expect([harness.phase, fake.log.at(-1)]).toEqual(["reclaiming", "reclaim id1"]);
    fake.reclaimed(record);
    await flush();
    expect([harness.phase, ends, record.exists]).toEqual(["absent", ["abandoned: id1"], false]);
    expect(phases).toEqual(["spawning", "starting", "running", "verifying", "reclaiming", "absent"]);
});

test("an unknown answer about a container whose client left keeps the ID owned: stranded, stopping and idle, so a stop tries again and the end removes it by ID", async () => {
    const fake = fakeEngine();
    const { harness, ends, stranded } = harnessWith(fake);
    const record = await up(fake, harness);

    fake.detach(record);
    await flush();
    fake.stateUnknown(record, new Error("inspect failed"));
    await flush();
    expect([harness.phase, harness.retryable, harness.id, record.exists, ends, stranded]).toEqual(["stopping", true, "id1", true, [], ["the container's client exited already; inspect failed"]]);

    const code = harness.end();
    await flush();
    expect(fake.log.at(-1)).toBe("stop id1");
    fake.stopOk(record);
    await flush();
    fake.gone(record);
    expect([await code, harness.phase, ends]).toEqual([0, "ended", [`lost: the container's client exited already; ${GONE}`]]);
});

// The engine's reading of the cidfile, with a child the test ends by hand and a file it writes.
test("the ID is read once the engine wrote the cidfile, once more when the child's end comes first, never from an unreadable file", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-cid-"));
    const polled = join(scratch.path, "a.cid");
    const awaited = awaitCreation(childAt(polled, new Promise(() => undefined)));
    await Bun.sleep(30);
    writeFileSync(polled, "0123abcd\n");
    expect(await awaited).toBe("0123abcd");

    // the exit observation fails in the moment the ID lands: the late read finds it, and the lost-observer path takes it on
    const late = join(scratch.path, "b.cid");
    const failing = Promise.withResolvers<number>();
    failing.promise.catch(() => undefined);
    const found = awaitCreation(childAt(late, failing.promise));
    writeFileSync(late, "feedbeef\n");
    failing.reject(new Error("wait error"));
    expect(await found).toBe("feedbeef");

    // gone with the file still empty: no ID
    const never = join(scratch.path, "c.cid");
    const ended = Promise.withResolvers<number>();
    const none = awaitCreation(childAt(never, ended.promise));
    ended.resolve(1);
    expect(await none).toBeUndefined();

    const directory = join(scratch.path, "d.cid");
    mkdirSync(directory);
    await expect(awaitCreation(childAt(directory, new Promise(() => undefined)))).rejects.toThrow("the cidfile could not be read");
});

// The binding's ownership across spawns, against a stand-in engine that logs its argv and copies a next-id file into
// the cidfile it is given, under the scratch only. Bun resolves an executable with the PATH it started with, so the
// scenario below runs in a child bun (this file, filtered to it) whose PATH leads with the stand-in and whose knobs
// are the test's; the scratch comes in as BINDING_SCRATCH, and the log and the child's exit are read back here.
const BINDING_SCRATCH = process.env.BINDING_SCRATCH;
const SCENARIO = "binding scenario: an observed ID outlives its cidfile and goes first, owed no more once removed; an unreadable unresolved cidfile closes the gate; an aborted end removes nothing still owed";

/** A binding over the stand-in engine with its cidfiles under `scratch`, its commands under `signal`. */
function bindingAt(scratch: string, signal: AbortSignal): ContainerEngine {
    if (BINDING_SCRATCH === undefined) throw new Error("BINDING_SCRATCH names the scratch");
    mkdirSync(scratch, { recursive: true });

    return containerEngine({
        engine: "podman",
        image: { containerfile: "Containerfile", tag: "example-harness" },
        name: "cockpit-bluetooth-dev-9090",
        login: "demo:secret",
        mockLog: join(BINDING_SCRATCH, "mock.log"),
        panelPort: 9091,
        sysfsClass: join(BINDING_SCRATCH, "class"),
        scratch,
        onLine: () => undefined,
        signal,
    });
}

test.if(BINDING_SCRATCH !== undefined)(SCENARIO, async () => {
    if (BINDING_SCRATCH === undefined) throw new Error("BINDING_SCRATCH names the scratch");
    const next = join(BINDING_SCRATCH, "next-id");
    const session = new AbortController();
    const engine = bindingAt(BINDING_SCRATCH, session.signal);

    writeFileSync(next, "id-one\n");
    const first = await engine.run("root");
    expect([await engine.created(first), await first.exited]).toEqual(["id-one", 0]);
    // the cidfile becomes unreadable (a directory in its place): the ID observed stays owed, and goes first; its removal completed, it is owed no more
    rmSync(first.cidfile);
    mkdirSync(first.cidfile);
    rmSync(next);
    const second = await engine.run("root");
    expect(await second.exited).toBe(0);
    // the second never wrote its cidfile; a directory in its place leaves its ID unknowable: nothing spawns over it
    mkdirSync(second.cidfile);
    await expect(engine.run("root")).rejects.toThrow("could not be read");
    // unreadable, the second is owed a removal it cannot be given, and is named by its file; the end's removal then runs no
    // command and yields the outcome named by the file, with the unknown ID as its presence failure
    expect(engine.owned()).toEqual([`${second.cidfile} (ID unreadable)`]);
    expect(await engine.cleanup()).toEqual([{ id: second.cidfile, removal: expect.any(String), presence: { failure: expect.any(String) } }]);
    // the file lands late, with the ID (an ID read is kept): the second is owed a removal by it
    rmSync(second.cidfile, { recursive: true });
    writeFileSync(second.cidfile, "id-two\n");
    // the end-of-session removal runs under the session's signal: once it is aborted nothing runs, and the container still owed a removal is named as left; the first, its removal completed before the second spawned, is no target
    session.abort();
    const outcomes = await engine.cleanup();
    expect(outcomes.map((outcome) => [outcome.id, outcome.removal !== undefined, typeof outcome.presence === "object" && "failure" in outcome.presence])).toEqual([["id-two", true, true]]);
});

test.if(BINDING_SCRATCH !== undefined)("binding scenario: a listing under the session's signal is cut short by its abort, as the engine's failure", async () => {
    const session = new AbortController();
    setTimeout(() => session.abort(), 50);
    const started = Date.now();
    await expect(leftoversOf("podman", 9090, session.signal)).rejects.toThrow("podman ps for the containers of port 9090 exited with");
    expect(Date.now() - started).toBeLessThan(5000);
});

test.if(BINDING_SCRATCH !== undefined)("binding scenario: a removal by ID the engine refuses leaves the container owed, and nothing spawns over it", async () => {
    if (BINDING_SCRATCH === undefined) throw new Error("BINDING_SCRATCH names the scratch");
    const next = join(BINDING_SCRATCH, "next-id");
    const engine = bindingAt(join(BINDING_SCRATCH, "refused"), new AbortController().signal);

    writeFileSync(next, "id-kept\n");
    const first = await engine.run("root");
    expect([await engine.created(first), await first.exited]).toEqual(["id-kept", 0]);
    // the stand-in's rm exits 125 while the marker stands: the removal failed, so the start fails and the container stays owed
    writeFileSync(join(BINDING_SCRATCH, "rm-fails"), "");
    await expect(engine.run("root")).rejects.toThrow("podman rm id-kept exited with 125");
    rmSync(join(BINDING_SCRATCH, "rm-fails"));
    rmSync(next);

    expect(engine.owned()).toEqual(["id-kept"]);
});

// No child without the session's signal. The run child carries it: the abort ends a run still attached. And no child
// after it: the previous container's removal exits 0 while a descendant of the engine's holds its pipes open, the
// abort ends the read with that 0, and the run that would follow is refused by the runtime, so nothing starts after
// the shutdown.
test.if(BINDING_SCRATCH !== undefined)("binding scenario: the run child ends at the session's abort; a removal read to the abort spawns nothing after it", async () => {
    if (BINDING_SCRATCH === undefined) throw new Error("BINDING_SCRATCH names the scratch");
    const next = join(BINDING_SCRATCH, "next-id");
    writeFileSync(next, "id-held\n");

    const attached = new AbortController();
    const a = bindingAt(join(BINDING_SCRATCH, "held", "a"), attached.signal);
    // the stand-in's run stays attached (as podman run does) until the abort ends it
    writeFileSync(join(BINDING_SCRATCH, "hold-run"), "");
    const running = await a.run("root");
    setTimeout(() => attached.abort(), 100);
    const began = performance.now();
    expect([await running.exited, performance.now() - began < 2000]).toEqual([143, true]);
    rmSync(join(BINDING_SCRATCH, "hold-run"));

    const ending = new AbortController();
    const b = bindingAt(join(BINDING_SCRATCH, "held", "b"), ending.signal);
    const first = await b.run("root");
    expect([await b.created(first), await first.exited]).toEqual(["id-held", 0]);
    // from here the stand-in's rm exits 0 with a descendant holding its pipes; the abort comes while they are held
    writeFileSync(join(BINDING_SCRATCH, "hold-pipes"), "");
    setTimeout(() => ending.abort(), 200);
    const since = performance.now();
    // the runtime's own refusal of a spawn under a signal that fired
    await expect(b.run("root")).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - since).toBeLessThan(2000);
});

test.if(BINDING_SCRATCH === undefined)("the binding removes an observed ID before the next run though its cidfile became unreadable, then owes it no more; an unreadable unresolved one spawns nothing; an aborted end removes nothing owed", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-binding-"));
    const log = join(scratch.path, "engine.log");
    const next = join(scratch.path, "next-id");
    const bin = join(scratch.path, "bin");
    mkdirSync(bin);
    const engineScript = [
        "#!/bin/sh",
        "HOLD=",
        `printf '%s\\n' "$*" >> "${log}"`,
        `if [ "$1" = run ]; then [ -f "${scratch.path}/hold-run" ] && HOLD=1; while [ $# -gt 0 ]; do if [ "$1" = --cidfile ]; then case "$2" in`,
        `  "${scratch.path}"/*) [ -f "${next}" ] && cp "${next}" "$2" ;;`,
        `  *) echo "the stand-in writes under its scratch only: $2" >&2; exit 125 ;;`,
        // once asked to, a run stays attached (as podman run does) until a signal ends it
        'esac; fi; shift; done; [ -n "$HOLD" ] && exec sleep 30; fi',
        // a listing that never answers on its own: only the session's signal ends it
        'if [ "$1" = ps ]; then exec sleep 30; fi',
        // once asked to, a removal is refused, as an engine refuses one of a container in use
        `if [ "$1" = rm ] && [ -f "${scratch.path}/rm-fails" ]; then echo "container is in use" >&2; exit 125; fi`,
        // once asked to, a removal exits 0 at once while a descendant keeps its pipes open a while
        `if [ "$1" = rm ] && [ -f "${scratch.path}/hold-pipes" ]; then sleep 3 & exit 0; fi`,
        "exit 0",
    ];
    writeFileSync(join(bin, "podman"), `${engineScript.join("\n")}\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, BINDING_SCRATCH: scratch.path, PODMAN_RUN_ARGS: "", HARNESS_PORT: "9090", PANEL_PORT: "9091" };
    const run = Bun.spawnSync([process.execPath, "test", import.meta.path, "-t", "binding scenario"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    expect({ exit: run.exitCode, output: run.stderr.toString() }).toMatchObject({ exit: 0 });
    const argv = readFileSync(log, "utf8").trim().split("\n");
    // the refused removal asked once, then the last scenario's attached run, its second binding's run, and the held removal end the log: nothing ran after it
    expect(argv.map((line) => line.split(" ")[0])).toEqual(["run", "rm", "run", "ps", "run", "rm", "run", "run", "rm"]);
    // id-one's removal ran before the second spawn; id-two, owed at the aborted end, was never asked of the engine
    expect([argv[1], argv[5], argv.at(-1), argv.filter((line) => line.includes("id-two"))]).toEqual(["rm --force --ignore id-one", "rm --force --ignore id-kept", "rm --force --ignore id-held", []]);
});

// The one reader of the client's exited is test/harness/attached.ts's observer, attached in spawned() through onEnd; every
// later need (the creation wait's endedOf, abandon()'s endOf, the readiness poll) goes to the same observer. A second
// reader in scripts/dev would be the class the observer retired: a lifecycle reads the fake child's exited exactly once.
test("a whole lifecycle reads the client's exited once: the observer's subscription at the spawn, and no other", async () => {
    const fake = fakeEngine();
    const { harness } = harnessWith(fake);
    const record = await up(fake, harness);
    const stopped = harness.stop();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);
    await stopped;

    expect([harness.phase, record.child.exitedReads]).toEqual(["absent", 1]);
});

// bun records a child's exit only once the event loop turns: a synchronous pause that outlives the child leaves it unrecorded,
// and a SIGKILL decided on that stale reading would go to a child already gone. The harness's observer reads after the turn.
test("abandon() reads the end bun records after the loop turn: a real child that exited during a synchronous pause is not SIGKILLed", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-abandon-"));
    const child: Child = Object.assign(startCaptured(["sh", "-c", "exit 7"], join(scratch.path, "run.log")), { cidfile: join(scratch.path, "container.cid") });
    const never = new Promise<never>(() => undefined);
    const engine: ContainerEngine = {
        run: async () => child,
        ready: () => never,
        created: () => never,
        stop: () => never,
        state: () => never,
        reclaim: () => never,
        cleanup: async () => [],
        owned: () => [],
    };
    const quiet: Reports = { ended: () => undefined, notice: () => undefined, stranded: () => undefined, shown: () => undefined };
    const harness = new HarnessContainer(engine, quiet);
    const started = harness.start("root");
    // microtasks alone bring the spawned child to the reducer: no loop turn yet, so the exit during the pause stays unrecorded
    for (let hop = 0; hop < 4; hop += 1) await Promise.resolve();
    expect(harness.phase).toBe("starting");
    Bun.sleepSync(40);

    const killed = await harness.abandon();

    expect([killed, child.signalCode, child.exitCode]).toEqual([false, null, 7]);
    // the stub's creation never answers, so the start waits; the close settles it (or the exit already did)
    harness.close();
    await expect(started).rejects.toThrow(/exit 7|the session is ending/);
});

// The fake engine's ownership follows the real binding's: a container removed by ID before a restart is asked nothing at the
// end, so a test's deadline line and cleanup outcomes mean what the real ones would.
test("the fake engine's cleanup() after a restart asks nothing of the container removed by ID: its outcomes name the second alone", async () => {
    const fake = fakeEngine();
    await fake.engine.run("root");
    fake.create(fake.current());
    await fake.engine.run("root");
    fake.create(fake.current());

    const outcomes = await fake.engine.cleanup();

    expect([outcomes.map((outcome) => outcome.id), fake.log.filter((line) => line.includes("id1"))]).toEqual([["id2"], ["remove id1"]]);
});

// The dev container's run arguments as the engine gets them, under controlled knobs (the port and PODMAN_RUN_ARGS,
// not this process's environment): the run labels a later session lists by and the panel label it probes, the session's sysfs tree over /sys/class, the
// cidfile, login mode, and the harness's own flags after the extras.
test("the dev container runs with its panel label, the session's sysfs tree, its cidfile and login mode, after the extra arguments", () => {
    const binding = {
        engine: "podman" as const,
        image: { containerfile: "/repo/test/harness/container/Containerfile.ubuntu", tag: "localhost/cockpit-bluetooth-harness:ubuntu-0123abcd" },
        name: "cockpit-bluetooth-dev-9690",
        login: "demo:bluetooth-demo",
        mockLog: "/tmp/scratch/dbusmock.log",
        panelPort: 9691,
        sysfsClass: "/tmp/scratch/class",
        scratch: "/tmp/scratch",
        onLine: () => undefined,
        signal: new AbortController().signal,
    };

    const run = { name: "cockpit-bluetooth-dev-9690-0a1b2c3d", cidfile: "/tmp/scratch/container-1.cid" };
    const argv = devRunArguments(binding, "limited", run, { port: 9090, extra: ["-v", "/proc:/proc", "--rm"] });
    const valuesOf = (flag: string): string[] => argv.flatMap((word, at) => (word === flag ? [argv[at + 1] ?? ""] : []));

    expect(argv.slice(0, 4)).toEqual(["-v", "/proc:/proc", "--rm", "--rm"]);
    expect(valuesOf("--publish")).toEqual(["127.0.0.1:9090:9090"]);

    // the run label's port and the published port come from the one knob
    const runLabel = Object.entries(runLabels({ kind: "dev", port: 9090 }).labels).map(([name, value]) => `${name}=${value}`);
    expect(valuesOf("--label").sort()).toEqual([...runLabel, "cockpit-bluetooth-dev-panel=9691"].sort());
    expect(valuesOf("--volume").sort()).toEqual([`${ROOT}:/src/tree:ro,z`, "/tmp/scratch/class:/sys/class:rw,z", "/tmp/scratch/dbusmock.log:/run/dbusmock.log:z"].sort());
    expect(valuesOf("--cidfile")).toEqual(["/tmp/scratch/container-1.cid"]);
    expect(valuesOf("--name")).toEqual(["cockpit-bluetooth-dev-9690-0a1b2c3d"]);
    expect(valuesOf("--env").sort()).toEqual(["HARNESS_LOGIN=demo:bluetooth-demo", "HARNESS_PAGE=/src/tree/dist", "HARNESS_PORT=9090", "HARNESS_SESSION=login", "HARNESS_USER=limited"]);
    expect(argv.at(-1)).toBe("localhost/cockpit-bluetooth-harness:ubuntu-0123abcd");
});

// The ps listing of the dev containers for a harness port, as the engines print it under the format: ID, state and
// the panel label, one line each; none; a failed listing.
test.each([
    ["podman", "0123456789ab running 9691\nfedcba987654 exited \n", [{ id: "0123456789ab", status: "running", panel: 9691 }, { id: "fedcba987654", status: "exited", panel: undefined }]],
    ["docker", "0123456789ab running \n", [{ id: "0123456789ab", status: "running", panel: undefined }]],
    ["podman", "", []],
] as const)("%s's listing %j reads as %j", (engine, stdout, leftovers) => {
    expect(leftoversFrom(engine, 9690, { status: 0, stdout, stderr: "" })).toEqual([...leftovers]);
});

test("a listing that failed is the engine's failure, with its words", () => {
    expect(() => leftoversFrom("podman", 9690, { status: 125, stdout: "", stderr: "Error: unable to connect to Podman socket" })).toThrow("unable to connect");
});

// The end-of-session removal against injected command outcomes: every owned ID is removed and checked, a failure on
// one neither stops the next nor hides behind it, and the presence check's three answers keep their difference.
test("the end-of-session removal removes every owned container by ID, goes on after a failure, and confirms each one's absence", async () => {
    const commands: string[][] = [];
    const answers: { [key: string]: Outcome } = {
        "rm id-a": { status: 0, stdout: "", stderr: "" },
        "exists id-a": { status: 1, stdout: "", stderr: "" },
        "rm id-b": { status: 125, stdout: "", stderr: "Error: cannot remove id-b: container is in use" },
        "exists id-b": { status: 0, stdout: "", stderr: "" },
        "rm id-c": { status: 125, stdout: "", stderr: "Error: no such container id-c" },
        "exists id-c": { status: 125, stdout: "", stderr: "Error: unable to connect to Podman socket" },
    };
    const command = async (argv: string[]): Promise<Outcome> => {
        commands.push(argv);
        const key = `${argv[1] === "container" ? argv[2] : argv[1]} ${argv.at(-1)}`;
        return answers[key] ?? { status: 125, stdout: "", stderr: `unexpected ${key}` };
    };

    const outcomes = await cleanupContainers("podman", ["id-a", "id-b", "id-c"], command);

    // every target at once: the removals go out together, each presence check after its own removal
    expect(commands.map((argv) => argv.join(" ")).sort()).toEqual([
        "podman container exists id-a",
        "podman container exists id-b",
        "podman container exists id-c",
        "podman rm --force --ignore id-a",
        "podman rm --force --ignore id-b",
        "podman rm --force --ignore id-c",
    ]);
    for (const id of ["id-a", "id-b", "id-c"]) {
        const removal = commands.findIndex((argv) => argv[1] === "rm" && argv.at(-1) === id);
        const check = commands.findIndex((argv) => argv[1] === "container" && argv.at(-1) === id);
        expect(removal).toBeLessThan(check);
    }
    expect(outcomes).toEqual([
        { id: "id-a", removal: undefined, presence: "absent" },
        { id: "id-b", removal: "podman rm id-b exited with 125: Error: cannot remove id-b: container is in use", presence: "present" },
        { id: "id-c", removal: undefined, presence: { failure: "podman exited with 125: Error: unable to connect to Podman socket" } },
    ]);
});

test("the end-of-session removal runs the targets at once: with one removal held, the next target's check completes before it releases", async () => {
    const held = Promise.withResolvers<Outcome>();
    const seen: string[] = [];
    const command = (argv: string[]): Promise<Outcome> => {
        const key = `${argv[1] === "container" ? "exists" : argv[1]} ${argv.at(-1)}`;
        seen.push(key);
        if (key === "rm id-a") return held.promise;
        return Promise.resolve(argv[1] === "rm" ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "" });
    };

    const cleanup = cleanupContainers("podman", ["id-a", "id-b"], command);
    await flush();
    expect(seen).toEqual(["rm id-a", "rm id-b", "exists id-b"]);
    held.resolve({ status: 0, stdout: "", stderr: "" });
    const outcomes = await cleanup;
    expect([seen.at(-1), outcomes.map((outcome) => outcome.presence)]).toEqual(["exists id-a", ["absent", "absent"]]);
});

test("a command that rejects during the end-of-session removal is that container's failure, and the next is still removed", async () => {
    const command = async (argv: string[]): Promise<Outcome> => {
        if (argv.at(-1) === "id-a" && argv[1] === "rm") throw new Error("the engine went away");
        return argv[1] === "rm" ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "" };
    };

    const outcomes = await cleanupContainers("podman", ["id-a", "id-b"], command);

    expect(outcomes.map((outcome) => [outcome.id, outcome.removal?.includes("went away") ?? false, outcome.presence])).toEqual([
        ["id-a", true, "absent"],
        ["id-b", false, "absent"],
    ]);
});

// The engines' answers as their man pages and docker's cli spell them; exists() trusts this reading.
test.each([
    ["podman", 0, "", "present"],
    ["podman", 1, "", "absent"],
    ["podman", 125, "Error: unable to connect to Podman socket", { failure: "podman exited with 125: Error: unable to connect to Podman socket" }],
    ["docker", 0, "", "present"],
    ["docker", 1, "Error response from daemon: No such container: cockpit-bluetooth-dev-9090", "absent"],
    ["docker", 1, "Cannot connect to the Docker daemon", { failure: "docker exited with 1: Cannot connect to the Docker daemon" }],
] as const)("%s's presence check exiting %d with %j reads as %j", (engine, status, stderr, presence) => {
    expect(presenceOf(engine, status, stderr)).toEqual(presence);
});

/** A promise the model holds: whether it settled, how, and the rule its value broke, if any. */
interface Tracked {
    readonly name: string;
    settled: boolean;
    rejected: boolean;
    problem: string | undefined;
}

/**
 * What the model run keeps beside the fake engine: the promises it holds, whether each settled and the rule its value
 * broke; the start that spawned the current container; the ends reported as "stopped" with nobody to tell.
 */
interface Model {
    shutdown: boolean;
    startPending: boolean;
    settlements: Tracked[];
    openStop: { record: Record | undefined; settled: boolean } | undefined;
    currentStart: Tracked | undefined;
    unowned: string[];
    /** every report the driver made, in order: what the panel is shown, the notices, the strandings */
    shown: Shown[];
    notices: string[];
    strandings: Stranding[];
}

/** What the driver shows before anything happened. */
const SHOWN_AT_FIRST: Shown = { phase: "absent", retryable: false, reason: undefined };

interface Real {
    readonly fake: Fake;
    readonly harness: HarnessContainer;
}

/** Tracks a promise: whether it settled, and what rule its value broke; the callbacks only record, `invariants` asserts. */
function track<T>(model: Model, name: string, promise: Promise<T>, rule: (value: T) => string | undefined = () => undefined): Tracked {
    const entry: Tracked = { name, settled: false, rejected: false, problem: undefined };
    model.settlements.push(entry);
    promise.then(
        (value) => {
            entry.settled = true;
            entry.problem = rule(value);
        },
        () => {
            entry.settled = true;
            entry.rejected = true;
        },
    );

    return entry;
}

/**
 * A stop, or a shutdown's 0, settles once the container stopped running; one the engine said is there, stopped, is
 * removed by ID first (removal otherwise waits for the next run or the end, which take every owned ID).
 */
function settledEarly(record: Record | undefined, what: string): string | undefined {
    if (record?.created !== true || !record.exists) {
        return undefined;
    }

    if (record.running) {
        return `${what} while the container runs`;
    }

    return record.saidStopped ? `${what} while the container the engine called stopped is still there` : undefined;
}

/**
 * Whether an end reported as "stopped" has someone to tell: a stop still open, a shutdown asked (its code is the
 * session's, whatever ends after it), or the current container's start rejected (a cleanup's stop, its reason the
 * start's); otherwise the session hears nothing and waits for good.
 */
function ownedEnd(model: Model): boolean {
    return model.shutdown || model.settlements.some((entry) => !entry.settled && entry.name === "stop") || model.currentStart?.rejected === true;
}

/**
 * After every command: no promise broke its rule; every end has someone to tell; once nothing can answer any more
 * (no command out, the child ended) every promise has settled; a stop of a container that runs keeps its own command out.
 */
function invariants(model: Model, real: Real): void {
    const { fake, harness } = real;
    const current = fake.records.at(-1);
    const quiet = fake.inflight === undefined && (current === undefined || !current.alive);
    expect(model.unowned).toEqual([]);
    // the panel's last word is the driver's state now, and no word was repeated; each child's readiness has one observer
    expect(model.shown.at(-1) ?? SHOWN_AT_FIRST).toEqual(harness.shown);
    expect(model.shown.filter((value, index) => index > 0 && dequal(value, model.shown[index - 1]))).toEqual([]);
    expect(fake.records.map((record) => record.readyCalls).filter((calls) => calls > 1)).toEqual([]);
    // a notice or a stranding reports one engine failure nobody awaited, never a failure twice
    expect(model.notices.length + model.strandings.length).toBeLessThanOrEqual(fake.failures);
    // running means the current child passed readiness, whatever the engine refused or could not tell meanwhile
    if (harness.phase === "running") {
        expect(current?.ready).toBe(true);
    }
    for (const entry of model.settlements) {
        expect(entry.problem).toBeUndefined();
        if (quiet) {
            expect([entry.name, entry.settled]).toEqual([entry.name, true]);
        }
    }

    const stop = model.openStop;
    const record = stop?.record;
    if (stop?.settled === false && record?.created && record.running && record.alive && harness.phase === "stopping" && !harness.retryable) {
        expect(fake.inflight).toBe(record);
    }

    // never absent with a live child, nor without a container that may still run: an unresolved ID stays owned
    if (harness.phase === "absent" || harness.phase === "ended") {
        expect(current === undefined || !current.alive).toBe(true);
        expect(fake.records.some((record) => record.running && !record.exists)).toBe(false);
        expect(current === undefined || !current.running || !current.exists).toBe(true);
    }
}

/** A step the model run can take: whether the engine's state admits it, and what it does; each run ends with the invariants. */
interface Step {
    readonly name: string;
    readonly admits: (model: Model, real: Real) => boolean;
    readonly run: (model: Model, real: Real) => Promise<void>;
}

const startStep = (user: "root" | "limited"): Step => ({
    name: `start(${user})`,
    admits: (model) => !model.startPending,
    async run(model, real) {
        const before = real.fake.records.length;
        const promise = real.harness.start(user);
        model.startPending = true;
        const entry = track(model, `start ${user}`, promise);
        promise.then(
            () => {
                model.startPending = false;
            },
            () => {
                model.startPending = false;
            },
        );
        if (model.shutdown) {
            await expect(promise).rejects.toThrow();
        }
        await flush();
        if (real.fake.records.length > before) {
            model.currentStart = entry;
        }
        invariants(model, real);
    },
});

/** A start brought up in one step (created, Cockpit answered), the way the session's own start goes, so the runs that matter begin from a running container more often than not. */
const upStep = (user: "root" | "limited"): Step => ({
    name: `up(${user})`,
    admits: (model, real) => !model.startPending && !model.shutdown && real.harness.phase === "absent",
    async run(model, real) {
        const promise = real.harness.start(user);
        model.startPending = true;
        const entry = track(model, `start ${user}`, promise);
        await flush();
        const record = real.fake.current();
        real.fake.create(record);
        real.fake.answer(record);
        await expect(promise).resolves.toBeUndefined();
        model.startPending = false;
        model.currentStart = entry;
        await flush();
        invariants(model, real);
    },
});

/**
 * The container a stop or shutdown asked for now is about: the current one while the harness has one; none when it
 * is absent or ended (nothing to stop, the owned IDs wait for the next run or the end), or once a shutdown settled
 * (the lifecycle closed itself in that tick: the session's removal by ID owns what is left).
 */
function stopping(model: Model, real: Real): Record | undefined {
    const closed = model.settlements.some((entry) => entry.name === "end" && entry.settled);
    return closed || real.harness.phase === "absent" || real.harness.phase === "ended" ? undefined : real.fake.records.at(-1);
}

const stopStep: Step = {
    name: "stop()",
    admits: () => true,
    async run(model, real) {
        const record = stopping(model, real);
        const promise = real.harness.stop();
        const open = { record, settled: false };
        model.openStop = open;
        track(model, "stop", promise, () => settledEarly(record, "the stop resolved"));
        promise.then(
            () => {
                open.settled = true;
            },
            () => {
                open.settled = true;
            },
        );
        await flush();
        invariants(model, real);
    },
};

const shutdownStep: Step = {
    name: "end()",
    admits: (model) => !model.shutdown,
    async run(model, real) {
        const record = stopping(model, real);
        const promise = real.harness.end();
        model.shutdown = true;
        track(model, "end", promise, (code) => (code === 0 ? settledEarly(record, "the shutdown resolved 0") : undefined));
        await flush();
        invariants(model, real);
    },
};

/** A step that answers the current container's pending question one way; `able` says when the engine could give that answer. */
function answerStep(name: string, able: (record: Record, fake: Fake) => boolean, answer: (record: Record, fake: Fake) => void): Step {
    return {
        name,
        admits: (_model, real) => {
            const record = real.fake.records.at(-1);
            return record !== undefined && able(record, real.fake);
        },
        async run(model, real) {
            const record = real.fake.records.at(-1);
            if (record === undefined) throw new Error(`${name} with no container`);
            answer(record, real.fake);
            await flush();
            invariants(model, real);
        },
    };
}

const unreadableCidfile: Step = {
    // the cidfile unreadable: the driver tells the live child to end, and only its exit ends the container
    name: "cidfile unreadable",
    admits: (_model, real) => {
        const record = real.fake.records.at(-1);
        return record !== undefined && !record.created && !record.creationFailed && record.alive;
    },
    async run(model, real) {
        const record = real.fake.records.at(-1);
        if (record === undefined) throw new Error("cidfile unreadable with no container");
        real.fake.failCreation(record, new Error("the cidfile could not be read: EACCES"));
        await flush();
        expect(record.killed).toBe("SIGTERM");
        invariants(model, real);
    },
};

const steps: Step[] = [
    startStep("root"),
    startStep("limited"),
    upStep("root"),
    upStep("limited"),
    stopStep,
    shutdownStep,
    answerStep("created", (record) => !record.created && !record.creationFailed && record.alive, (record, fake) => fake.create(record)),
    unreadableCidfile,
    answerStep("ready", (record) => !record.readyAnswered, (record, fake) => fake.answer(record)),
    answerStep("readiness fails", (record) => !record.readyAnswered, (record, fake) => fake.fail(record, new Error("no answer"))),
    answerStep("stop ok", (record, fake) => fake.inflight === record && record.stop !== undefined, (record, fake) => fake.stopOk(record)),
    answerStep("stop ok, kept", (record, fake) => fake.inflight === record && record.stop !== undefined, (record, fake) => fake.stopOkKeeping(record)),
    answerStep("stop refused", (record, fake) => fake.inflight === record && record.stop !== undefined, (record, fake) => fake.stopRefused(record, new Error("refused"))),
    answerStep("gone", (record, fake) => fake.inflight === record && record.state !== undefined && !record.exists, (record, fake) => fake.gone(record)),
    answerStep("exit 0", (record) => record.alive, (record, fake) => fake.die(record, 0)),
    answerStep("exit 1", (record) => record.alive, (record, fake) => fake.die(record, 1)),
    answerStep("exit 0, kept", (record) => record.alive && record.exists, (record, fake) => fake.dieKeeping(record, 0)),
    answerStep("exit 1, kept", (record) => record.alive && record.exists, (record, fake) => fake.dieKeeping(record, 1)),
    answerStep("exit lost", (record) => record.alive, (record, fake) => fake.loseExit(record, new Error("wait error"))),
    answerStep("client leaves", (record) => record.alive && record.created, (record, fake) => fake.detach(record)),
    answerStep("ends unseen", (record) => !record.alive && record.running, (record, fake) => fake.endsUnseen(record, false)),
    answerStep("ends unseen, kept", (record) => !record.alive && record.running, (record, fake) => fake.endsUnseen(record, true)),
    answerStep("still running", (record, fake) => fake.inflight === record && record.state !== undefined && record.running && record.exists, (record, fake) => fake.stillRunning(record)),
    answerStep("stopped, there", (record, fake) => fake.inflight === record && record.state !== undefined && !record.running && record.exists, (record, fake) => fake.stopped(record)),
    answerStep("state unknown", (record, fake) => fake.inflight === record && record.state !== undefined, (record, fake) => fake.stateUnknown(record, new Error("unknown"))),
    answerStep("reclaimed", (record, fake) => fake.inflight === record && record.reclaim !== undefined, (record, fake) => fake.reclaimed(record)),
    answerStep("reclaim failed", (record, fake) => fake.inflight === record && record.reclaim !== undefined, (record, fake) => fake.reclaimFailed(record, new Error("refused"))),
];

/**
 * The model run's one command: of the steps the engine's state admits, the n-th. No generated step is spent on an
 * answer nobody asked for, so a trace eight answers deep is within a run's reach; the counterexample names what ran
 * (each candidate sequence gets its own copies, so a later candidate's run does not rename an earlier one's).
 */
function stepCommand(n: number): fc.AsyncCommand<Model, Real> & { [fc.cloneMethod]: () => fc.AsyncCommand<Model, Real> } {
    let ran = `step ${n}`;
    return {
        [fc.cloneMethod]: () => stepCommand(n),
        check: () => true,
        async run(model, real) {
            const admitted = steps.filter((step) => step.admits(model, real));
            const step = admitted[n % admitted.length];
            if (step === undefined) throw new Error("no step admitted");
            ran = step.name;
            await step.run(model, real);
        },
        toString: () => ran,
    };
}

// The model run: the driver against an engine that answers only what was asked of the container it was asked
// about, one command at a time, under generated command sequences; the engine's retained-container outcomes (a stop
// agreed to or an exit that leaves the container there, a run without --rm) among them.
property.asyncProperty(
    "over any command sequence: one command out at a time, every promise settled once nothing can answer, a stop settled once the container stopped and, if the engine called it stopped, removed, every end told to someone, no start after a shutdown",
    fc.commands([fc.nat({ max: 1023 }).map(stepCommand)], { maxCommands: 25, ...commandsKnobs() }),
    async (sequence) => {
        const fake = fakeEngine();
        const model: Model = { shutdown: false, startPending: false, settlements: [], openStop: undefined, currentStart: undefined, unowned: [], shown: [], notices: [], strandings: [] };
        const reports = {
            ended: (cause: Cause) => {
                if (cause === "stopped" && !ownedEnd(model)) {
                    model.unowned.push(`an end reported as stopped with no stop, shutdown or failed start to tell (${fake.log.join(", ")})`);
                }
            },
            notice: (text: string) => void model.notices.push(text),
            stranded: (stranding: Stranding) => void model.strandings.push(stranding),
            shown: (shown: Shown) => void model.shown.push(shown),
        };
        const harness = new HarnessContainer(fake.engine, reports);
        await fc.asyncModelRun(() => ({ model, real: { fake, harness } }), sequence);
    },
);

// The runner's async registrar: the control runs a failing model run in a child bun and reads the report it must
// leave, the same file the nightly's issue action reads for the sync ones; the report's own recipe then replays it.
test("a failing model run fails its test and writes the runner's report, whose recipe reproduces the counterexample", () => {
    const root = join(import.meta.dir, "..", "..", "..", "..");
    using scratch = mkdtempDisposableSync(join(tmpdir(), "fuzz-control-"));
    // the scratch spec resolves fast-check through the checkout's node_modules
    symlinkSync(join(root, "node_modules"), join(scratch.path, "node_modules"));
    const spec = join(scratch.path, "control.test.ts");
    const report = join(scratch.path, reportDirectory("scripts-dev-control-probe", "always fails"), "report.md");
    const probe = join(root, "test", "unit", "scripts", "dev", "control-probe.test.ts");
    writeFileSync(
        spec,
        [
            `import fc from "fast-check";`,
            `import { commandsKnobs, fuzz } from ${JSON.stringify(join(root, "test", "unit", "fuzz.ts"))};`,
            // the third step fails and an idle command dilutes the sequences, so the counterexample is shrunk to three
            // steps through a path with steps of its own, which only the replay path reproduces
            `const step = { check: () => true, run: async (model) => { model.n += 1; if (model.n > 2) throw new Error("no"); }, toString: () => "step" };`,
            `const idle = { check: () => true, run: async () => undefined, toString: () => "idle" };`,
            `const sequences = fc.commands([fc.constant(step), fc.constant(idle)], { maxCommands: 8, ...commandsKnobs() });`,
            `fuzz(${JSON.stringify(probe)}).asyncProperty("always fails", sequences, async (sequence) => { await fc.asyncModelRun(() => ({ model: { n: 0 }, real: {} }), sequence); });`,
        ].join("\n"),
    );
    // a run of the control under its own knobs alone (a nightly's SEED or a replay's paths in this process's environment
    // stay out): the exit code, the report's recipe line and its counterexample without the replay path comment,
    // which a replay renders relative to itself
    const control = (env: { readonly [name: string]: string }): { exitCode: number | null; recipe: string; counterexample: string | undefined } => {
        rmSync(report, { force: true });
        const knobs = { ...process.env, SEED: "", ITERATIONS: "", FUZZ_PATH: "", FUZZ_REPLAY_PATH: "", FUZZ_SHARD: "", FUZZ_REPORT_DIR: scratch.path, ...env };
        const run = Bun.spawnSync([process.execPath, "test", spec], { cwd: root, env: knobs, stdout: "pipe", stderr: "pipe" });
        const lines = existsSync(report) ? readFileSync(report, "utf8").split("\n") : [];
        const counterexample = lines.find((line) => line.startsWith("- counterexample: "))?.replace(/ \/\*replayPath="[^"]*"\*\//, "");
        return { exitCode: run.exitCode, recipe: lines[3] ?? "", counterexample };
    };

    const first = control({ SEED: "7", ITERATIONS: "10" });
    expect(first.exitCode).not.toBe(0);
    expect(first.recipe).toMatch(/^SEED=7 ITERATIONS=10 FUZZ_PATH=\S+ FUZZ_REPLAY_PATH=\S+ bun test test\/unit\/scripts\/dev\/control-probe\.test\.ts -t '\^always fails\$'$/);
    expect(first.counterexample).toBe("- counterexample: [step,step,step]");

    // the recipe's knobs reproduce the shrunk counterexample; without the replay path the same seed and path pass (control)
    const knobs = Object.fromEntries(first.recipe.split(" ").filter((word) => /^[A-Z_]+=/.test(word)).map((word) => word.split("=") as [string, string]));
    const replayed = control(knobs);
    expect([replayed.exitCode === 0, replayed.counterexample]).toEqual([false, first.counterexample]);
    const { FUZZ_REPLAY_PATH: _dropped, ...blind } = knobs;
    const unguided = control(blind);
    expect([unguided.exitCode, unguided.counterexample]).toEqual([0, undefined]);
});

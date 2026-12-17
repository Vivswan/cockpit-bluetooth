// The session's end, decided once, at the session boundary: the driver's own tests cannot see that a container which
// left running without an observed end would otherwise leave `done` pending for good.
import { expect, test } from "bun:test";
import { ROOT } from "../../../harness/container/engine";
import { failed, ok, type Reading } from "../../../harness/reading";

import type { CleanupOutcome, Leftover } from "../../../../scripts/dev/container";
import { type Preflight, type Probe, STOPPING_EARLY, Session, type ValidPreflight, clearance, panelAnswers, preflight, validKnobs, validPort } from "../../../../scripts/dev/session";
import { type Fake, type Record as Container, fakeEngine, flush, up } from "./fake-engine";


function sessionOver(fake: Fake, deadlineMs = 30_000): { session: Session; reports: string[]; phases: string[]; abort: AbortController } {
    const reports: string[] = [];
    const phases: string[] = [];
    const abort = new AbortController();
    const session = new Session(fake.engine, (text) => void reports.push(text), (shown) => void phases.push(shown.phase), { ms: deadlineMs, abort });

    return { session, reports, phases, abort };
}

/**
 * Resolves once the shutdown entered the real abandon(), whose endOf() wait is then pending: the window a late answer
 * lands in. Installed before the shutdown begins.
 */
function abandonEntered(session: Session): Promise<void> {
    const entered = Promise.withResolvers<void>();
    const original = session.harness.abandon.bind(session.harness);
    session.harness.abandon = () => {
        entered.resolve();
        return original();
    };

    return entered.promise;
}

/** The deadline's line when the graceful phase passed it: the client's fate, the panel commands aborted, and the removal by ID of `ids` left unrun. */
function passedBefore(client: string, ids: string): string {
    return `the shutdown passed 0.05 s: ${client}; 0 panel command(s) aborted (); the removal by ID of ${ids} did not run`;
}

/** A tracked command that never settles, as a stalled exec under the deadline; resolves true once its signal is aborted. */
function stalledCommand(session: Session, name: string): Promise<boolean> {
    const aborted = Promise.withResolvers<boolean>();
    session
        .command(name, (signal) => {
            signal.addEventListener("abort", () => aborted.resolve(true), { once: true });
            return new Promise<void>(() => undefined);
        })
        .catch(() => undefined);

    return aborted.promise;
}

test("a container whose exit cannot be observed and whose state the engine cannot tell ends the session: 1, one line with both reasons", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);

    fake.loseExit(record, new Error("waitpid failed"));
    await flush();
    expect(Bun.peek.status(session.done)).toBe("pending");
    fake.stateUnknown(record, new Error("whether the container is still there is unknown: podman exited with 125"));

    expect(await session.done).toBe(1);
    expect(reports).toEqual(["the container's exit could not be observed: Error: waitpid failed; whether the container is still there is unknown: podman exited with 125"]);
    // the scope's end still stops the container: the engine is asked once more, and its answer is the code
    const ending = session[Symbol.asyncDispose]();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.gone(record);
    await ending;
    expect([session.harness.phase, fake.log]).toEqual(["ended", ["run root", "ready?", "state? id1", "stop id1", "state? id1", "cleanup"]]);
    // the end names the loss no second time: its outcome alone
    expect(reports).toEqual(["the container's exit could not be observed: Error: waitpid failed; whether the container is still there is unknown: podman exited with 125", "the container is gone"]);
});

test("a start-up failure from a lost exit observation, then an engine that cannot tell: the loss once, each disposition alone", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const started = session.harness.start("root");
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.loseExit(record, new Error("waitpid failed"));
    const failure = await started.then(() => undefined, (error: unknown) => error);
    expect(await session.failed(failure)).toBe(1);
    fake.stateUnknown(record, new Error("inspect failed"));
    await flush();

    const ending = session[Symbol.asyncDispose]();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.gone(record);
    await ending;
    expect([await session.done, reports]).toEqual([1, ["Error: the container's exit could not be observed: Error: waitpid failed", "inspect failed", "the container is gone"]]);
});

test("the container's own end before the announcement is reported once; the start-up rejection it caused adds no line and means the same 1", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const started = session.harness.start("root");
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.dieKeeping(record, 137);
    await flush();
    fake.stopped(record);

    const failure = await started.then(() => undefined, (error: unknown) => error);
    expect([await session.failed(failure), await session.done, reports]).toEqual([1, 1, ["the container's client ended: exit 137"]]);
    expect(await session[Symbol.asyncDispose]().then(() => session.harness.phase)).toBe("ended");
});

test("a shutdown owns the exit code at either timing, is terminal, and the scope's end never stops twice", async () => {
    // a shutdown while the start still waits for Cockpit: the start's failure is its consequence, the code is the stop's
    const early = fakeEngine();
    const { session: interrupted, reports } = sessionOver(early);
    const started = interrupted.harness.start("root");
    started.catch(() => undefined);
    await flush();
    const record = early.current();
    early.create(record);
    const earlyCode = interrupted.begin();
    await flush();
    early.stopOk(record);
    await flush();
    early.die(record, 0);
    const startFailure = await started.then(() => undefined, (error: unknown) => error);
    expect(startFailure).toBeInstanceOf(Error);
    expect([await interrupted.failed(startFailure), await earlyCode, await interrupted.done, interrupted.harness.phase]).toEqual([0, 0, 0, "ended"]);
    await expect(interrupted.harness.start("root")).rejects.toThrow("the session is ending");

    // a shutdown of a running container, a second signal joining it, and the scope's end stopping nothing twice
    const late = fakeEngine();
    const { session: clean } = sessionOver(late);
    const live = await up(late, clean.harness);
    const code = clean.begin();
    expect(clean.begin()).toBe(code);
    await flush();
    late.stopOk(live);
    await flush();
    late.die(live, 0);
    expect([await code, clean.harness.phase]).toEqual([0, "ended"]);
    await clean[Symbol.asyncDispose]();
    expect(late.log).toEqual(["run root", "ready?", "stop id1", "cleanup"]);

    // a refused shutdown: 1 once, the refusal reported, the container left where it is, terminal
    const stuck = fakeEngine();
    const { session: refused, reports: refusedReports } = sessionOver(stuck);
    const stays = await up(stuck, refused.harness);
    const refusedCode = refused.begin();
    await flush();
    stuck.stopRefused(stays, new Error("podman stop exited with 125"));
    await flush();
    stuck.stillRunning(stays);
    expect([await refusedCode, await refused.failed(new Error("later")), refused.harness.phase]).toEqual([1, 1, "stopping"]);
    expect(refusedReports).toEqual(["podman stop exited with 125"]);
    await expect(refused.harness.start("root")).rejects.toThrow("the session is ending");
    await refused[Symbol.asyncDispose]();
    expect(stuck.log).toEqual(["run root", "ready?", "stop id1", "state? id1", "cleanup"]);
    expect(reports).toEqual([]);
});

test("a start-up failure of the session's own is reported here and means 1", async () => {
    const { session, reports } = sessionOver(fakeEngine());
    expect(await session.failed(new Error("the build failed"))).toBe(1);
    expect(reports).toEqual(["Error: the build failed"]);
});

const PREFLIGHT: Preflight = { runArgs: [], harnessPort: 9690, panelPort: 9691, panelPortText: "9691" };

/** `input` as the one owner validates it; a refusal is the test's own failure. */
function valid(input: Preflight): ValidPreflight {
    const checked = validKnobs(input);
    if ("refused" in checked) throw new Error(checked.refused);
    return checked.knobs;
}
const A: Leftover = { id: "aaaa", status: "running", panel: 9692 };
const B: Leftover = { id: "bbbb", status: "exited", panel: 9693 };

/** The world the preflight asks: a probe answering per port, and the dev containers of the harness port. */
function probesWith(ports: Record<number, Probe>, leftovers: readonly Leftover[]) {
    const asked: number[] = [];
    return {
        asked,
        probes: {
            probe: async (port: number) => {
                asked.push(port);
                return ports[port] ?? "free";
            },
            leftovers: async () => [...leftovers],
            free: async () => ok("free"),
        },
    };
}

// The knobs' one owner, then the production preflight against injected probes: every refusal with its line, and
// what each way through removes. A grouped shorthand such as -itd is podman's to parse: it passes here and is caught
// by observation.
test.each([
    ["a detach asked for in so many words", { ...PREFLIGHT, runArgs: ["--detach"] }, {}, [], { refused: /asks for --detach/ }, []],
    ["a grouped shorthand", { ...PREFLIGHT, runArgs: ["-itd"] }, {}, [], { remove: [] }, [9691]],
    ["the panel port 0", { ...PREFLIGHT, panelPort: 0, panelPortText: "0" }, {}, [], { refused: /the panel port is 0;/ }, []],
    ["the panel port equal to the harness port", { ...PREFLIGHT, panelPort: 9690, panelPortText: "9690" }, {}, [], { refused: /equals the harness port \(9690\): the panel would answer Cockpit's readiness probe/ }, []],
    ["the harness port 0, before any probe", { ...PREFLIGHT, harnessPort: 0 }, {}, [], { refused: /the harness port is 0; HARNESS_PORT is a number from 1 to 65535/ }, []],
    ["a computed default out of range", { ...PREFLIGHT, panelPort: 65_536, panelPortText: undefined }, {}, [], { refused: /65536 \(HARNESS_PORT \+ 1\)/ }, []],
    ["this session's panel port answering", PREFLIGHT, { 9691: "answers" }, [], { refused: /answers on port 9691 already; pick another PANEL_PORT/ }, [9691]],
    ["this session's panel port not answering in time", PREFLIGHT, { 9691: "unknown" }, [], { refused: /port 9691 did not answer within a second; pick another/ }, [9691]],
    ["a running container whose session answers", PREFLIGHT, { 9692: "answers" }, [A, B], { refused: /container aaaa is running for another session on port 9690: a panel answers on port 9692 already; stop that session first/ }, [9691, 9692]],
    ["a running container whose session does not answer in time", PREFLIGHT, { 9692: "unknown" }, [A], { refused: /port 9692 did not answer within a second; stop that session/ }, [9691, 9692]],
    ["a running container whose session is gone, and an exited one: both removed", PREFLIGHT, {}, [A, B], { remove: ["aaaa", "bbbb"] }, [9691, 9692]],
    ["an exited container of a session that still answers: removed, its panel not asked", PREFLIGHT, { 9693: "answers" }, [B], { remove: ["bbbb"] }, [9691]],
    ["a running container without a label: removed", PREFLIGHT, {}, [{ id: "cccc", status: "running", panel: undefined }], { remove: ["cccc"] }, [9691]],
    ["nothing in the way", PREFLIGHT, {}, [], { remove: [] }, [9691]],
] as const)("preflight: %s", async (_name, input, ports, leftovers, verdict, probed) => {
    const { probes, asked } = probesWith(ports, leftovers);
    const checked = validKnobs(input);
    const decided = "refused" in checked ? checked : await preflight(checked.knobs, probes);
    if ("refused" in verdict) {
        expect("refused" in decided ? decided.refused : decided).toMatch(verdict.refused);
    } else {
        expect(decided).toEqual({ remove: [...verdict.remove] });
    }
    expect(asked).toEqual([...probed]);
});

test("a shutdown waits for the panel's outstanding command and refuses a new one; a clean end removes every container by ID and is 0", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);
    const pending = Promise.withResolvers<string>();
    const running = session.command("list --acquired", () => pending.promise);

    const code = session.begin();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);
    await flush();
    expect([Bun.peek.status(code), session.harness.phase]).toEqual(["pending", "ended"]);
    await expect(session.command("call org.bluez.Mock.AddDevice", () => Promise.resolve("no"))).rejects.toThrow("the session is ending");

    pending.resolve("owners");
    expect([await running, await code, reports, fake.cleanup.calls]).toEqual(["owners", 0, [], 1]);
});

test("a container a run without --rm left behind is removed by ID at the end of the session; one still there after that makes the code 1", async () => {
    const kept = fakeEngine();
    const { session, reports } = sessionOver(kept);
    const record = await up(kept, session.harness);
    const code = session.begin();
    await flush();
    kept.stopOkKeeping(record);
    await flush();
    kept.dieKeeping(record, 0);
    expect([await code, kept.cleanup.removed, record.exists, reports]).toEqual([0, ["id1"], false, []]);

    const stuck = fakeEngine();
    stuck.cleanup.leaves = ["id1"];
    const { session: dirty, reports: dirtyReports } = sessionOver(stuck);
    const live = await up(stuck, dirty.harness);
    const dirtyCode = dirty.begin();
    await flush();
    stuck.stopOk(live);
    await flush();
    stuck.die(live, 0);
    expect([await dirtyCode, dirtyReports]).toEqual([1, ["container id1 after the end: still there"]]);

    // a removal the engine refuses is that container's failure; the session still settles, with 1
    const refusing = fakeEngine();
    refusing.cleanup.failures = { id1: "podman rm exited with 125: in use" };
    const { session: failing, reports: failingReports } = sessionOver(refusing);
    const held = await up(refusing, failing.harness);
    const failingCode = failing.begin();
    await flush();
    refusing.stopOk(held);
    await flush();
    refusing.die(held, 0);
    expect([await failingCode, failingReports]).toEqual([1, ["container id1 after the end: the removal failed (podman rm exited with 125: in use); still there"]]);
});

test.each<[string, { [id: string]: string }, string | false, string[]]>([
    ["the removal fails: the attached client is killed", { id1: "podman rm exited with 125: in use" }, "SIGKILL", ["container id1 after the end: the removal failed (podman rm exited with 125: in use); still there"]],
    ["the removal succeeds: the client exits on its own", {}, false, []],
])("a shutdown whose stop and state check the engine refuses, then %s; the code 1, and the exit that follows starts nothing", async (_name, failures, killed, afterTheEnd) => {
    const fake = fakeEngine();
    fake.cleanup.failures = failures;
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);
    const code = session.begin();
    await flush();
    fake.stopRefused(record, new Error("podman stop exited with 125"));
    await flush();
    fake.stateUnknown(record, new Error("inspect failed"));

    expect([await code, record.killed, session.harness.phase]).toEqual([1, killed, "stopping"]);
    expect(reports).toEqual(["podman stop exited with 125; inspect failed", ...afterTheEnd]);
    // the session's end settled: the client's exit, caused by the kill or by the removal, is stale and starts no command
    fake.die(record, 137);
    await flush();
    expect([fake.inflight, fake.log]).toEqual([undefined, ["run root", "ready?", "stop id1", "state? id1", "cleanup"]]);
});

test("a cleanup that throws settles the session with 1 and the reason, instead of leaving it pending", async () => {
    const fake = fakeEngine();
    fake.engine.cleanup = () => Promise.reject(new Error("the cidfile could not be read: EACCES"));
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);
    const code = session.begin();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);

    expect([await code, reports]).toEqual([1, ["the end-of-session removal failed: Error: the cidfile could not be read: EACCES"]]);
});

test("a client that leaves during a stop does not fulfil the stop: the container is verified by ID, reclaimed, and that is the stop", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);
    const stopped = session.harness.stop();
    await flush();
    fake.detach(record);
    await flush();
    expect([Bun.peek.status(stopped), session.harness.phase]).toEqual(["pending", "draining"]);
    fake.stopRefused(record, new Error("podman stop exited with 125"));
    await flush();
    expect([Bun.peek.status(stopped), session.harness.phase, fake.log.at(-1)]).toEqual(["pending", "verifying", "state? id1"]);
    fake.stillRunning(record);
    await flush();
    fake.reclaimed(record);
    await stopped;

    expect([session.harness.phase, record.exists, reports, Bun.peek.status(session.done)]).toEqual(["absent", false, [], "pending"]);
});

// The preflight as one cancellable unit: a signal anywhere in it (the listing, a removal, right after the last one)
// is the one stopping line, never an engine failure; without one the removals happen and the session may begin, and
// an engine failure is the caller's.
const FREE: Probe = "free";
test.each<[string, (abort: AbortController) => Promise<Leftover[]>, (abort: AbortController, id: string) => Promise<void>, string[], string | undefined]>([
    ["nothing to remove", async () => [], async () => undefined, [], undefined],
    ["leftovers removed under the signal", async () => [B, A], async () => undefined, ["bbbb", "aaaa"], undefined],
    [
        "a signal during the listing",
        async (abort) => {
            abort.abort();
            throw new Error("podman ps for the containers of port 9690 exited with -1: not run: the session is ending");
        },
        async () => undefined,
        [],
        "stopping before the session began",
    ],
    [
        "a signal during a removal",
        async () => [B],
        async (abort, id) => {
            abort.abort();
            throw new Error(`podman rm ${id} exited with -1: not run: the session is ending`);
        },
        ["bbbb"],
        "stopping before the session began",
    ],
    ["a signal right after the last removal", async () => [B], async (abort) => abort.abort(), ["bbbb"], "stopping before the session began"],
])("clearance: %s", async (_name, leftovers, remove, removed, outcome) => {
    const abort = new AbortController();
    const asked: string[] = [];
    const probes = { probe: async () => FREE, leftovers: () => leftovers(abort), free: async () => ok("free") };
    const result = await clearance(valid(PREFLIGHT), probes, (id) => {
        asked.push(id);
        return remove(abort, id);
    }, abort.signal);

    expect([result, asked]).toEqual([outcome, removed]);
});

test("clearance: an engine failure with no signal is the caller's to throw", async () => {
    const probes = { probe: async () => FREE, leftovers: async (): Promise<Leftover[]> => Promise.reject(new Error("podman ps exited with 125: no socket")), free: async () => ok("free") };
    await expect(clearance(valid(PREFLIGHT), probes, async () => undefined, new AbortController().signal)).rejects.toThrow("no socket");
});

// The one deadline for the whole shutdown: whatever stalls (a panel command, the stop, the state check, a child with
// no cidfile and no exit), at the deadline the child and the commands are killed; the removal by ID runs under the
// same signal, so it is left unrun and its containers named; the code is 1.
// The harness port is probed once this port's leftovers are gone (a still-running leftover holds it and is what the preflight
// reclaims): the removal goes first, then the probe on the harness port; anything else holding it refuses the start in the
// probe's words.
test("the harness port is probed after this port's leftovers are removed, and something else holding it refuses the start with the probe's words", async () => {
    const calls: string[] = [];
    const held = "port 9690 in use on the host: an unidentified listener holds it";
    const probes = {
        probe: async () => FREE,
        leftovers: async (): Promise<Leftover[]> => [{ id: "left1", status: "running", panel: 9691 }],
        free: async (port: number) => {
            calls.push(`probe ${port}`);
            return failed<string>(held);
        },
    };

    const verdict = await clearance(valid(PREFLIGHT), probes, async (id) => void calls.push(`remove ${id}`), new AbortController().signal);

    expect([verdict, calls]).toEqual([held, ["remove left1", "probe 9690"]]);
});

test("a signal that fired skips the harness-port probe, and one that fires during the probe ends the wait: stopping early either way", async () => {
    const calls: string[] = [];
    const fired = new AbortController();
    fired.abort();
    const skipping = {
        probe: async () => FREE,
        leftovers: async (): Promise<Leftover[]> => [],
        free: async (port: number) => {
            calls.push(`probe ${port}`);
            return ok("free");
        },
    };
    expect([await clearance(valid(PREFLIGHT), skipping, async () => undefined, fired.signal), calls]).toEqual([STOPPING_EARLY, []]);

    const during = new AbortController();
    const outstanding = { probe: async () => FREE, leftovers: async (): Promise<Leftover[]> => [], free: () => new Promise<Reading<string>>(() => undefined) };
    const pending = clearance(valid(PREFLIGHT), outstanding, async () => undefined, during.signal);
    await flush();
    during.abort();
    expect(await pending).toBe(STOPPING_EARLY);
});

// The deadline closes the lifecycle before anything is awaited: an answer landing during the kill's one wait (the engine's
// word on a container, the removal's outcome) meets a closed lifecycle and a report already decided, so nothing acts or
// speaks after the deadline; the client's kill, if any, still precedes the abort.
test("the engine's word landing during the kill's wait reaches a closed lifecycle: no reclaim follows it, and the deadline's line stands alone", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const started = session.harness.start("root").then(() => "resolved", (error: Error) => error.message);
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.detach(record);
    await flush();
    const entered = abandonEntered(session);
    const code = session.begin();
    await entered;
    fake.stillRunning(record);
    await flush();

    expect([await code, await started, fake.log.includes("reclaim id1")]).toEqual([1, "the session is ending", false]);
    expect(reports).toEqual([passedBefore("no client left to kill", "id1")]);
});

test("the removal's outcome landing during the kill's wait reports nothing: the deadline's line, with the kill, stands last and alone", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    const removal = Promise.withResolvers<CleanupOutcome[]>();
    fake.engine.cleanup = () => removal.promise;
    const entered = abandonEntered(session);
    const code = session.begin();
    await flush();
    fake.stopRefused(record, new Error("podman stop exited with 125"));
    await flush();
    fake.stateUnknown(record, new Error("inspect failed"));
    await entered;
    removal.resolve([{ id: "id1", removal: undefined, presence: "present" }]);

    expect([await code, record.killed]).toEqual([1, "SIGKILL"]);
    expect([reports.filter((line) => line.startsWith("container id1 after the end")), reports.at(-1)]).toEqual([[], "the shutdown passed 0.05 s during the removal by ID of id1: its commands aborted; SIGKILL requested for the container's client"]);
});

// The deadline's line counts the panel commands still pending when the abort goes out, read after the kill's one wait: a
// command that completed before the deadline, or during that wait, is no abort; only one still running is.
test.each([
    ["before the deadline", async (done: ReturnType<typeof Promise.withResolvers<void>>, _entered: Promise<void>) => done.resolve()],
    [
        "during the kill's wait",
        async (done: ReturnType<typeof Promise.withResolvers<void>>, entered: Promise<void>) => {
            await entered;
            done.resolve();
        },
    ],
])("a panel command completed %s is not counted among the aborted", async (_when, complete) => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    const done = Promise.withResolvers<void>();
    void session.command("sh /world.sh", () => done.promise).catch(() => undefined);
    // the stop goes unanswered, so the deadline decides the line; the client, still attached, is killed
    const entered = abandonEntered(session);
    const code = session.begin();
    await complete(done, entered);

    expect([await code, record.killed]).toEqual([1, "SIGKILL"]);
    expect(reports).toEqual(["the shutdown passed 0.05 s: SIGKILL requested for the container's client; 0 panel command(s) aborted (); the removal by ID of id1 did not run"]);
});

test("a panel command that outlasts the deadline is sent its abort and named, and the code is 1", async () => {
    const fake = fakeEngine();
    const { session, reports, abort } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    const aborted = stalledCommand(session, "sh /world.sh");
    const code = session.begin();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);

    expect([await code, await aborted, abort.signal.aborted, fake.cleanup.calls]).toEqual([1, true, true, 0]);
    expect(reports).toEqual(["the shutdown passed 0.05 s: no client left to kill; 1 panel command(s) aborted (sh /world.sh); the removal by ID of id1 did not run"]);
});

// A restart removed the first container by ID before the second spawned: the deadline's line names the second alone,
// since the first's removal completed and nothing owes it another.
test("the deadline line excludes completed removals by ID: a restart's first container is not among the containers it names", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const first = await up(fake, session.harness);
    const restarted = session.harness.stop().then(() => session.harness.start("root"));
    await flush();
    fake.stopOk(first);
    await flush();
    fake.die(first, 0);
    await flush();
    const second = fake.current();
    fake.create(second);
    fake.answer(second);
    await restarted;
    expect(fake.log).toEqual(["run root", "ready?", "stop id1", "remove id1", "run root", "ready?"]);

    // the shutdown's stop goes unanswered: the deadline passes with the removal by ID unrun
    const code = session.begin();

    expect([await code, fake.cleanup.calls]).toEqual([1, 0]);
    expect(reports).toEqual([passedBefore("SIGKILL requested for the container's client", "id2")]);
});

test.each([
    ["a stop the engine never answers", (_fake: Fake, _record: Container) => undefined, "stop id1"],
    [
        "a state check the engine never answers",
        (fake: Fake, record: Container) => {
            fake.stopRefused(record, new Error("podman stop exited with 125"));
        },
        "state? id1",
    ],
])("%s: at the deadline the child is killed once, the removal by ID left unrun and its container named, the code 1", async (_name, stall, lastCommand) => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    const code = session.begin();
    await flush();
    stall(fake, record);
    await flush();

    // past the deadline only the kill's reading is awaited: the removal is not run, its target named in the deadline's line
    expect([await code, record.killed, record.kills, fake.log.at(-1), fake.cleanup.calls]).toEqual([1, "SIGKILL", 1, lastCommand, 0]);
    expect(reports).toEqual([passedBefore("SIGKILL requested for the container's client", "id1")]);
});

test.each([
    ["a state check", (_fake: Fake, _record: Container) => undefined],
    ["a reclaim", (fake: Fake, record: Container) => fake.stillRunning(record)],
])("the deadline wins with %s out for a client that left before Cockpit answered: the code 1, no client left to kill, the start rejects as ending", async (_name, before) => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    // the start's outcome is read as it comes: the deadline closes the lifecycle before any wait, so the rejection lands early
    const started = session.harness.start("root").then(() => "resolved", (error: Error) => error.message);
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.detach(record);
    await flush();
    before(fake, record);
    await flush();
    const code = session.begin();

    expect([await code, record.killed, await started]).toEqual([1, false, "the session is ending"]);
    expect(reports).toEqual([passedBefore("no client left to kill", "id1")]);
});

test("a panel command still pending when the refused shutdown settled: the lifecycle closes all the same, and the client's exit starts nothing", async () => {
    const fake = fakeEngine();
    const { session } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    const aborted = stalledCommand(session, "sh /world.sh");
    const code = session.begin();
    await flush();
    fake.stopRefused(record, new Error("podman stop exited with 125"));
    await flush();
    // the client's exit queued right behind the engine's last answer: the lifecycle closes in the tick that settles the shutdown
    fake.stateUnknown(record, new Error("inspect failed"));
    fake.die(record, 137);
    await flush();
    expect([fake.inflight, fake.log]).toEqual([undefined, ["run root", "ready?", "stop id1", "state? id1"]]);

    // the deadline passed with the command pending: the removal by ID is not run; past the deadline only the kill's reading is awaited
    expect([await code, await aborted, fake.log.at(-1), fake.cleanup.calls]).toEqual([1, true, "state? id1", 0]);
});

test("a lost exit observation during the shutdown, the stop unanswered: the deadline's line names the loss once", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    const code = session.begin();
    await flush();
    fake.loseExit(record, new Error("waitpid failed"));

    expect([await code, fake.log]).toEqual([1, ["run root", "ready?", "stop id1"]]);
    expect(reports).toEqual(["the container's exit could not be observed: Error: waitpid failed; the shutdown passed 0.05 s: SIGKILL requested for the container's client; 0 panel command(s) aborted (); the removal by ID of id1 did not run"]);
});

test("a removal by ID that stalls past the deadline: the one deadline aborts its commands and the session ends then, awaiting only the kill's reading; the line names what it was removing, the code 1", async () => {
    const fake = fakeEngine();
    const { session, reports, abort } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    // a removal that never answers, not even its abort: a helper holding the engine's pipes open would be one
    fake.engine.cleanup = () => new Promise(() => undefined);
    const code = session.begin();
    await flush();
    fake.stopOk(record);
    await flush();
    fake.die(record, 0);
    const began = performance.now();

    expect([await code, abort.signal.aborted, performance.now() - began < 1000]).toEqual([1, true, true]);
    expect(reports).toEqual(["the shutdown passed 0.05 s during the removal by ID of id1: its commands aborted; no client left to kill"]);
});

test("a deadline during the removal after a refused stop and an engine that could not tell: the client still attached is killed once, awaiting only the kill's reading", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const record = await up(fake, session.harness);
    fake.engine.cleanup = () => new Promise(() => undefined);
    const code = session.begin();
    await flush();
    fake.stopRefused(record, new Error("podman stop exited with 125"));
    await flush();
    fake.stateUnknown(record, new Error("inspect failed"));
    await flush();

    expect([await code, record.killed, record.kills, record.alive]).toEqual([1, "SIGKILL", 1, true]);
    expect(reports.at(-1)).toBe("the shutdown passed 0.05 s during the removal by ID of id1: its commands aborted; SIGKILL requested for the container's client");
});

test("a child that never writes its cidfile nor exits: at the deadline it is killed; with no owned ID there is nothing to remove; the code 1", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake, 50);
    const started = session.harness.start("root");
    started.catch(() => undefined);
    await flush();
    const record = fake.current();
    const code = session.begin();

    expect([await code, record.killed, fake.cleanup.calls, session.harness.phase]).toEqual([1, "SIGKILL", 0, "starting"]);
    expect(reports).toEqual(["the shutdown passed 0.05 s: SIGKILL requested for the container's client; 0 panel command(s) aborted (); no container to remove by ID"]);
});

test("an exit lost, the container then found stopped and there: reclaimed by ID, the loss is the end's cause, one line, the session ends 1", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);

    fake.loseExit(record, new Error("waitpid failed"));
    await flush();
    fake.endsUnseen(record, true);
    fake.stopped(record);
    await flush();
    expect([session.harness.phase, fake.log.at(-1), Bun.peek.status(session.done)]).toEqual(["reclaiming", "reclaim id1", "pending"]);
    fake.reclaimed(record);

    expect([await session.done, session.harness.phase, record.exists]).toEqual([1, "absent", false]);
    expect(reports).toEqual(["the container's exit could not be observed: Error: waitpid failed; it was found stopped and removed by ID"]);
});

test.each([
    [
        "gone",
        async (fake: Fake, record: Container) => {
            fake.stopOk(record);
            await flush();
            fake.gone(record);
        },
        "the container is gone",
    ],
    [
        "found stopped and there, reclaimed",
        async (fake: Fake, record: Container) => {
            fake.stopOkKeeping(record);
            await flush();
            fake.stopped(record);
            await flush();
            fake.reclaimed(record);
        },
        "it was found stopped and removed by ID",
    ],
])("an exit lost during the shutdown (%s) makes the code 1, the shutdown's 0 notwithstanding", async (_name, disposition, outcome) => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);
    const code = session.begin();
    await flush();
    fake.loseExit(record, new Error("waitpid failed"));
    await flush();
    await disposition(fake, record);

    expect([await code, await session.done, reports]).toEqual([1, 1, [`the container's exit could not be observed: Error: waitpid failed; ${outcome}`]]);
});

test("a start-up failure from a lost exit observation is one line; the end adds the engine's word alone", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const started = session.harness.start("root");
    await flush();
    const record = fake.current();
    fake.create(record);
    fake.loseExit(record, new Error("waitpid failed"));
    const failure = await started.then(() => undefined, (error: unknown) => error);
    expect(await session.failed(failure)).toBe(1);

    const ending = session[Symbol.asyncDispose]();
    await flush();
    fake.stillRunning(record);
    await flush();
    fake.stopOk(record);
    await flush();
    fake.gone(record);
    await ending;
    expect([await session.done, reports]).toEqual([1, ["Error: the container's exit could not be observed: Error: waitpid failed", "the container is gone"]]);
});

test("a client that leaves its container running is caught by observation: the container is reclaimed by ID, one line, the session ends 1", async () => {
    const fake = fakeEngine();
    const { session, reports } = sessionOver(fake);
    const record = await up(fake, session.harness);

    fake.detach(record);
    await flush();
    fake.stillRunning(record);
    await flush();
    fake.reclaimed(record);

    expect([await session.done, record.exists, reports]).toEqual([1, false, ["the attached client left while container id1 was still running (a detached run?); it was stopped and removed"]]);
    // the scope's end still runs the removal by ID and keeps the 1
    await session[Symbol.asyncDispose]();
    expect([await session.done, fake.cleanup.calls]).toEqual([1, 1]);
});

test.each([
    [9691, true],
    [1, true],
    [65_535, true],
    [0, false],
    [65_536, false],
    [Number.NaN, false],
    [9691.5, false],
])("PANEL_PORT %p names one port: %p", (port, valid) => {
    expect(validPort(port)).toBe(valid);
});

test("a port with any HTTP answer is taken, a redirect included, a closed one is free, and a listener that never answers is unknown, never free", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect("http://127.0.0.1:1/elsewhere", 302) });
    const port = server.port ?? 0;
    expect(port).toBeGreaterThan(0);
    expect(await panelAnswers(port)).toBe("answers");
    await server.stop(true);
    expect(await panelAnswers(port)).toBe("free");

    using silent = Bun.listen({ port: 0, hostname: "127.0.0.1", socket: { data: () => undefined } });
    expect(await panelAnswers(silent.port, { timeoutMs: 200 })).toBe("unknown");
});

// The dev command runs outside the browser suite: its import graph must load no Playwright (test/harness/settle.ts holds the
// Playwright-bound poll, apart from reading.ts and preflight.ts, which the preflight takes). dev.mts guards its main with
// import.meta.main, so a child bun can import it whole.
test("the dev command's import graph loads no Playwright module", () => {
    const playwright = String.raw`/\/node_modules\/(?:@playwright\/[^/]+|playwright(?:-core)?)\//`;
    // require.cache lists the modules a dynamic import loaded, by absolute path: observed on Bun 1.4.4 and 1.4.5 (the pinned
    // runtime re-proves it on every push), not a documented contract
    const probe = `await import("./scripts/dev.mts"); console.log(Object.keys(require.cache).filter((key) => ${playwright}.test(key)).length);`;

    const run = Bun.spawnSync([process.execPath, "-e", probe], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });

    expect([run.exitCode, run.stdout.toString().trim(), run.stderr.toString().trim()]).toEqual([0, "0", ""]);
});

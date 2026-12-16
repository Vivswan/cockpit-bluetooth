// The e2e container's two decisions without an engine: a fake `run` answers the inspects and the stop, a fake client
// ends when told. The rule under test: the verdict reads the container's state by id and the client's end, never the
// stop's result, and a command that did not complete decides nothing.
import { expect, test } from "bun:test";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import type { Attached } from "../../../harness/container/capture";
import { stopContainer, type Teardown, waitForReady } from "../../../harness/container/lifecycle";
import { failed, ok, type Output, type Reading } from "../../../harness/reading";

const ID = "0123456789ab";
const NO_SUCH = "podman container inspect: exit 125: Error: no such container";
const NO_SUCH_TIMED_OUT = "podman container inspect: timed out after 200 ms Error: no such container";

/** A client that ends when `end` is called, as the attached engine client does when its container stops. */
function fakeClient(): { client: Attached; end: (code: number) => void } {
    let settle!: (code: number) => void;
    const state = { exitCode: null as number | null, signalCode: null as string | null };
    const exited = new Promise<number>((resolve) => {
        settle = resolve;
    });
    const end = (code: number): void => {
        state.exitCode = code;
        settle(code);
    };
    const client: Attached = {
        get exitCode() {
            return state.exitCode;
        },
        get signalCode() {
            return state.signalCode;
        },
        exited,
        kill: () => end(143),
    };

    return { client, end };
}

/**
 * An engine whose inspects answer `states` in order (a state, null for a completed "no such container", or a reading
 * as given) and whose stop runs `onStop`; every command is kept for the assertions.
 */
function fakeEngine(states: readonly (string | null | Reading<Output>)[], onStop: () => void = () => undefined) {
    const queue = [...states];
    const commands: string[][] = [];
    const run: Teardown["run"] = (_command, args) => {
        commands.push(args);
        if (args[0] === "stop") {
            onStop();
            return ok({ stdout: "", stderr: "" });
        }
        const state = queue.shift();
        if (state === undefined) return failed("unexpected inspect");
        if (state === null) return failed(NO_SUCH, 125);

        return typeof state === "string" ? ok({ stdout: state, stderr: "" }) : state;
    };

    return { run, commands };
}

function teardown(run: Teardown["run"], client: Attached, cidfile: string): Teardown {
    return { engine: "podman", client, cidfile, run, timeoutMs: 200 };
}

test("a running container stopped by the teardown, its client ended, nothing left: no problem", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const cidfile = join(scratch.path, "cid");
    writeFileSync(cidfile, `${ID}\n`);
    const { client, end } = fakeClient();
    const engine = fakeEngine(["running", null], () => end(137));

    const torn = await stopContainer(teardown(engine.run, client, cidfile));

    expect(torn.problems).toEqual([]);
    expect(torn.notes).toEqual(["podman stop: done"]);
    expect(engine.commands.map((args) => args.slice(0, 2))).toEqual([
        ["container", "inspect"],
        ["stop", "--time"],
        ["container", "inspect"],
    ]);
    expect(engine.commands[1]).toContain(ID);
});

test("a container that stopped on its own but is still there, its client attached, is not running", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const cidfile = join(scratch.path, "cid");
    writeFileSync(cidfile, ID);
    const { client, end } = fakeClient();
    const engine = fakeEngine(["exited", null], () => end(0));

    const torn = await stopContainer(teardown(engine.run, client, cidfile));

    expect(torn.problems).toEqual(["the container was not running at teardown (exited); podman run is still attached"]);
    expect(torn.notes).toEqual(["podman stop: done"]);
});

test("an inspect after the stop that did not complete decides nothing: a problem, whatever it printed", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const cidfile = join(scratch.path, "cid");
    writeFileSync(cidfile, ID);
    const { client, end } = fakeClient();
    const engine = fakeEngine(["running", failed(NO_SUCH_TIMED_OUT, null)], () => end(137));

    const torn = await stopContainer(teardown(engine.run, client, cidfile));

    expect(torn.problems).toEqual([NO_SUCH_TIMED_OUT]);
});

test("a container removed already is not running at teardown, with the engine's answer", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const cidfile = join(scratch.path, "cid");
    writeFileSync(cidfile, ID);
    const { client, end } = fakeClient();
    const engine = fakeEngine([null, null]);
    end(137);

    const torn = await stopContainer(teardown(engine.run, client, cidfile));

    expect(torn.problems).toEqual([`the container was not running at teardown (${NO_SUCH}); podman run exit 137`]);
});

test("a cidfile that vanished leaves no id: the client is told to leave, nothing thrown", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const { client } = fakeClient();
    const engine = fakeEngine([]);

    const torn = await stopContainer(teardown(engine.run, client, join(scratch.path, "gone")));

    expect(torn.problems).toEqual([
        "no container id at teardown (never created, or removed already); podman run is still attached",
    ]);
    expect(engine.commands).toEqual([]);
    expect(await client.exited).toBe(143);
});

test("a client that stays attached after the stop is a problem, and a container still there another", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const cidfile = join(scratch.path, "cid");
    writeFileSync(cidfile, ID);
    const { client } = fakeClient();
    const engine = fakeEngine(["running", "stopping"]);

    const torn = await stopContainer(teardown(engine.run, client, cidfile));

    expect(torn.problems).toEqual([
        "podman run is still attached 0.2 s after the stop",
        "the container is still there (stopping)",
    ]);
});

/** A probe that answers `status` at once. */
function answering(status: number): typeof fetch {
    return (() => Promise.resolve(new Response(null, { status }))) as unknown as typeof fetch;
}

test("readiness: a 200 before the deadline resolves", async () => {
    const { client } = fakeClient();

    await expect(
        waitForReady({
            url: "http://probe/",
            client,
            clientName: "podman run",
            timeoutMs: 5_000,
            fetch: answering(200),
        }),
    ).resolves.toBeUndefined();
});

test("readiness: a 200 that arrives once the deadline has cut the attempt is no pass", async () => {
    const { client } = fakeClient();
    // the attempt's own cutoff fires at the deadline; this probe answers 200 on that very event
    const late = ((_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
            init?.signal?.addEventListener("abort", () => resolve(new Response(null, { status: 200 })));
        })) as unknown as typeof fetch;

    await expect(
        waitForReady({ url: "http://probe/", client, clientName: "podman run", timeoutMs: 20, fetch: late }),
    ).rejects.toThrow("http://probe/ did not answer 200 within 0.02 s");
});

test("readiness: the client's end during a probe fails at once, and the probe is aborted", async () => {
    const { client, end } = fakeClient();
    let seen: AbortSignal | undefined;
    // the client ends the moment the probe is observed, while the probe hangs
    const hanging = ((_url: string, init?: RequestInit) => {
        seen = init?.signal ?? undefined;
        end(1);
        return new Promise<Response>(() => undefined);
    }) as unknown as typeof fetch;

    await expect(
        waitForReady({ url: "http://probe/", client, clientName: "podman run", timeoutMs: 5_000, fetch: hanging }),
    ).rejects.toThrow("podman run exit 1 before http://probe/ answered");
    expect(seen?.aborted).toBe(true);
});

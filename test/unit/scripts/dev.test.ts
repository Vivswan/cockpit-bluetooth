// The developer command's start-up under the shutdown's signal: what a signal does before the session exists (the
// shutdown's signal ends the start-up, main says so once, a bundle it interrupted starts no image build) and after
// (the session's end). dev.mts's entry is guarded by import.meta.main, so its parts import clean.
import { expect, test } from "bun:test";

import { cleared, prepared, signalHandler } from "../../../scripts/dev.mjs";
import { STOPPING_EARLY, validKnobs } from "../../../scripts/dev/session";
import { ROOT, stepUnder } from "../../../test/harness/container/engine";

const FAILING = (shutdown: AbortController): void => {
    shutdown.abort();
    throw new Error("killed by the signal");
};

// The order before anything runs: the knobs refuse without an engine asked; a signal during the engine probe is the
// early line with no preflight after it; the preflight's refusal is its own line; else the engine probed is the answer.
const PORT_ZERO = "the panel port is 0; PANEL_PORT is a number from 1 to 65535";
const PANEL_TAKEN = "a panel answers on port 9691 already; pick another PANEL_PORT";
/** Knobs the one owner passed, as the preflight takes them. */
const VALID = validKnobs({ runArgs: [], harnessPort: 9690, panelPort: 9691, panelPortText: undefined });

test.each<{ name: string; knobs?: string; duringProbe?: (shutdown: AbortController) => void; refusal?: string; lines: string[]; order: string[] }>([
    { name: "refused knobs: the line, no engine probed, no preflight", knobs: PORT_ZERO, lines: [PORT_ZERO], order: ["knobs"] },
    { name: "a signal during the engine probe: the early line, no preflight", duringProbe: (shutdown) => shutdown.abort(), lines: [STOPPING_EARLY], order: ["knobs", "engine"] },
    { name: "the preflight refuses: its line", refusal: PANEL_TAKEN, lines: [PANEL_TAKEN], order: ["knobs", "engine", "clearance podman on 9691"] },
    { name: "all clear: the engine probed", lines: [], order: ["knobs", "engine", "clearance podman on 9691"] },
])("cleared: $name", async ({ knobs, duringProbe, refusal, lines, order }) => {
    const shutdown = new AbortController();
    const reports: string[] = [];
    const steps: string[] = [];
    const engine = await cleared(
        shutdown.signal,
        {
            knobs: () => {
                steps.push("knobs");
                return knobs === undefined ? VALID : { refused: knobs };
            },
            engine: async () => {
                steps.push("engine");
                duringProbe?.(shutdown);
                return "podman";
            },
            clearance: async (valid, engine) => {
                steps.push(`clearance ${engine} on ${valid.panelPort}`);
                return refusal;
            },
        },
        (line) => void reports.push(line),
    );

    expect([engine, reports, steps]).toEqual([lines.length === 0 ? "podman" : undefined, lines, order]);
});

test.each([
    ["no signal: the bundle's text, the image built, nothing said", () => undefined, () => undefined, "js", true, []],
    ["a signal during a bundle that succeeds: no image build, the one early line", (shutdown: AbortController) => shutdown.abort(), () => undefined, undefined, false, [STOPPING_EARLY]],
    ["a signal during the image build: stopped after it, the one early line", () => undefined, (shutdown: AbortController) => shutdown.abort(), undefined, true, [STOPPING_EARLY]],
    ["a bundle that fails once the signal fired: the stopping path, not a failure", FAILING, () => undefined, undefined, false, [STOPPING_EARLY]],
    ["a build that fails once the signal fired: the stopping path, not a failure", () => undefined, FAILING, undefined, true, [STOPPING_EARLY]],
])("prepared: %s", async (_name, duringBundle, duringBuild, text, built, lines) => {
    const shutdown = new AbortController();
    const reports: string[] = [];
    let builds = 0;
    const steps = {
        bundle: async () => {
            duringBundle(shutdown);
            return "js";
        },
        build: async () => {
            builds += 1;
            duringBuild(shutdown);
        },
    };

    expect([await prepared(shutdown.signal, steps, (line) => void reports.push(line)), builds === 1, reports]).toEqual([text, built, lines]);
});

// A real signal while the image builds: the build is a child under the shutdown's signal, so the handler runs while
// it builds and ends it. The scenario runs in a child bun (this file, filtered to it) that signals itself during a
// stand-in build and prints what the start-up came to; the parent reads that line back and bounds the time, since a
// build the signal could not reach would end only on its own.
const SIGNAL_SCENARIO = process.env.SIGNAL_SCENARIO;
const SCENARIO = "signal scenario: a SIGTERM during the image build ends the build and the start-up";
const SCENARIO_LINE = /^scenario (.*)$/m;

test.if(SIGNAL_SCENARIO !== undefined)(SCENARIO, async () => {
    const shutdown = new AbortController();
    const log: string[] = [];
    process.on("SIGTERM", signalHandler(shutdown, () => undefined, (text) => void log.push(text)));
    const began = performance.now();
    setTimeout(() => process.kill(process.pid, "SIGTERM"), 100);

    const got = await prepared(shutdown.signal, { bundle: async () => "js", build: (signal) => stepUnder("sleep", ["30"], signal) }, (text) => void log.push(text));
    console.log(`scenario ${JSON.stringify({ got: got ?? null, log, ms: Math.round(performance.now() - began) })}`);
});

test.if(SIGNAL_SCENARIO === undefined)("a SIGTERM to the dev process during the image build ends the build, and the start-up stops with the one early line", () => {
    const env = { ...process.env, SIGNAL_SCENARIO: "1" };
    const run = Bun.spawnSync([process.execPath, "test", import.meta.path, "-t", "signal scenario"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    const line = SCENARIO_LINE.exec(run.stdout.toString());
    expect({ exit: run.exitCode, line: line?.[1], output: run.stderr.toString() }).toMatchObject({ exit: 0 });
    const came = JSON.parse(line?.[1] ?? "{}") as { got: string | null; log: string[]; ms: number };
    expect([came.got, came.log, came.ms < 5000]).toEqual([null, [STOPPING_EARLY], true]);
}, 20_000);

test("a bundle that fails with no signal is its own failure: thrown, nothing said, no image build", async () => {
    const reports: string[] = [];
    let built = false;
    const steps = {
        bundle: () => Promise.reject(new Error("the build failed")),
        build: async () => {
            built = true;
        },
    };

    await expect(prepared(new AbortController().signal, steps, (line) => void reports.push(line))).rejects.toThrow("the build failed");
    expect([built, reports]).toEqual([false, []]);
});

test("a signal before the session exists aborts the shutdown's signal and says nothing; after, it begins the session's end and says so", async () => {
    const shutdown = new AbortController();
    const log: string[] = [];
    let begun = 0;
    let session: { begin(): Promise<number> } | undefined;
    const onSignal = signalHandler(shutdown, () => session, (text) => void log.push(text));

    onSignal("SIGINT");
    expect([shutdown.signal.aborted, log, begun]).toEqual([true, [], 0]);

    session = {
        begin: () => {
            begun += 1;
            return Promise.resolve(0);
        },
    };
    onSignal("SIGTERM");
    expect([log, begun]).toEqual([["dev: SIGTERM: stopping"], 1]);
});

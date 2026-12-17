#!/usr/bin/env bun
/// <reference types="bun" />
// `bun run dev`: the e2e harness as a live developer session. One command keeps the page built on every source
// change, runs the harness container behind Cockpit's login page and serves a control panel for the fake world.
//   --image ubuntu|debian|fedora   the Containerfile to build, over HARNESS_IMAGE (default ubuntu)
//   HARNESS_USER     root (default): the demo user can switch to administrative access; limited: it cannot
//   HARNESS_PORT     Cockpit's port (default 9090); PANEL_PORT the panel's (default HARNESS_PORT + 1)
//   PODMAN_RUN_ARGS  extra engine run arguments, as for bun run e2e; the session runs the container attached, so
//                    --detach is refused
// Verified on Linux podman; macOS podman machine and Docker, which publish the container's port, are unverified.
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Subprocess } from "bun";

import { buildingImage, type Engine, engineUnder, harnessImage, PORT, ROOT, RUN_ARGS, sessionUser } from "../test/harness/container/engine";
import { fillSysfsClass } from "../test/harness/container/sysfs";
import { portFree } from "../test/harness/preflight";
import { containerEngine, leftoversOf, removeById } from "./dev/container";
import { Turns } from "./dev/actions";
import { commandName, execIn } from "./dev/fake";
import { Events, type World, discoverControls, servePanel } from "./dev/routes";
import { type Preflight, SHUTDOWN_DEADLINE_MS, STOPPING_EARLY, Session, type ValidPreflight, clearance, panelAnswers, validKnobs } from "./dev/session";
import { forEachLine } from "./dev/util";

const DEV_DIR = join(import.meta.dirname, "dev");
const USAGE = "usage: bun run dev [--image ubuntu|debian|fedora]";
const LOGIN = "demo:bluetooth-demo";
const PANEL_PORT = Number(process.env.PANEL_PORT ?? PORT + 1);
const CONTAINER = `cockpit-bluetooth-dev-${PORT}`;
// build.js's notify-end line after every build, with esbuild's onEnd outcome
const BUILD_OUTCOME = /: Build (finished|failed) in /;

const BUILD_FAILED = "the build failed; esbuild's errors are in the terminal";

/** A helper that ended before the session's end is worth a line, whatever the container is doing: the dev would otherwise wait for an event that never comes. */
function gone(session: Pick<Session, "shutdown">, text: string): void {
    if (session.shutdown === undefined) {
        console.error(`dev: ${text}`);
    }
}

/** The panel's browser code, bundled once at start; Bun.build throws on a build error. */
async function bundlePanel(): Promise<string> {
    const built = await Bun.build({ entrypoints: [join(DEV_DIR, "panel.ts")], target: "browser" });

    return built.outputs[0].text();
}

/**
 * build.js in watch mode; its outcome line after every build tells `onBuild` whether the page was built. Detached
 * from the terminal's process group, like every helper, so a Ctrl-C ends it through the scope, not mid-build.
 */
function startWatch(onBuild: (built: boolean) => void, signal: AbortSignal): Subprocess<"ignore", "pipe", "inherit"> {
    // under the shutdown's signal, like every child: refused once it fired, ended when it fires
    const watch = Bun.spawn([process.execPath, join(ROOT, "build.js"), "--watch"], {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "inherit",
        detached: true,
        signal,
    });
    void forEachLine(watch.stdout, (line) => {
        console.log(line);
        const outcome = BUILD_OUTCOME.exec(line);
        if (outcome !== null) {
            onBuild(outcome[1] === "finished");
        }
    });

    return watch;
}

/** Follows the mock's call log, which every container of this session writes to the one host file, truncating it. */
function startTail(mockLog: string, events: Events, signal: AbortSignal): Subprocess<"ignore", "pipe", "ignore"> {
    const tail = Bun.spawn(["tail", "-n", "+1", "-F", mockLog], { stdout: "pipe", stderr: "ignore", detached: true, signal });
    void forEachLine(tail.stdout, (line) => events.publish({ kind: "mock", line }));

    return tail;
}

/** The session is up: the two URLs and the login on the terminal, and the panel's rows open. */
function announce(world: World, panelPort: number | undefined): void {
    console.log(`dev: Cockpit  http://localhost:${PORT}/bluetooth  (log in as ${LOGIN.replace(":", " / ")})`);
    console.log(`dev: panel    http://localhost:${panelPort}/`);
    console.log("dev: Ctrl-C stops the watch and removes the container");
    world.startup = "done";
    world.events.publish({ kind: "session", ...world.harness.shown });
}

/**
 * The first build, awaited: undefined once the page is built, else the exit code of what came first (a shutdown or
 * the container's own end, which `done` carries); the watch's exit or a failed build throw.
 */
async function awaitFirstBuild(firstBuild: Promise<"built" | "failed">, watch: Subprocess, done: Promise<number>): Promise<number | undefined> {
    const first = await Promise.race([
        firstBuild.then((build) => ({ build })),
        watch.exited.then((watch) => ({ watch })),
        done.then((ended) => ({ ended })),
    ]);
    if ("ended" in first) {
        return first.ended;
    }

    if ("watch" in first) {
        throw new Error(`the build watch exited with ${first.watch} before its first build`);
    }

    if (first.build === "failed") {
        throw new Error(BUILD_FAILED);
    }

    return undefined;
}

/** The watch, with the first build's outcome as a value either way: a failed first build ends the start, a later one reloads nothing. */
function watchBuilds(events: Events, signal: AbortSignal): { watch: Subprocess<"ignore", "pipe", "inherit">; firstBuild: Promise<"built" | "failed"> } {
    const firstBuild = Promise.withResolvers<"built" | "failed">();
    const watch = startWatch((built) => {
        firstBuild.resolve(built ? "built" : "failed");
        if (built) {
            events.publish({ kind: "built" });
        } else {
            events.publish({ kind: "call", line: `! ${BUILD_FAILED}`, error: true });
        }
    }, signal);

    return { watch, firstBuild: firstBuild.promise };
}

/** The steps before anything runs, each under the shutdown's signal where it waits on anything. */
export interface Preparation {
    /** the knobs alone, validated once: the line that refuses them, or the knobs the preflight takes */
    readonly knobs: () => ReturnType<typeof validKnobs>;
    /** the engine on PATH, probed under the signal */
    readonly engine: (signal: AbortSignal) => Promise<Engine>;
    /** the preflight's probes and removals over the validated knobs; the line that refuses, or the early stopping line */
    readonly clearance: (knobs: ValidPreflight, engine: Engine, signal: AbortSignal) => Promise<string | undefined>;
}

/**
 * What must hold before anything runs, in the order a signal needs: the knobs (no engine asked), the engine probed
 * under the signal, then the port probes and the removal of earlier runs' leftovers; the engine to run with, or
 * undefined once the refusal or the one early line was reported.
 */
export async function cleared(signal: AbortSignal, steps: Preparation, report: (text: string) => void): Promise<Engine | undefined> {
    const knobs = steps.knobs();
    if ("refused" in knobs) {
        report(knobs.refused);
        return undefined;
    }

    const engine = await steps.engine(signal);
    const refused = signal.aborted ? STOPPING_EARLY : await steps.clearance(knobs.knobs, engine, signal);
    if (refused !== undefined) {
        report(refused);
        return undefined;
    }

    return engine;
}

/** The preflight's probes and removals under the shutdown's signal: a signal now ends them, and the preflight with them. */
function clearing(knobs: ValidPreflight, engine: Engine, signal: AbortSignal): Promise<string | undefined> {
    const probes = { probe: (port: number) => panelAnswers(port, { signal }), leftovers: (port: number) => leftoversOf(engine, port, signal), free: (port: number) => portFree(port, engine) };

    return clearance(knobs, probes, (id) => removeById(engine, id, signal), signal);
}

/**
 * What a signal does. Before the session exists, the shutdown's signal ends what runs under it (the preflight's
 * commands, the start-up) and main says so, once; from then on the session begins its end, a second signal joining
 * the first.
 */
export function signalHandler(shutdown: AbortController, current: () => { begin(): Promise<number> } | undefined, log: (text: string) => void): (signal: string) => void {
    return (signal) => {
        const session = current();
        if (session === undefined) {
            shutdown.abort();
            return;
        }

        log(`dev: ${signal}: stopping`);
        void session.begin();
    };
}

function stopOnSignal(shutdown: AbortController, current: () => Session | undefined): void {
    const onSignal = signalHandler(shutdown, current, console.log);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
}

/**
 * The start-up before the session, under the shutdown's signal: the panel's bundle, then the image build, which the
 * signal ends, none after a signal (one during a bundle that then succeeds starts no build); the bundle's text, or
 * undefined once stopped, the one early line reported.
 */
export async function prepared(signal: AbortSignal, steps: { readonly bundle: () => Promise<string>; readonly build: (signal: AbortSignal) => Promise<void> }, report: (text: string) => void): Promise<string | undefined> {
    try {
        const panelJs = await steps.bundle();
        if (!signal.aborted) {
            await steps.build(signal);
        }

        if (!signal.aborted) {
            return panelJs;
        }
    } catch (error) {
        // a step that failed once the signal fired (the signal ended it, or it fell over after) is the stopping path, not a failure of its own
        if (!signal.aborted) {
            throw error;
        }
    }

    report(STOPPING_EARLY);

    return undefined;
}

/** The panel's world over the session: its commands reach the session's current container by its ID, each tracked so the shutdown waits for it. */
function worldOf(session: Session, engine: Engine, events: Events, rfkillSwitch: ReturnType<typeof fillSysfsClass>, panelJs: string): World {
    const exec = execIn(engine, () => session.harness.id);

    return {
        exec: (argv) => session.command(commandName(argv), (signal) => exec(argv, signal)),
        harness: session.harness,
        session,
        publish: (event) => events.publish(event),
        rfkillSwitch,
        switchTurns: new Turns(),
        events,
        cockpitPort: PORT,
        login: LOGIN.replace(":", " / "),
        panelHtml: join(DEV_DIR, "panel.html"),
        panelJs,
        controls: [],
        startup: "pending",
    };
}

async function main(): Promise<number> {
    const { values: args } = parseArgs({ options: { image: { type: "string" }, help: { type: "boolean", default: false } } });
    if (args.help) {
        console.log(USAGE);
        return 0;
    }

    // HARNESS_USER, read before any engine operation: an unknown value ends the session here, not after the image build
    const user = sessionUser();
    const report = (text: string): void => console.error(`dev: ${text}`);
    // the shutdown's one signal, handled before anything waits: a signal now ends the preflight's commands; later, at the deadline, every engine and panel command still running
    const shutdown = new AbortController();
    let current: Session | undefined;
    stopOnSignal(shutdown, () => current);
    const knobs: Preflight = { runArgs: RUN_ARGS, harnessPort: PORT, panelPort: PANEL_PORT, panelPortText: process.env.PANEL_PORT };
    const engine = await cleared(shutdown.signal, { knobs: () => validKnobs(knobs), engine: engineUnder, clearance: clearing }, report);
    if (engine === undefined) {
        return 1;
    }

    const image = harnessImage(args.image ?? process.env.HARNESS_IMAGE ?? "ubuntu");
    const panelJs = await prepared(shutdown.signal, { bundle: bundlePanel, build: (signal) => buildingImage(engine, image, signal) }, report);
    if (panelJs === undefined) {
        return 1;
    }

    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-dev-"));
    const mockLog = join(scratch.path, "dbusmock.log");
    writeFileSync(mockLog, "");
    // the session's sysfs class tree, one for every container of the session; the rfkill rows flip its switch
    const sysfsClass = join(scratch.path, "class");
    const rfkillSwitch = fillSysfsClass(sysfsClass);
    const events = new Events();
    const onLine = (line: string): void => events.publish({ kind: "container", line });
    const binding = { engine, image, name: CONTAINER, login: LOGIN, mockLog, panelPort: PANEL_PORT, sysfsClass, scratch: scratch.path, onLine, signal: shutdown.signal };
    // the session owns the lifecycle and decides the exit code once; the scope's end stops the container
    await using session = new Session(containerEngine(binding), report, (shown) => events.publish({ kind: "session", ...shown }), { ms: SHUTDOWN_DEADLINE_MS, abort: shutdown });
    current = session;
    const world = worldOf(session, engine, events, rfkillSwitch, panelJs);
    using server = servePanel(world, PANEL_PORT);
    await using tail = startTail(mockLog, events, shutdown.signal);
    const builds = watchBuilds(events, shutdown.signal);
    await using watch = builds.watch;

    try {
        // raced against the session's end: a signal during the start-up leaves nothing to wait for
        const started = await session.untilDone(session.harness.start(user));
        if ("ended" in started) {
            return started.ended;
        }

        const undiscovered = await discoverControls(world);
        if (undiscovered !== undefined) {
            return undiscovered;
        }

        const early = await awaitFirstBuild(builds.firstBuild, watch, session.done);
        if (early !== undefined) {
            return early;
        }

        if (session.shutdown !== undefined) {
            return await session.shutdown;
        }

        // a container that left running while the first build landed is no session to announce: done settles once
        // nothing can still report (its end, or the engine's last word)
        if (session.harness.phase !== "running") {
            return await session.done;
        }

        announce(world, server.port);
        void watch.exited.then((code) => gone(session, `the build watch exited with ${code}; source changes no longer rebuild the page`));
        void tail.exited.then((code) => gone(session, `the mock log tail exited with ${code}; the panel's call log stands still`));

        return await session.done;
    } catch (error) {
        return await session.failed(error);
    }
}

if (import.meta.main) {
    process.exit(await main());
}

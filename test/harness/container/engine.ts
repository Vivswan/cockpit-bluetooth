/// <reference types="bun" />
// What the harness runners (container/run.mts, packages/run.mts) and the developer session (scripts/dev.mts) share of
// the harness container: the engine on PATH, this checkout's id, image and labels, the arguments every harness
// container runs with, and the knobs they read (HARNESS_USER, HARNESS_PORT and PODMAN_RUN_ARGS; container/run.mts's
// header says what they mean).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { parseSessionUser, type SessionUser } from "./session-user";

export const ROOT = join(import.meta.dirname, "..", "..", "..");
const CONTAINER_DIR = join(ROOT, "test", "harness", "container");
const BUILD_CONTEXT = join(ROOT, "test");

export const PORT = Number(process.env.HARNESS_PORT ?? 9090);
export const BASE_URL = `http://127.0.0.1:${PORT}`;
export const READY_URL = `${BASE_URL}/`;
export const READY_TIMEOUT_MS = 120_000;
export const RUN_ARGS = (process.env.PODMAN_RUN_ARGS ?? "").split(/\s+/).filter((arg) => arg !== "");

/** The two knobs the run arguments read from the environment, as one value a test can hand in instead. */
export interface RunKnobs {
    readonly port: number;
    readonly extra: readonly string[];
}

/** The knobs as this process's environment sets them. */
export const RUN_KNOBS: RunKnobs = { port: PORT, extra: RUN_ARGS };

// One id per checkout: two checkouts on one host would otherwise share image tags and sweep each other's containers.
export const CHECKOUT_ID = createHash("sha256").update(ROOT).digest("hex").slice(0, 8);

/** The label every harness container of the checkout carries, `cockpit-bluetooth-harness=<checkout id>`: a sweep of them all by hand lists by it. */
export const CHECKOUT_LABEL = "cockpit-bluetooth-harness";

/** The label a run adds, `cockpit-bluetooth-run=<checkout id>-<kind>-<port>` (`<checkout id>-make` for a build): its start-of-run sweep lists by it (preflight.ts). */
export const RUN_LABEL = "cockpit-bluetooth-run";

/** The label a runner's run adds beside its run label, `cockpit-bluetooth-owner=<pid>`: a sweep spares a container whose owner is alive. */
export const OWNER_LABEL = "cockpit-bluetooth-owner";

export type Engine = "podman" | "docker";

/** What a harness container is for: the browser suite, the package installs, the developer session, or a make target's build. */
type HarnessKind = "e2e" | "packages" | "dev" | "make";

/** One run of a kind: a make build, with no port and no owner; or a runner's run on its port, which two runs of one kind cannot share. */
type HarnessRun = { readonly kind: "make"; readonly port?: never } | { readonly kind: Exclude<HarnessKind, "make">; readonly port: number };

/** The labels a run's containers carry, and the one `ps --filter` that lists this checkout's containers of that run. */
export interface RunLabels {
    /** The checkout's label and the run's, as `containerArgs` takes them. */
    readonly labels: Readonly<Record<string, string>>;

    /** On the run label alone: its value already names the checkout, the kind and the port. */
    readonly filter: string;
}

/** A harness image to build: its Containerfile and the tag the build gives it. */
export interface HarnessImage {
    readonly containerfile: string;
    readonly tag: string;
}

/** One harness container as the engine creates it. */
interface Container {
    /** unique per run, so the teardown may ask the engine about this run's container by name */
    readonly name: string;

    /** where the engine writes the container's id once it exists */
    readonly cidfile: string;

    /** the engine's `--label name=value` marks, which an inspect reads back */
    readonly labels: Readonly<Record<string, string>>;
}

/** One harness-image container's run arguments after the engine's `run`. */
export interface ContainerOptions extends Container {
    /** who the Cockpit session runs as */
    readonly user: SessionUser;

    /** the engine's own `host:container:options` mounts */
    readonly volumes: readonly string[];

    /** HARNESS_* variables beyond the user and the port */
    readonly env?: Readonly<Record<string, string>>;
}

export function engineOnPath(): Engine {
    const podman = spawnSync("podman", ["--version"], { stdio: "ignore" });
    return podman.status === 0 ? "podman" : "docker";
}

/** The engine on PATH as `engineOnPath` decides it, probed under `signal` so a signal during the probe ends it (the caller reads the signal). */
export async function engineUnder(signal: AbortSignal): Promise<Engine> {
    try {
        const podman = Bun.spawn(["podman", "--version"], { stdout: "ignore", stderr: "ignore", signal });
        await podman.exited;

        return podman.exitCode === 0 ? "podman" : "docker";
    } catch {
        // no podman to run (the synchronous probe's answer too), or the signal fired already, which the caller reads
        return "docker";
    }
}

/**
 * HARNESS_USER as the browser harness and the developer session read it, unset meaning root. Read when asked, unlike
 * PORT and RUN_ARGS, since an unknown value throws and a package run never reads it.
 *
 * @throws {Error} HARNESS_USER names neither root nor limited
 */
export function sessionUser(): SessionUser {
    return parseSessionUser(process.env.HARNESS_USER);
}

/** Runs a build step with the caller's terminal and throws on a non-zero exit. */
export function step(command: string, args: string[]): void {
    const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });

    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
    }
}

/** A build step with the caller's terminal, ended by `signal` (the engine's SIGTERM); throws on a non-zero exit, a kill by the signal included. */
export async function stepUnder(command: string, args: string[], signal: AbortSignal): Promise<void> {
    // under the signal: Bun refuses the spawn once it fired, and ends the child when it fires
    const child = Bun.spawn([command, ...args], { cwd: ROOT, stdout: "inherit", stderr: "inherit", signal });
    await child.exited;

    if (child.exitCode !== 0) {
        throw new Error(`${command} ${args.join(" ")} exited with ${child.exitCode ?? child.signalCode}`);
    }
}

/**
 * The image for `image`, a Containerfile suffix under test/harness/container, tagged for this checkout.
 *
 * @throws {Error} no such Containerfile
 */
export function harnessImage(image: string): HarnessImage {
    const containerfile = join(CONTAINER_DIR, `Containerfile.${image}`);
    if (!existsSync(containerfile)) {
        throw new Error(`no ${containerfile}: HARNESS_IMAGE names a Containerfile suffix under ${CONTAINER_DIR}`);
    }

    return { containerfile, tag: `localhost/cockpit-bluetooth-harness:${image}-${CHECKOUT_ID}` };
}

function buildArgs(image: HarnessImage): string[] {
    return ["build", "-t", image.tag, "-f", image.containerfile, BUILD_CONTEXT];
}

/** The image built with the caller's terminal; the e2e runner's, synchronous. */
export function buildImage(engine: Engine, image: HarnessImage): void {
    step(engine, buildArgs(image));
}

/** The image built with the caller's terminal, ended by `signal`; the developer session's, so a signal during the build ends it. */
export function buildingImage(engine: Engine, image: HarnessImage, signal: AbortSignal): Promise<void> {
    return stepUnder(engine, buildArgs(image), signal);
}

/** The engine's `--label name=value` marks for `labels`. */
export function labelArgs(labels: Readonly<Record<string, string>>): string[] {
    return Object.entries(labels).flatMap(([name, value]) => ["--label", `${name}=${value}`]);
}

/**
 * The labels a run's containers carry and the filter its start-of-run sweep lists by, for a `checkout`: the checkout's
 * id with the kind and the port, since two runs of one kind on different ports run side by side and must not sweep
 * each other, and this process as the owner, so a sweep on the same port spares a live run's container. A make build
 * has no port, no owner and no sweep of its own: its value is `<checkout id>-make`. `runLabels` is this checkout's;
 * the tests build another checkout's the same way.
 */
export function labelsOf(checkout: string, run: HarnessRun): RunLabels {
    const checkoutLabel = { [CHECKOUT_LABEL]: checkout };
    if (run.kind === "make") {
        const build = `${checkout}-make`;

        return { labels: { ...checkoutLabel, [RUN_LABEL]: build }, filter: `label=${RUN_LABEL}=${build}` };
    }

    const value = `${checkout}-${run.kind}-${run.port}`;

    return { labels: { ...checkoutLabel, [RUN_LABEL]: value, [OWNER_LABEL]: String(process.pid) }, filter: `label=${RUN_LABEL}=${value}` };
}

/** This checkout's `labelsOf`. */
export function runLabels(run: HarnessRun): RunLabels {
    return labelsOf(CHECKOUT_ID, run);
}

/**
 * What every harness container's run starts with, after the engine's `run`: PODMAN_RUN_ARGS (`extra`), then the
 * harness's own flags, which win since the engine takes the last --rm, --name, --cidfile and --env of a name, and
 * the labels. --publish and --volume accumulate, and the loopback publish makes the port knob mean the same host
 * port on an isolated engine network and on a host-shared one.
 */
export function containerArgs(container: Container, { port, extra }: RunKnobs = RUN_KNOBS): string[] {
    const own = ["--rm", "--name", container.name, "--cidfile", container.cidfile, "--publish", `127.0.0.1:${port}:${port}`];

    return [...extra, ...own, ...labelArgs(container.labels)];
}

/** A harness-image container's arguments: the common start, the mounts, HARNESS_USER and HARNESS_PORT for entrypoint.sh, the image. */
export function runArgs(options: ContainerOptions, image: HarnessImage, knobs: RunKnobs = RUN_KNOBS): string[] {
    const volumes = options.volumes.flatMap((volume) => ["--volume", volume]);
    const env = { ...options.env, HARNESS_USER: options.user, HARNESS_PORT: String(knobs.port) };
    const variables = Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);

    return [...containerArgs(options, knobs), ...volumes, ...variables, image.tag];
}

/// <reference types="bun" />
// What the e2e runner (run.mts) and the developer session (scripts/dev.mts) share of the harness container: the
// engine on PATH, this checkout's image, the arguments every harness container runs with, and the knobs both read
// (HARNESS_USER, HARNESS_PORT and PODMAN_RUN_ARGS; run.mts's header says what they mean).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { parseSessionUser, type SessionUser } from "./session-user";

export const ROOT = join(import.meta.dirname, "..", "..", "..");
const CONTAINER_DIR = join(ROOT, "test", "harness", "container");
const BUILD_CONTEXT = join(ROOT, "test");

export const USER = parseSessionUser(process.env.HARNESS_USER);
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

export const RUN_KNOBS: RunKnobs = { port: PORT, extra: RUN_ARGS };
// One image per checkout: two checkouts on one host would otherwise build over each other's tag.
const CHECKOUT = createHash("sha256").update(ROOT).digest("hex").slice(0, 8);

export type Engine = "podman" | "docker";

/** A harness image to build: its Containerfile and the tag the build gives it. */
export interface HarnessImage {
    readonly containerfile: string;
    readonly tag: string;
}

/** One harness container's run arguments after the engine's `run`. */
export interface ContainerOptions {
    readonly name: string;
    /** where the engine writes the container's id once it exists */
    readonly cidfile: string;
    readonly user: SessionUser;
    /** the engine's own `host:container:options` mounts */
    readonly volumes: readonly string[];
    /** HARNESS_* variables beyond the user and the port */
    readonly env?: Readonly<Record<string, string>>;
    /** the engine's `--label name=value` marks, which an inspect reads back */
    readonly labels?: Readonly<Record<string, string>>;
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

    return { containerfile, tag: `localhost/cockpit-bluetooth-harness:${image}-${CHECKOUT}` };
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

/**
 * The arguments every harness container runs with. The harness's own flags come after PODMAN_RUN_ARGS (`extra`): the
 * engine takes the last --rm, --name, --cidfile and --env of a name, so a user value never overrides them; --publish
 * and --volume accumulate.
 */
export function runArgs(options: ContainerOptions, image: HarnessImage, { port, extra }: RunKnobs = RUN_KNOBS): string[] {
    const volumes = options.volumes.flatMap((volume) => ["--volume", volume]);
    const labels = Object.entries(options.labels ?? {}).flatMap(([name, value]) => ["--label", `${name}=${value}`]);
    const env = { ...options.env, HARNESS_USER: options.user, HARNESS_PORT: String(port) };
    const variables = Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);

    return [
        ...extra,
        "--rm",
        "--name",
        options.name,
        "--cidfile",
        options.cidfile,
        "--publish",
        `127.0.0.1:${port}:${port}`,
        ...labels,
        ...volumes,
        ...variables,
        image.tag,
    ];
}

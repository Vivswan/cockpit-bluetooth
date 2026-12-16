#!/usr/bin/env bun
/// <reference types="bun" />
// Builds the page and the harness image, then runs each test/e2e/*.spec.ts against a fresh container, which it
// always tears down. The exit code is Playwright's. The knobs, all optional:
//   HARNESS_IMAGE     the Containerfile.<image> to build: ubuntu (default), debian or fedora
//   HARNESS_USER      who the Cockpit session runs as: root (default), or limited, a plain user without administrative access
//   HARNESS_PORT      the host port Cockpit answers on (default 9090); set a different port for each concurrent run
//   PODMAN_RUN_ARGS   extra arguments for the engine's run command, whitespace-split; the packaging harness reads the same
//                     knob. A rootless podman without CAP_SYS_ADMIN needs "-v /proc:/proc" here and BUILDAH_ISOLATION=chroot,
//                     which podman build reads itself; the CI runner needs neither.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { expect } from "@playwright/test";

import { parseSessionUser } from "./session-user";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const CONTAINER_DIR = join(ROOT, "test", "harness", "container");
const SPEC_DIR = join(ROOT, "test", "e2e");
const BUILD_CONTEXT = join(ROOT, "test");
const DIST = join(ROOT, "dist");

// Where cockpit-ws finds the page: the first entry of XDG_DATA_DIRS in entrypoint.sh, plus cockpit/<package name>.
const DIST_IN_CONTAINER = "/src/dist-root/cockpit/bluetooth";

const RESULTS_DIR = join(ROOT, "test-results");
const IMAGE = process.env.HARNESS_IMAGE ?? "ubuntu";
const IMAGE_TAG = `localhost/cockpit-bluetooth-harness:${IMAGE}`;
const USER = parseSessionUser(process.env.HARNESS_USER);
const RUN_ARGS = (process.env.PODMAN_RUN_ARGS ?? "").split(/\s+/).filter((arg) => arg !== "");
const PORT = Number(process.env.HARNESS_PORT ?? 9090);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const READY_URL = `${BASE_URL}/`;
const READY_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 500;

type Engine = "podman" | "docker";

function engineOnPath(): Engine {
    const podman = spawnSync("podman", ["--version"], { stdio: "ignore" });
    return podman.status === 0 ? "podman" : "docker";
}

/** Runs `command` with the caller's terminal and throws on a non-zero exit. */
function run(command: string, args: string[]): void {
    const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });

    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
    }
}

/** Resolves once / answers HTTP 200 itself; a refused connection, a redirect, or any other status retries. */
async function waitForReady(): Promise<void> {
    await expect
        .poll(
            () =>
                fetch(READY_URL, { redirect: "manual" })
                    .then((response) => response.status)
                    .catch(() => 0),
            {
                intervals: [READY_POLL_MS],
                timeout: READY_TIMEOUT_MS,
                message: `${READY_URL} did not answer 200 within ${READY_TIMEOUT_MS / 1000} s`,
            },
        )
        .toBe(200);
}

/** A container that already left (podman and docker both say "no such container") is not a failure; an engine error is. */
function removeContainer(engine: Engine, container: string): void {
    const removed = spawnSync(engine, ["rm", "--force", container], { encoding: "utf8" });

    if (removed.status !== 0 && !/no such container/i.test(removed.stderr)) {
        console.error(`e2e: ${engine} rm --force ${container} failed: ${removed.stderr}`);
        process.exitCode = 1;
    }
}

/** Runs one spec against a container of its own; the engine, the container name and the session user reach the spec as HARNESS_*. */
async function runSpec(engine: Engine, spec: string): Promise<number> {
    const container = `cockpit-bluetooth-harness-${randomBytes(4).toString("hex")}`;
    // The engine keeps the last --env assignment of a name, so the harness's own HARNESS_USER comes after PODMAN_RUN_ARGS.
    run(engine, [
        "run",
        "--detach",
        "--rm",
        "--name",
        container,
        "--publish",
        `127.0.0.1:${PORT}:${PORT}`,
        ...RUN_ARGS,
        "--volume",
        `${DIST}:${DIST_IN_CONTAINER}:ro,z`,
        "--env",
        `HARNESS_USER=${USER}`,
        "--env",
        `HARNESS_PORT=${PORT}`,
        IMAGE_TAG,
    ]);

    try {
        await waitForReady();
        const output = join(RESULTS_DIR, basename(spec, ".spec.ts"));
        // Playwright reads the positional argument as a regular expression over file paths
        const filter = `${RegExp.escape(relative(ROOT, spec))}$`;
        const playwright = spawnSync(
            process.execPath,
            ["node_modules/.bin/playwright", "test", "--output", output, filter],
            {
                cwd: ROOT,
                stdio: "inherit",
                env: { ...process.env, BASE_URL, HARNESS_CONTAINER: container, HARNESS_ENGINE: engine, HARNESS_USER: USER },
            },
        );

        if (playwright.status !== 0) {
            spawnSync(engine, ["logs", container], { stdio: "inherit" });
        }

        return playwright.status ?? 1;
    } catch (error) {
        spawnSync(engine, ["logs", container], { stdio: "inherit" });
        throw error;
    } finally {
        removeContainer(engine, container);
    }
}

async function main(): Promise<number> {
    const containerfile = join(CONTAINER_DIR, `Containerfile.${IMAGE}`);
    if (!existsSync(containerfile)) {
        throw new Error(`no ${containerfile}: HARNESS_IMAGE names a Containerfile suffix under ${CONTAINER_DIR}`);
    }

    const specs = readdirSync(SPEC_DIR)
        .filter((name) => name.endsWith(".spec.ts"))
        .sort();
    if (specs.length === 0) {
        throw new Error(`no *.spec.ts under ${SPEC_DIR}: nothing would run`);
    }

    const engine = engineOnPath();
    run(process.execPath, [join(ROOT, "build.js")]);
    run(engine, ["build", "-t", IMAGE_TAG, "-f", containerfile, BUILD_CONTEXT]);

    const failures: number[] = [];
    for (const spec of specs) {
        const status = await runSpec(engine, join(SPEC_DIR, spec));

        if (status !== 0) {
            failures.push(status);
        }
    }

    console.log(`e2e: ${specs.length - failures.length} of ${specs.length} spec files passed on ${IMAGE}`);
    return failures[0] ?? process.exitCode ?? 0;
}

process.exit(await main());

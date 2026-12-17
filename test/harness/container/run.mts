#!/usr/bin/env bun
/// <reference types="bun" />
// Builds the page and the harness image, then runs each test/e2e/*.spec.ts against a fresh container, which it
// always tears down. The exit code is Playwright's, or 1 when a teardown found its container not running, its client
// still attached, or a container left behind, or when the sweep of what an earlier run on this port left failed; it
// is 1 before anything starts when another run holds the port. The knobs, all optional:
//   HARNESS_IMAGE     the Containerfile.<image> to build: ubuntu (default), debian or fedora
//   HARNESS_USER      who the Cockpit session runs as: root (default), or limited, a plain user without administrative access
//   HARNESS_PORT      the host port Cockpit answers on (default 9090); set a different port for each concurrent run
//   HARNESS_SPEC      the spec files to run, by name without .spec.ts, comma-separated (default: every one under test/e2e)
//   PODMAN_RUN_ARGS   extra arguments for the engine's run command, whitespace-split; the packaging harness reads the same
//                     knob. A stock host, rootless or not, needs nothing here. A host that denies the container runtime
//                     a fresh /proc for the container (podman inside another container or a sandbox, say) takes
//                     "-v /proc:/proc" here and BUILDAH_ISOLATION=chroot, which podman build reads itself.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempDisposableSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

import {
    CONTAINER_LOG,
    keepLog,
    LOG_TAIL_LINES,
    logTail,
    problemsOf,
    startCaptured,
    stopContainer,
    tornDownText,
    waitForReady,
} from "../attached";
import { describe } from "../describe";
import { portFree, sweep } from "../preflight";
import { run } from "../reading";
import {
    BASE_URL,
    buildImage,
    type Engine,
    engineOnPath,
    type HarnessImage,
    harnessImage,
    PORT,
    READY_TIMEOUT_MS,
    READY_URL,
    ROOT,
    runArgs,
    runLabels,
    sessionUser,
    step,
} from "./engine";
import { fillSysfsClass, SYSFS_CLASS_IN_CONTAINER } from "./sysfs";

const SPEC_DIR = join(ROOT, "test", "e2e");
const DIST = join(ROOT, "dist");

// Where cockpit-ws finds the page: the first entry of XDG_DATA_DIRS in entrypoint.sh, plus cockpit/<package name>.
const DIST_IN_CONTAINER = "/src/dist-root/cockpit/bluetooth";

const RESULTS_DIR = join(ROOT, "test-results");
const IMAGE = process.env.HARNESS_IMAGE ?? "ubuntu";
const USER = sessionUser();
const SPEC_NAMES = (process.env.HARNESS_SPEC ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
const STOP_TIMEOUT_MS = 30_000;
// The container runs attached, both output streams in a file of the run's: a container that dies mid-spec takes its
// log with it (cockpit-ws leaves with its bridge under --local-session, as this harness saw on cockpit 314 and 337),
// and `podman logs` after the fact finds nothing. The engine's cidfile holds the id once the container exists; docker
// creates the file empty before that.
const CIDFILE = "container.cid";
// The containers of this checkout's e2e runs on this port carry the labels, so the next run on the port sweeps the
// labelled containers a killed run left; one that still listens on the port keeps it until a removal by hand. A run
// on another port runs beside this one.
const LABELS = runLabels({ kind: "e2e", port: PORT });

/** Prints the log's tail for the failure row, then keeps the whole file beside the spec's artifacts; a failed copy is its own line. */
function reportLog(log: string, artifacts: string): void {
    const kept = join(artifacts, CONTAINER_LOG);
    console.error(`e2e: the container's last ${LOG_TAIL_LINES} log lines, the whole log is kept at ${kept}`);
    console.error(logTail(log));
    try {
        keepLog(log, artifacts);
    } catch (error) {
        console.error(`e2e: the log could not be kept at ${kept}: ${describe(error)}`);
    }
}

/** What one spec's run left: Playwright's exit status, and the teardown's problems. */
interface SpecRun {
    readonly status: number;
    readonly problems: number;
}

/** Runs one spec against a container of its own; the engine, the container, the image, the session user and the switch reach the spec as HARNESS_*. */
async function runSpec(engine: Engine, image: HarnessImage, spec: string): Promise<SpecRun> {
    const container = `cockpit-bluetooth-harness-${randomBytes(4).toString("hex")}`;
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-run-"));
    const sysfsClass = join(scratch.path, "class");
    const rfkillSwitch = fillSysfsClass(sysfsClass);
    const log = join(scratch.path, CONTAINER_LOG);
    const cidfile = join(scratch.path, CIDFILE);
    const artifacts = join(RESULTS_DIR, basename(spec, ".spec.ts"));
    const volumes = [`${DIST}:${DIST_IN_CONTAINER}:ro,z`, `${sysfsClass}:${SYSFS_CLASS_IN_CONTAINER}:rw,z`];
    const options = { name: container, cidfile, user: USER, volumes, labels: LABELS.labels };
    const child = startCaptured([engine, "run", ...runArgs(options, image)], log);

    let status = 1;
    let problems = 0;
    try {
        await waitForReady({ url: READY_URL, client: child, clientName: `${engine} run`, timeoutMs: READY_TIMEOUT_MS });
        // Playwright reads the positional argument as a regular expression over file paths
        const filter = `${RegExp.escape(relative(ROOT, spec))}$`;
        const playwright = spawnSync(
            process.execPath,
            ["node_modules/.bin/playwright", "test", "--output", artifacts, filter],
            {
                cwd: ROOT,
                stdio: "inherit",
                env: {
                    ...process.env,
                    BASE_URL,
                    HARNESS_CONTAINER: container,
                    HARNESS_ENGINE: engine,
                    HARNESS_USER: USER,
                    HARNESS_IMAGE: IMAGE,
                    HARNESS_RFKILL_SWITCH: rfkillSwitch,
                },
            },
        );
        status = playwright.status ?? 1;
    } finally {
        const teardown = { engine, name: container, client: child, cidfile, run, timeoutMs: STOP_TIMEOUT_MS };
        const torn = await stopContainer(teardown);
        const found = problemsOf(teardown, torn);
        for (const line of found.length === 0 ? [tornDownText(engine, torn)] : found) console.error(`e2e: ${line}`);
        problems = found.length;
        if (problems > 0) process.exitCode = 1;
        if (status !== 0 || problems > 0) reportLog(log, artifacts);
    }

    return { status, problems };
}

/** Returns matching specs in discovery order, or all specs when no names are given. Throws on unknown names. */
function selectSpecs(specs: readonly string[], names: readonly string[]): readonly string[] {
    if (names.length === 0) {
        return specs;
    }

    const known = specs.map((spec) => basename(spec, ".spec.ts"));
    const unknown = names.filter((name) => !known.includes(name));
    if (unknown.length > 0) {
        throw new Error(
            `HARNESS_SPEC names ${unknown.join(", ")}; the spec files under ${SPEC_DIR} are ${known.join(", ")}`,
        );
    }

    return specs.filter((spec) => names.includes(basename(spec, ".spec.ts")));
}

async function main(): Promise<number> {
    const image = harnessImage(IMAGE);

    const found = readdirSync(SPEC_DIR)
        .filter((name) => name.endsWith(".spec.ts"))
        .sort();
    if (found.length === 0) {
        throw new Error(`no *.spec.ts under ${SPEC_DIR}: nothing would run`);
    }
    const specs = selectSpecs(found, SPEC_NAMES);

    const engine = engineOnPath();
    const port = await portFree(PORT, engine);
    if (!port.ok) {
        console.error(`e2e: ${port.error}; nothing swept, nothing started`);
        return 1;
    }

    const swept = sweep(engine, LABELS, run, STOP_TIMEOUT_MS);
    console.log(`e2e: leftover containers of earlier e2e runs on port ${PORT}: ${swept.ok ? swept.value : swept.error}`);
    if (!swept.ok) process.exitCode = 1;
    step(process.execPath, [join(ROOT, "build.js")]);
    buildImage(engine, image);

    const failures: number[] = [];
    let problems = 0;
    for (const spec of specs) {
        const ran = await runSpec(engine, image, join(SPEC_DIR, spec));
        problems += ran.problems;

        if (ran.status !== 0) {
            failures.push(ran.status);
        }
    }

    const summary = `e2e: ${specs.length - failures.length} of ${specs.length} spec files passed on ${IMAGE}`;
    console.log(problems === 0 ? summary : `${summary}; teardown problems: ${problems}`);
    return failures[0] ?? process.exitCode ?? 0;
}

process.exit(await main());

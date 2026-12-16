#!/usr/bin/env bun
/// <reference types="bun" />
// Builds the page and the harness image, then runs each test/e2e/*.spec.ts against a fresh container, which it
// always tears down. The exit code is Playwright's, or 1 when a teardown found its container not running, its client
// still attached, or a container left behind. The knobs, all optional:
//   HARNESS_IMAGE     the Containerfile.<image> to build: ubuntu (default), debian or fedora
//   HARNESS_USER      who the Cockpit session runs as: root (default), or limited, a plain user without administrative access
//   HARNESS_PORT      the host port Cockpit answers on (default 9090); set a different port for each concurrent run
//   HARNESS_SPEC      the spec files to run, by name without .spec.ts, comma-separated (default: every one under test/e2e)
//   PODMAN_RUN_ARGS   extra arguments for the engine's run command, whitespace-split; the packaging harness reads the same
//                     knob. A stock host, rootless or not, needs nothing here. A host that denies the container runtime
//                     a fresh /proc for the container (podman inside another container or a sandbox, say) takes
//                     "-v /proc:/proc" here and BUILDAH_ISOLATION=chroot, which podman build reads itself.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempDisposableSync,
    readdirSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

import { describe, run } from "../reading";
import { CONTAINER_LOG, keepLog, LOG_TAIL_LINES, logTail, startCaptured } from "./capture";
import { stopContainer, waitForReady } from "./lifecycle";
import { parseSessionUser } from "./session-user";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const CONTAINER_DIR = join(ROOT, "test", "harness", "container");
const SPEC_DIR = join(ROOT, "test", "e2e");
const BUILD_CONTEXT = join(ROOT, "test");
const DIST = join(ROOT, "dist");

// Where cockpit-ws finds the page: the first entry of XDG_DATA_DIRS in entrypoint.sh, plus cockpit/<package name>.
const DIST_IN_CONTAINER = "/src/dist-root/cockpit/bluetooth";
// The page reads the adapter's rfkill switch under /sys/class/bluetooth; the container has no Bluetooth hardware, and
// a host without the module has no such class to mount over, so a scratch tree stands in for the whole of /sys/class,
// with one switch for hci0 that starts on. The spec flips it through HARNESS_RFKILL_SWITCH; the fake rfkill clears it.
const SYSFS_CLASS_IN_CONTAINER = "/sys/class";
const RFKILL_SWITCH = ["bluetooth", "hci0", "rfkill0"];

const RESULTS_DIR = join(ROOT, "test-results");
const IMAGE = process.env.HARNESS_IMAGE ?? "ubuntu";
// One image per checkout: two checkouts on one host would otherwise build over each other's tag.
const IMAGE_TAG = `localhost/cockpit-bluetooth-harness:${IMAGE}-${createHash("sha256").update(ROOT).digest("hex").slice(0, 8)}`;
const USER = parseSessionUser(process.env.HARNESS_USER);
const RUN_ARGS = (process.env.PODMAN_RUN_ARGS ?? "").split(/\s+/).filter((arg) => arg !== "");
const PORT = Number(process.env.HARNESS_PORT ?? 9090);
const SPEC_NAMES = (process.env.HARNESS_SPEC ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
const BASE_URL = `http://127.0.0.1:${PORT}`;
const READY_URL = `${BASE_URL}/`;
const READY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 30_000;
// The container runs attached, both output streams in a file of the run's: a container that dies mid-spec takes its
// log with it (cockpit-ws leaves with its bridge under --local-session, as this harness saw on cockpit 314 and 337),
// and `podman logs` after the fact finds nothing. The engine's cidfile holds the id once the container exists; docker
// creates the file empty before that.
const CIDFILE = "container.cid";

type Engine = "podman" | "docker";

function engineOnPath(): Engine {
    const podman = spawnSync("podman", ["--version"], { stdio: "ignore" });
    return podman.status === 0 ? "podman" : "docker";
}

/** Runs a build step with the caller's terminal and throws on a non-zero exit. */
function step(command: string, args: string[]): void {
    const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });

    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
    }
}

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

/**
 * Fill a fresh sysfs class tree: the switch under bluetooth/hci0 and the rfkill class's link to it, as the kernel lays
 * them out. Every directory and file is chmod'ed after creation, since the umask trims a creation mode: the container's
 * limited user must read the switch, and its root alone (the fake rfkill) writes it.
 *
 * @returns the switch's directory
 */
function fillSysfsClass(tree: string): string {
    const entry = join(tree, ...RFKILL_SWITCH);
    const directories = [
        tree,
        ...RFKILL_SWITCH.map((_name, depth) => join(tree, ...RFKILL_SWITCH.slice(0, depth + 1))),
        join(tree, "rfkill"),
    ];
    const files = [join(entry, "soft"), join(entry, "hard")];

    mkdirSync(entry, { recursive: true });
    mkdirSync(join(tree, "rfkill"));
    for (const file of files) writeFileSync(file, "0\n");
    for (const directory of directories) chmodSync(directory, 0o755);
    for (const file of files) chmodSync(file, 0o644);
    symlinkSync(join("..", ...RFKILL_SWITCH), join(tree, "rfkill", "rfkill0"));

    return entry;
}

/** What one spec's run left: Playwright's exit status, and the teardown's problems. */
interface SpecRun {
    readonly status: number;
    readonly problems: number;
}

/** Runs one spec against a container of its own; the engine, the container, the session user and the switch reach the spec as HARNESS_*. */
async function runSpec(engine: Engine, spec: string): Promise<SpecRun> {
    const container = `cockpit-bluetooth-harness-${randomBytes(4).toString("hex")}`;
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-run-"));
    const sysfsClass = join(scratch.path, "class");
    const rfkillSwitch = fillSysfsClass(sysfsClass);
    const log = join(scratch.path, CONTAINER_LOG);
    const cidfile = join(scratch.path, CIDFILE);
    const artifacts = join(RESULTS_DIR, basename(spec, ".spec.ts"));
    // The harness's own flags come after PODMAN_RUN_ARGS: the engine takes the last --rm, --name, --cidfile and --env
    // of a name, so a user value never overrides them; --publish and --volume accumulate.
    const child = startCaptured(
        [
            engine,
            "run",
            ...RUN_ARGS,
            "--rm",
            "--name",
            container,
            "--cidfile",
            cidfile,
            "--publish",
            `127.0.0.1:${PORT}:${PORT}`,
            "--volume",
            `${DIST}:${DIST_IN_CONTAINER}:ro,z`,
            "--volume",
            `${sysfsClass}:${SYSFS_CLASS_IN_CONTAINER}:rw,z`,
            "--env",
            `HARNESS_USER=${USER}`,
            "--env",
            `HARNESS_PORT=${PORT}`,
            IMAGE_TAG,
        ],
        log,
    );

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
                    HARNESS_RFKILL_SWITCH: rfkillSwitch,
                },
            },
        );
        status = playwright.status ?? 1;
    } finally {
        const torn = await stopContainer({ engine, client: child, cidfile, run, timeoutMs: STOP_TIMEOUT_MS });
        for (const line of [...torn.notes, ...torn.problems]) console.error(`e2e: ${line}`);
        problems = torn.problems.length;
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
    const containerfile = join(CONTAINER_DIR, `Containerfile.${IMAGE}`);
    if (!existsSync(containerfile)) {
        throw new Error(`no ${containerfile}: HARNESS_IMAGE names a Containerfile suffix under ${CONTAINER_DIR}`);
    }

    const found = readdirSync(SPEC_DIR)
        .filter((name) => name.endsWith(".spec.ts"))
        .sort();
    if (found.length === 0) {
        throw new Error(`no *.spec.ts under ${SPEC_DIR}: nothing would run`);
    }
    const specs = selectSpecs(found, SPEC_NAMES);

    const engine = engineOnPath();
    step(process.execPath, [join(ROOT, "build.js")]);
    step(engine, ["build", "-t", IMAGE_TAG, "-f", containerfile, BUILD_CONTEXT]);

    const failures: number[] = [];
    let problems = 0;
    for (const spec of specs) {
        const ran = await runSpec(engine, join(SPEC_DIR, spec));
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

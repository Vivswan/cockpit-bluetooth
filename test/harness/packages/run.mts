#!/usr/bin/env bun
/// <reference types="bun" />
// Package install tests: builds the rpm and the deb through packaging.mk's container targets, then for each distro
// starts a clean container that installs the package beside cockpit-ws, cockpit-bridge and cockpit-system and runs
// cockpit-ws in local-session mode as its main process, reads the bluetooth manifest back through it, and runs the
// pairing helper once under the distro's own python (helper-start.ts). Every step is a row of the table, a failed
// one included, and the first failed step ends its distro; the exit code is 1 when any row fails.
//
// Environment: PODMAN_RUN_ARGS, extra `podman run` flags (a rootless podman without CAP_SYS_ADMIN needs -v /proc:/proc;
// a GitHub runner needs none); HARNESS_PORT, the port cockpit-ws answers on (default 9090); set a different port for
// each concurrent run, as the e2e harness does (a podman on the host's network binds every run's cockpit-ws to the
// host's port); HARNESS_PACKAGE_IMAGES, the distros to run, their names from DISTROS comma-separated (default: all of
// them), so CI can shard them.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
    type Check,
    describe,
    failed,
    failedRow,
    flatten,
    ok,
    parse,
    pending,
    type Reading,
    report,
    run,
    settle,
    verdict,
} from "../reading";
import { HELPER_SOURCE, helperStart, probeCommand, PYINVOKE, PYTHON_VERSION } from "./helper-start";

const REPO = resolve(import.meta.dirname, "../../..");
const PORT = process.env.HARNESS_PORT ?? "9090";
const PODMAN_RUN_ARGS = (process.env.PODMAN_RUN_ARGS ?? "").split(/\s+/).filter((flag) => flag !== "");
const IMAGES = (process.env.HARNESS_PACKAGE_IMAGES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
// A container build with its dependency installs.
const BUILD_TIMEOUT_MS = 30 * 60_000;
const PROBE_TIMEOUT_MS = 30_000;
// The package installs run inside the container before cockpit-ws listens.
const START_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 1_000;
const LOG_TAIL = 30;
// The helper answers a hello within a second once its bus call fails; the wait covers a slow container.
const HELPER_WAIT_S = 15;
/** The helper inside the container: the repository is mounted at /src. */
const HELPER_IN_CONTAINER = `/src/${HELPER_SOURCE}`;
const MANIFESTS_URL = `http://127.0.0.1:${PORT}/cockpit/@localhost/manifests.json`;
const PAGE_URL = `http://127.0.0.1:${PORT}/cockpit/@localhost/bluetooth/index.html`;

/** A package file packaging.mk builds into the repository root: its make target and the name it writes for the Makefile's version. */
interface Artifact {
    target: string;
    file: (version: string) => string;
}

interface Distro {
    name: string;
    image: string;
    artifact: Artifact;
    /** The shell line that installs the package, Cockpit, and the bus the helper probe runs on, inside the container. */
    install: (artifact: string) => string;
    cockpitWs: string;
}

interface Manifests {
    bluetooth?: { menu?: { index?: { label?: string } } };
}

// The rpm is built on packaging.mk's RPM_IMAGE, fedora:42, so its file carries fc42 wherever it installs.
const RPM: Artifact = { target: "rpm", file: (version) => `cockpit-bluetooth-${version}-1.fc42.noarch.rpm` };
const DEB: Artifact = { target: "deb", file: (version) => `cockpit-bluetooth_${version}-1_all.deb` };

const DISTROS: Distro[] = [
    {
        name: "fedora:42",
        image: "registry.fedoraproject.org/fedora:42",
        artifact: RPM,
        install: (artifact) => `dnf install -y ${artifact} cockpit-ws cockpit-bridge cockpit-system dbus-daemon curl`,
        cockpitWs: "/usr/libexec/cockpit-ws",
    },
    {
        name: "debian:trixie",
        image: "docker.io/library/debian:trixie",
        artifact: DEB,
        install: (artifact) =>
            `apt-get update --error-on=any && apt-get install -y --no-install-recommends ${artifact} cockpit-ws cockpit-bridge cockpit-system dbus-daemon curl`,
        cockpitWs: "/usr/lib/cockpit/cockpit-ws",
    },
    {
        // RHEL 9's userland: cockpit 372, bluez 5.87 and python 3.9, all from baseos. The image's curl-minimal
        // serves the probes; the curl package conflicts with it.
        name: "centos:stream9",
        image: "quay.io/centos/centos:stream9",
        artifact: RPM,
        install: (artifact) => `dnf install -y ${artifact} cockpit-ws cockpit-bridge cockpit-system dbus-daemon`,
        cockpitWs: "/usr/libexec/cockpit-ws",
    },
];

/** The builds this run made, by target: the rpm installs on fedora:42 and on el9 from the one fedora-built file. */
const BUILDS = new Map<string, Reading<string>>();

/** The container build, once per target, streamed to this process's stdio since its log is long: a failed reading carries the command and its exit status or signal, the log itself sits above it in the output. */
function build(target: string): Reading<string> {
    const earlier = BUILDS.get(target);
    if (earlier !== undefined) return earlier;

    let reading: Reading<string>;
    try {
        execFileSync("make", ["-C", REPO, target], { stdio: "inherit", timeout: BUILD_TIMEOUT_MS });
        reading = ok("built");
    } catch (error) {
        const result = error as Error & { status?: number | null; signal?: string | null };
        reading = failed(
            `${result.message} (exit ${result.status ?? (result.signal || "unknown")})`,
            result.status ?? null,
        );
    }

    BUILDS.set(target, reading);
    return reading;
}

/** What one attached podman run left for its distro's rows: the client, the name, podman's cidfile, the run's log file and the container's own token. */
interface Started {
    container: string;
    child: Bun.Subprocess;
    cidfile: string;
    log: string;
    /** Fresh per container: written into its page directory once the package is there, served back only by its cockpit-ws. */
    token: string;
}

// On the normal path and on SIGINT or SIGTERM delivered to the harness's process group (Ctrl+C, a CI cancel), every
// container this harness started is gone before the harness exits, or the harness exits non-zero naming the leftover.
// A parent-only signal, SIGKILL of the harness, and the build containers make runs are out of scope; every container
// carries the label `cockpit-bluetooth-harness=<checkout id>` and this run's unique name, and the next run removes this
// checkout's leftovers first.
//
// The checkout id tells two checkouts on one host apart, so a run never removes another checkout's containers.
const CHECKOUT_ID = createHash("sha256").update(REPO).digest("hex").slice(0, 12);
const LABEL = `cockpit-bluetooth-harness=${CHECKOUT_ID}`;

/** Starts the container attached, with --rm: podman removes it when it ends, however it ends; the cidfile appears once podman created it; both output streams go to the run's log file. */
function startContainer(distro: Distro, container: string, artifact: string, scratch: string): Started {
    // cockpit-ws is the container's main process, so stopping the container ends it and no exec session lingers
    const main = `${distro.install(`/src/${artifact}`)} && exec ${distro.cockpitWs} --no-tls --local-session=cockpit-bridge --port ${PORT}`;
    const cidfile = join(scratch, `${container}.cid`);
    const log = join(scratch, `${container}.log`);
    // the harness's own flags come after PODMAN_RUN_ARGS: podman takes the last occurrence of --rm, --name, --cidfile
    // and --env, so a user value never overrides them; port mappings accumulate instead, and the published one makes
    // the knob mean the same host port on an isolated podman network and on a host-shared one
    const args = ["run", ...PODMAN_RUN_ARGS, "--rm", "--name", container, "--cidfile", cidfile, "--label", LABEL];
    args.push("-e", "DEBIAN_FRONTEND=noninteractive", "--publish", `127.0.0.1:${PORT}:${PORT}`);
    args.push("-v", `${REPO}:/src:ro`, distro.image, "sh", "-c", main);
    const fd = openSync(log, "w");
    try {
        const child = Bun.spawn(["podman", ...args], { stdin: "ignore", stdout: fd, stderr: fd });
        return { container, child, cidfile, log, token: randomBytes(16).toString("hex") };
    } finally {
        closeSync(fd);
    }
}

/** The attached podman run's end as a reading: pending while it runs, then its exit code or signal. */
function exitOf(child: Bun.Subprocess): Reading<string> {
    if (child.exitCode === null && child.signalCode === null) return pending("podman run still attached");

    return ok(`podman run exit ${child.exitCode ?? child.signalCode}`);
}

/** The last lines of the run's log file, the client's and the container's output, on one line. */
function logTail(log: string): string {
    try {
        return flatten(readFileSync(log, "utf8").trimEnd().split("\n").slice(-LOG_TAIL).join("\n"));
    } catch (error) {
        return `log unreadable: ${describe(error)}`;
    }
}

/** Phase one: podman created the container (its cidfile exists) and reports it running; pending before both, terminal once the client ended. */
function running(started: Started): Reading<string> {
    const ended = exitOf(started.child);
    if (ended.ok) return failed(`${ended.value} before the container ran; log: ${logTail(started.log)}`);

    if (!existsSync(started.cidfile)) return pending("podman has not created the container yet");

    const state = run("podman", ["inspect", "--format", "{{.State.Running}}", started.container], PROBE_TIMEOUT_MS);
    return parse(state, (output) => (output.stdout === "true" ? "running" : pending("created, not running yet")));
}

// curl's exit when nothing listens yet, and podman exec's when the install has not put curl in place yet: the two
// states a running container legitimately passes through; every other failure is terminal.
const NOT_YET = new Set([7, 127]);

/** The installed page's directory inside the container, the token file in it, and the URL cockpit-ws serves it under. */
const PAGE_DIR = "/usr/share/cockpit/bluetooth";
const TOKEN_FILE = `${PAGE_DIR}/harness-token.txt`;
const TOKEN_URL = `http://127.0.0.1:${PORT}/cockpit/@localhost/bluetooth/harness-token.txt`;
// curl's status on the first line, then the body base64-encoded on the second, so the comparison sees the bytes as
// served; a curl failure is the command's exit (7 and 127 stay pending), an encoder failure is exit 3, terminal
const FETCH_TOKEN = `curl -sS -o /tmp/harness-token.body -w %{http_code} "$1"; status=$?; echo; [ "$status" -eq 0 ] || exit "$status"; base64 -w0 /tmp/harness-token.body || exit 3`;

/**
 * Readiness with identity: the container's token goes into the installed package's directory and cockpit-ws must serve
 * it back from the page's URL, byte for byte. Only the container's own cockpit-ws serving the container's filesystem
 * can; a host cockpit-ws on the same port answers 404 or another body. The one state that is legitimately not there
 * yet is the package's directory (the install still runs); every other failure is terminal, and so is the client's end.
 */
function identity(started: Started): Reading<string> {
    const ended = exitOf(started.child);
    if (ended.ok) return failed(`${ended.value} before the token was served; log: ${logTail(started.log)}`);

    const dir = run("podman", ["exec", started.container, "test", "-d", PAGE_DIR], PROBE_TIMEOUT_MS);
    if (!dir.ok) return dir.status === 1 ? pending("the package has not put its directory in place yet") : dir;

    const write = ["exec", started.container, "sh", "-c", `printf %s "$1" > ${TOKEN_FILE}`, "sh", started.token];
    const written = run("podman", write, PROBE_TIMEOUT_MS);
    if (!written.ok) return written;

    const fetched = run(
        "podman",
        ["exec", started.container, "sh", "-c", FETCH_TOKEN, "sh", TOKEN_URL],
        PROBE_TIMEOUT_MS,
    );
    if (!fetched.ok && fetched.status !== null && NOT_YET.has(fetched.status)) return pending(fetched.error);

    return parse(fetched, (output) => {
        const [code, encoded] = output.stdout.split("\n");
        if (encoded === undefined || encoded === "") return failed(`the token fetch answered ${code} with no body`);

        const expected = Buffer.from(started.token).toString("base64");
        if (code === "200" && encoded === expected) return "matched";

        return pending(`the port answered ${code} with ${encoded === expected ? "the token" : "another body"}`);
    });
}

/** Phase two: curl's HTTP status for the URL inside the container; a connection refused or a curl not installed yet is pending, an ended podman run is terminal. */
function status(started: Started, url: string, bodyPath: string): Reading<string> {
    const ended = exitOf(started.child);
    if (ended.ok) return failed(`${ended.value} before the page answered`);

    const curl = ["exec", started.container, "curl", "-sS", "-o", bodyPath, "-w", "%{http_code}", url];
    const probe = run("podman", curl, PROBE_TIMEOUT_MS);
    if (!probe.ok && probe.status !== null && NOT_YET.has(probe.status)) return pending(probe.error);

    return parse(probe, (output) => output.stdout);
}

function label(container: string): Reading<string> {
    return parse(run("podman", ["exec", container, "cat", "/tmp/manifests.json"], PROBE_TIMEOUT_MS), (output) => {
        const manifests = JSON.parse(output.stdout) as Manifests;
        return manifests.bluetooth?.menu?.index?.label ?? "(no bluetooth manifest)";
    });
}

/** What the stop left: the row's reading (the stop with the client's exit and the absence), and whether the container is gone. */
interface Stopped {
    reading: Reading<string>;
    gone: boolean;
}

/**
 * Ends this run's container, the one path for the normal end and the signal handlers: a client that has not created it
 * yet is told to leave (SIGTERM) and its end awaited once; then `podman stop --time 0 --ignore` in every case; the
 * client's end is awaited once after the stop when it was not awaited before; then podman is asked whether a container
 * by the name is still there. A failed wait or a failed stop is the reading; nothing is tried twice. The caller prints
 * a name still there as a leftover.
 */
async function stop(started: Started): Promise<Stopped> {
    let left: Reading<string> | null = null;
    if (!existsSync(started.cidfile)) {
        started.child.kill("SIGTERM");
        left = await settle(
            () => exitOf(started.child),
            () => true,
            PROBE_TIMEOUT_MS,
            POLL_MS,
        );
    }

    const stopArgs = ["stop", "--time", "0", "--ignore", started.container];
    const stopped = parse(run("podman", stopArgs, PROBE_TIMEOUT_MS), () => "stopped");
    const ended =
        left ??
        (await settle(
            () => exitOf(started.child),
            () => true,
            PROBE_TIMEOUT_MS,
            POLL_MS,
        ));
    const absence = gone(started.container);
    const reading = parse(stopped, (text) =>
        parse(ended, (exit) => parse(absence, (word) => `${text}, ${exit}, ${word}`)),
    );
    return { reading, gone: absence.ok };
}

/** Whether podman still has a container by this name: ok only when `podman container exists` answers no (exit 1). */
function gone(container: string): Reading<string> {
    const exists = run("podman", ["container", "exists", container], PROBE_TIMEOUT_MS);
    if (exists.ok) return failed("the container still exists");

    return exists.status === 1 ? ok("gone") : exists;
}

function describeStop(stopped: Stopped): string {
    return stopped.reading.ok ? stopped.reading.value : stopped.reading.error;
}

// Host networking is the only podman mode on some hosts, and there the container's 127.0.0.1 is the
// host's: a Cockpit already on the port would answer the HTTP probes for a container whose install has not finished.
// Two facts close that: the port is free on the host before the run (else the run fails here, before any container
// exists), and the HTTP rows come only after cockpit-ws served the container's own token out of the container's page
// directory (`identity`), which no service outside the container can do.
/** Whether nothing on the host answers the port: a refused connection is free, an accepted one is in use. */
async function portFree(port: number): Promise<Reading<string>> {
    try {
        const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
        socket.end();
        return failed(`port ${port} in use on the host`);
    } catch (error) {
        const code = (error as { code?: string }).code;
        return code === "ECONNREFUSED" ? ok("free") : failed(`port ${port}: ${describe(error)}`);
    }
}

/** The distros this run covers: all of them, or those HARNESS_PACKAGE_IMAGES names; a name not in the list is a failed reading, so a typo never runs an empty set as a pass. */
function selected(): Reading<Distro[]> {
    const names = DISTROS.map((distro) => distro.name);
    const unknown = IMAGES.filter((name) => !names.includes(name));
    if (unknown.length > 0) {
        return failed(`HARNESS_PACKAGE_IMAGES names ${unknown.join(", ")}; the images are ${names.join(", ")}`);
    }

    if (IMAGES.length === 0) return ok(DISTROS);

    return ok(DISTROS.filter((distro) => IMAGES.includes(distro.name)));
}

/** Removes what an earlier run of this checkout left behind (a SIGKILL, a lost host): one podman command over the label, no ids in between; podman prints what it removed. */
function sweep(): Reading<string> {
    const removal = ["rm", "--force", "--ignore", "--time", "0", "--filter", `label=${LABEL}`];
    return parse(run("podman", removal, PROBE_TIMEOUT_MS), (output) => {
        const removed = output.stdout.split("\n").filter((line) => line !== "").length;
        return removed === 0 ? "none" : `removed ${removed}`;
    });
}

/** The containers this run started and has not seen gone; a signal to this process ends them before the exit. */
const ACTIVE = new Set<Started>();
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

/** One distro's row builder: the row joins the table under the distro's name and its verdict comes back. */
type Row = <T>(name: string, reading: Reading<T>, accept: (value: T) => boolean) => boolean;

/** The page rows of a container whose cockpit-ws runs: the manifests (with the log tail beside a failure), the page, the label; true when all three passed. */
async function pageRows(started: Started, row: Row, rows: Check[], distro: Distro): Promise<boolean> {
    const manifests = await settle(
        () => status(started, MANIFESTS_URL, "/tmp/manifests.json"),
        (code) => code === "200",
        START_TIMEOUT_MS,
        POLL_MS,
    );
    if (!manifests.ok || manifests.value !== "200") {
        rows.push(failedRow(`${distro.name}: container log`, logTail(started.log)));
    }
    if (!row("manifests.json", manifests, (code) => code === "200")) return false;

    if (!row("bluetooth/index.html", status(started, PAGE_URL, "/dev/null"), (code) => code === "200")) return false;

    return row("bluetooth manifest label", label(started.container), (text) => text === "Bluetooth");
}

/**
 * The helper-floor row: the first line src/pairing/agent.py writes under the container's own interpreter, whose
 * version the row's name carries. A tree without the helper gets a skip that reads as one in the table and in the
 * job log, never a pass by silence.
 */
function helperRow(started: Started, row: Row, distro: Distro): void {
    const version = ["exec", started.container, "sh", "-ec", PYINVOKE, "--", PYTHON_VERSION];
    const python = parse(run("podman", version, PROBE_TIMEOUT_MS), (output) => output.stdout);
    const name = `helper starts under ${python.ok ? python.value : "the system python"}`;
    if (!python.ok) {
        row(name, python, () => true);
        return;
    }

    if (!existsSync(join(REPO, HELPER_SOURCE))) {
        const skipped = `skipped: ${HELPER_SOURCE} is not in this tree`;
        console.log(`::notice::${distro.name}: helper-floor row ${skipped}`);
        row(name, ok(skipped), () => true);
        return;
    }

    const [shell, args] = probeCommand(HELPER_IN_CONTAINER, HELPER_WAIT_S);
    const probe = ["exec", started.container, "dbus-run-session", "--", shell, ...args];
    row(name, helperStart(run("podman", probe, PROBE_TIMEOUT_MS)), () => true);
}

/** The distro's rows, up to its first failed step; once podman run was started with this run's name, the container's stop is a row on every path. */
async function probe(distro: Distro, version: string, scratch: string): Promise<Check[]> {
    const artifact = distro.artifact.file(version);
    // the pid and a random suffix make the name this run's own: a container by it is this run's to stop, and no
    // container of an earlier run or of another tool shares it (--replace stays off)
    const container = `cockpit-bluetooth-pkgtest-${distro.artifact.target}-${process.pid}-${randomBytes(4).toString("hex")}`;
    const rows: Check[] = [];
    const row: Row = (name, reading, accept) => {
        const check = verdict(`${distro.name}: ${name}`, reading, accept);
        rows.push(check);
        return check.passed;
    };

    if (!row(`build ${artifact}`, build(distro.artifact.target), () => true)) return rows;

    let started: Started;
    try {
        started = startContainer(distro, container, artifact, scratch);
    } catch (error) {
        rows.push(failedRow(`${distro.name}: container started`, describe(error)));
        return rows;
    }

    ACTIVE.add(started);
    try {
        const up = await settle(
            () => running(started),
            (state) => state === "running",
            START_TIMEOUT_MS,
            POLL_MS,
        );
        if (row("container running", up, (state) => state === "running")) {
            const served = await settle(
                () => identity(started),
                (text) => text === "matched",
                START_TIMEOUT_MS,
                POLL_MS,
            );
            const token = row("cockpit-ws serves this container's token", served, (text) => text === "matched");
            const page = token && (await pageRows(started, row, rows, distro));
            if (page) helperRow(started, row, distro);
        }
    } finally {
        // the pass needs three facts, none of them the client's exit code: the client was still attached when the stop
        // went out (read after one turn of the event loop, which exposed an exit during a synchronous probe in 200 of
        // 200 trials on bun 1.4.4 and 1.4.5: observed, not documented), the stop succeeded, and podman has no container
        // by the name afterwards; a name still there stays in ACTIVE and is printed as a leftover
        await Bun.sleep(0);
        const attached = exitOf(started.child);
        const stopped = await stop(started);
        if (stopped.gone) ACTIVE.delete(started);
        else console.error(`leftover: ${container}`);
        const outcome = attached.ok
            ? failed(`${attached.value} before the stop (${describeStop(stopped)}); log: ${logTail(started.log)}`)
            : stopped.reading;
        row("container stopped", outcome, () => true);
    }

    return rows;
}

async function main(): Promise<number> {
    const scratch = mkdtempSync(join(tmpdir(), "cockpit-bluetooth-pkgtest-"));
    const leave = (): void => rmSync(scratch, { recursive: true, force: true });
    // a signal to this process ends what the run started through the same stop path, then exits with the signal's
    // code, or non-zero naming a container still there; a signal during a synchronous podman command is seen when it
    // returns, or at the pending poll
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.on(signal, async () => {
            for (const started of ACTIVE) {
                const stopped = await stop(started);
                if (stopped.gone) ACTIVE.delete(started);
                else console.error(`leftover: ${started.container}`);
            }
            leave();
            process.exit(ACTIVE.size === 0 ? SIGNAL_EXIT[signal] : 1);
        });
    }

    try {
        const checks: Check[] = [verdict("leftover containers of this checkout", sweep(), () => true)];
        const distros = selected();
        checks.push(
            verdict(
                "images",
                distros,
                () => true,
                (list) => list.map((distro) => distro.name).join(", "),
            ),
        );
        const port = verdict(`port ${PORT} free on the host`, await portFree(Number(PORT)), (text) => text === "free");
        checks.push(port);
        const version = parse(
            run("make", ["-C", REPO, "-s", "print-version"], PROBE_TIMEOUT_MS),
            (output) => output.stdout,
        );
        if (distros.ok && port.passed) {
            for (const distro of distros.value) {
                if (version.ok) checks.push(...(await probe(distro, version.value, scratch)));
                else checks.push(verdict(`${distro.name}: version`, version, () => true));
            }
        }

        report(checks);
        // a container still there after its stop row fails the run whatever the rows said
        return checks.every((check) => check.passed) && ACTIVE.size === 0 ? 0 : 1;
    } finally {
        leave();
    }
}

process.exit(await main());

#!/usr/bin/env bun
/// <reference types="bun" />
// Package install tests: builds the rpm and the deb through packaging.mk's container targets and renders the PKGBUILD
// through its pkgbuild target. Then, per distro, a clean container installs the package beside cockpit-ws,
// cockpit-bridge and cockpit-system, runs cockpit-ws in local-session mode as its main process, serves the bluetooth
// manifest back, and runs the pairing helper once under its own python (helper-start.ts).
//
// Every step is a row of the table, a failed one included, and the first failed step ends its distro; the exit code
// is 1 when any row fails.
//
// Environment: PODMAN_RUN_ARGS and HARNESS_PORT, read by engine.ts for every harness (container/run.mts's header says
// what they mean; a podman on the host's network binds every run's cockpit-ws to the host's port, so each concurrent
// run takes a port of its own); HARNESS_PACKAGE_IMAGES, the distros to run, their names from DISTROS comma-separated
// (default: all of them), so CI can shard them.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    type Attached,
    containerGone,
    logTail,
    problemsOf,
    startCaptured,
    stopContainer,
    tornDownText,
    waitForReady,
} from "../attached";
import { BASE_URL, containerArgs, PORT, ROOT, runLabels } from "../container/engine";
import { describe } from "../describe";
import { portFree, sweep } from "../preflight";
import { type Check, failed, failedRow, ok, parse, pending, type Reading, report, run, verdict } from "../reading";
import { HELPER_SOURCE, helperStart, probeCommand, PYINVOKE, PYTHON_VERSION } from "./helper-start";
import { type Attended, settleAttached } from "./settle-attached";

const IMAGES = (process.env.HARNESS_PACKAGE_IMAGES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
// A container build with its dependency installs.
const BUILD_TIMEOUT_MS = 30 * 60_000;
const PROBE_TIMEOUT_MS = 30_000;
// The package installs, and on Arch the makepkg build, run inside the container before cockpit-ws listens.
const START_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 1_000;
// The helper answers a hello within a second once its bus call fails; the wait covers a slow container.
const HELPER_WAIT_S = 15;
/** The helper inside the container: the repository is mounted at /src. */
const HELPER_IN_CONTAINER = `/src/${HELPER_SOURCE}`;
/** The Arch row's build-and-install script inside the container, `makepkg.sh <PKGBUILD> <tarball> <node tarball>`. */
const MAKEPKG_IN_CONTAINER = "/src/test/harness/packages/makepkg.sh";
const MANIFESTS_URL = `${BASE_URL}/cockpit/@localhost/manifests.json`;
const PAGE_URL = `${BASE_URL}/cockpit/@localhost/bluetooth/index.html`;
// Every container carries engine.ts's labels for this checkout's package runs on this port besides this run's unique
// name, and the next package run on the port removes the labelled containers a killed one left first (preflight.ts);
// one that still listens on the port keeps it until a removal by hand.
const LABELS = runLabels({ kind: "packages", port: PORT });
/** The containers this run started and has not seen gone; a signal to this process ends them before the exit. */
const ACTIVE = new Set<Started>();
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;
// curl's exit when nothing listens yet, and podman exec's when the install has not put curl in place yet: the two
// states a running container legitimately passes through; every other failure is terminal.
const NOT_YET = new Set([7, 127]);
/** The installed page's directory inside the container, the token file in it, and the URL cockpit-ws serves it under. */
const PAGE_DIR = "/usr/share/cockpit/bluetooth";
const TOKEN_FILE = `${PAGE_DIR}/harness-token.txt`;
const TOKEN_URL = `${BASE_URL}/cockpit/@localhost/bluetooth/harness-token.txt`;
// curl's status on the first line, then the body base64-encoded on the second, so the comparison sees the bytes as
// served; a curl failure is the command's exit (7 and 127 stay pending), an encoder failure is exit 3, terminal
const FETCH_TOKEN = `curl -sS -o /tmp/harness-token.body -w %{http_code} "$1"; status=$?; echo; [ "$status" -eq 0 ] || exit "$status"; base64 -w0 /tmp/harness-token.body || exit 3`;

/** A file packaging.mk builds, relative to the repository root: its make target and the path it writes for the Makefile's version. */
interface Artifact {
    target: string;
    file: (version: string) => string;
}

interface Distro {
    name: string;
    image: string;
    artifact: Artifact;
    /** The shell line that installs the package, Cockpit, and the bus the helper probe runs on, inside the container; `artifact` is the file's path there, `version` the Makefile's. */
    install: (artifact: string, version: string) => string;
    cockpitWs: string;
}

interface Manifests {
    bluetooth?: { menu?: { index?: { label?: string } } };
}

// The rpm is built on packaging.mk's RPM_IMAGE, fedora:42, so its file carries fc42 wherever it installs.
const RPM: Artifact = { target: "rpm", file: (version) => `cockpit-bluetooth-${version}-1.fc42.noarch.rpm` };
const DEB: Artifact = { target: "deb", file: (version) => `cockpit-bluetooth_${version}-1_all.deb` };
// The PKGBUILD as the release renders it (update-release.yml runs the same target), with both tarballs' sha256 in it.
const PKGBUILD: Artifact = { target: "pkgbuild", file: () => "packaging/arch/PKGBUILD" };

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
        image: "public.ecr.aws/docker/library/debian:trixie",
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
    {
        // The rendered PKGBUILD with the two release tarballs staged beside it, so makepkg -si builds, checks the sums
        // and installs on local release inputs (makepkg.sh); makepkg -s resolves the depends (cockpit, bluez,
        // python-gobject), and base already holds dbus and curl. The image is the mirror update-release.yml renders
        // .SRCINFO on.
        name: "archlinux:base",
        image: "public.ecr.aws/docker/library/archlinux:base",
        artifact: PKGBUILD,
        install: (artifact, version) =>
            `sh ${MAKEPKG_IN_CONTAINER} ${artifact} /src/cockpit-bluetooth-${version}.tar.xz /src/cockpit-bluetooth-node-${version}.tar.xz`,
        cockpitWs: "/usr/lib/cockpit/cockpit-ws",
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
        execFileSync("make", ["-C", ROOT, target], { stdio: "inherit", timeout: BUILD_TIMEOUT_MS });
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
    child: Attached;
    cidfile: string;
    log: string;
    /** Fresh per container: written into its page directory once the package is there, served back only by its cockpit-ws. */
    token: string;
}

// On the normal path and on SIGINT or SIGTERM delivered to the harness's process group (Ctrl+C, a CI cancel), every
// container this harness started is gone before the harness exits, or the harness exits non-zero naming the leftover.
// A parent-only signal, SIGKILL of the harness, and the build containers make runs are out of scope; what a SIGKILL
// leaves carries the labels, and the next package run on the port sweeps it unless it still listens on the port,
// which it then keeps until a removal by hand.

/** Starts the container attached, with --rm: podman removes it when it ends, however it ends; `install` runs first, then cockpit-ws; the cidfile appears once podman created it; both output streams go to the run's log file. */
function startContainer(distro: Distro, container: string, install: string, scratch: string): Started {
    // cockpit-ws is the container's main process, so stopping the container ends it and no exec session lingers
    const main = `${install} && exec ${distro.cockpitWs} --no-tls --local-session=cockpit-bridge --port ${PORT}`;
    const cidfile = join(scratch, `${container}.cid`);
    const log = join(scratch, `${container}.log`);
    const args = ["run", ...containerArgs({ name: container, cidfile, labels: LABELS.labels })];
    args.push("-e", "DEBIAN_FRONTEND=noninteractive", "-v", `${ROOT}:/src:ro`, distro.image, "sh", "-c", main);
    const child = startCaptured(["podman", ...args], log);

    return { container, child, cidfile, log, token: randomBytes(16).toString("hex") };
}

/** The first row after the start: the port answers HTTP 200 for the manifests before the deadline, whoever answers; the client's end first is the failure, with the log's tail beside it. */
async function answered(started: Started): Promise<Reading<string>> {
    try {
        await waitForReady({ url: MANIFESTS_URL, client: started.child, clientName: "podman run", timeoutMs: START_TIMEOUT_MS });
    } catch (error) {
        const reason = error instanceof Error ? error.message : describe(error);
        return failed(`${reason}; log: ${logTail(started.log)}`);
    }

    return ok("200");
}

/** The poll's subject for a row of `started`: its client, log, and what the readings wait for, under the start deadline and pace. */
function attended(started: Started, before: string): Attended {
    return { client: started.child, clientName: "podman run", log: started.log, before, timeoutMs: START_TIMEOUT_MS, intervalMs: POLL_MS };
}

/**
 * Readiness with identity: the container's token goes into the installed package's directory and cockpit-ws must serve
 * it back from the page's URL, byte for byte. Only the container's own cockpit-ws serving the container's filesystem
 * can; a host cockpit-ws on the same port answers 404 or another body. The one state that is legitimately not there
 * yet is the package's directory (the install still runs); every other failure is terminal.
 */
function identity(started: Started): Reading<string> {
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

/** curl's HTTP status for the URL inside the container; a connection refused or a curl not installed yet is pending. */
function status(started: Started, url: string, bodyPath: string): Reading<string> {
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

/**
 * Ends this run's container through the shared teardown and judges its facts with the shared rule (attached.ts:
 * the client attached and the container running when the stop went out, the stop done, the client's exit seen by
 * the deadline, no container by the id, or else by the name, afterwards), and keeps the books: one the engine said is
 * absent leaves ACTIVE, any other is named as a leftover for the next run's sweep. The row's reading: the one line
 * of a clean end, or every problem with the log's tail beside them.
 */
async function stop(started: Started): Promise<Reading<string>> {
    const { container: name, child: client, cidfile } = started;
    const teardown = { engine: "podman", name, client, cidfile, run, timeoutMs: PROBE_TIMEOUT_MS };
    const torn = await stopContainer(teardown);
    if (containerGone(torn)) ACTIVE.delete(started);
    else console.error(`leftover: ${started.container}`);

    const problems = problemsOf(teardown, torn);
    if (problems.length === 0) return ok(tornDownText("podman", torn));

    return failed(`${problems.join("; ")}; log: ${logTail(started.log)}`);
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

/** One distro's row builder: the row joins the table under the distro's name and its verdict comes back. */
type Row = <T>(name: string, reading: Reading<T>, accept: (value: T) => boolean) => boolean;

/** The page rows of a container whose cockpit-ws runs: the manifests (with the log tail beside a failure), the page, the label; true when all three passed. */
async function pageRows(started: Started, row: Row, rows: Check[], distro: Distro): Promise<boolean> {
    const manifests = await settleAttached(
        attended(started, "the page answered"),
        () => status(started, MANIFESTS_URL, "/tmp/manifests.json"),
        (code) => code === "200",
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

    if (!existsSync(join(ROOT, HELPER_SOURCE))) {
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
        started = startContainer(distro, container, distro.install(`/src/${artifact}`, version), scratch);
    } catch (error) {
        rows.push(failedRow(`${distro.name}: container started`, describe(error)));
        return rows;
    }

    ACTIVE.add(started);
    try {
        if (row("port answers HTTP 200", await answered(started), () => true)) {
            const served = await settleAttached(attended(started, "the token was served"), () => identity(started), (text) => text === "matched");
            const token = row("cockpit-ws serves this container's token", served, (text) => text === "matched");
            const page = token && (await pageRows(started, row, rows, distro));
            if (page) helperRow(started, row, distro);
        }
    } finally {
        row("container stopped", await stop(started), () => true);
    }

    return rows;
}

// Host networking is the only podman mode on some hosts, and there the container's 127.0.0.1 is the host's: a Cockpit
// already on the port would answer the HTTP probes for a container whose install has not finished. Two facts close
// that: the port is free on the host before the run (else the run fails on its first row, before any sweep or any
// container), and the rows after `identity` come only once cockpit-ws served the container's own token out of the
// container's page directory, which no service outside the container can do.
async function main(): Promise<number> {
    const scratch = mkdtempSync(join(tmpdir(), "cockpit-bluetooth-pkgtest-"));
    const leave = (): void => rmSync(scratch, { recursive: true, force: true });
    // a signal to this process ends what the run started through the same stop path, then exits with the signal's
    // code, or non-zero naming a container still there; a signal during a synchronous podman command is seen when it
    // returns, or at the pending poll
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.on(signal, async () => {
            for (const started of ACTIVE) await stop(started);
            leave();
            process.exit(ACTIVE.size === 0 ? SIGNAL_EXIT[signal] : 1);
        });
    }

    try {
        // a held port is an unidentified listener's: nothing is swept and nothing starts
        const port = verdict(`port ${PORT} free on the host`, await portFree(PORT, "podman"), (text) => text === "free");
        const checks: Check[] = [port];
        if (port.passed) {
            const swept = sweep("podman", LABELS, run, PROBE_TIMEOUT_MS);
            checks.push(verdict(`leftover package-test containers on port ${PORT}`, swept, () => true));
        }
        const distros = selected();
        checks.push(
            verdict(
                "images",
                distros,
                () => true,
                (list) => list.map((distro) => distro.name).join(", "),
            ),
        );
        const version = parse(
            run("make", ["-C", ROOT, "-s", "print-version"], PROBE_TIMEOUT_MS),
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

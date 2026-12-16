#!/usr/bin/env bun
/// <reference types="bun" />
// The real-BlueZ host tier for a GitHub ubuntu runner: two btvirt controllers on the runner's own bluetoothd, the
// facts the page relies on asserted over D-Bus with busctl. One bluetoothctl session holds the discovery for the whole
// scan, because BlueZ stops a discovery when the D-Bus client that started it disconnects; the client's text is
// diagnostic only. Needs passwordless sudo. A kernel built without Bluetooth skips the run with a visible row; a kernel
// with Bluetooth that cannot load hci_vhci fails it. Under --keep a passing run leaves btvirt up for the contract
// recorder (test/contract) and names the kept controllers and hci1's address as step outputs.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
    type Check,
    failed,
    failedRow,
    ok,
    parse,
    pending,
    type Reading,
    report,
    run,
    settle,
    verdict,
} from "../reading";
import { inventoryOf } from "../busctl";
import { type Exit, expectedShutdown, ScanClient, sessionVerdict, showExit } from "./session";

const KEEP_FLAG = "--keep";
const CONTROLLERS = 2;
const HCI0 = "/org/bluez/hci0";
const HCI1 = "/org/bluez/hci1";
const ADAPTER = "org.bluez.Adapter1";
// apt-get's bound; every other command gets the short one.
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const COMMAND_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 30_000;
const SCAN_TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;
const PROC_CONFIG = "/proc/config.gz";
// GitHub runs standard ubuntu-latest jobs on Azure or AWS (its "Cloud hosts used by GitHub-hosted runners" page), and
// the Ubuntu 26.04 image's AWS kernel has no Bluetooth: read on 2026-12-16, 7.0.0-1021-aws says "# CONFIG_BT is not set"
// where 7.0.0-1024-azure says CONFIG_BT=m and CONFIG_BT_HCIVHCI=m.
const BLUETOOTH_BUILT = /^CONFIG_BT=[ym]$/;
const NO_BLUETOOTH_KERNEL = "skipped: runner kernel without Bluetooth (AWS-backed runner)";
const BLUETOOTH_ABSENT = "CONFIG_BT absent from the kernel config";

/** A step output for the GitHub Actions step running this script; nothing happens outside one. */
function stepOutput(name: string, value: string): void {
    const file = process.env.GITHUB_OUTPUT;
    if (file !== undefined) appendFileSync(file, `${name}=${value}\n`);
}

function sudo(args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Reading<string> {
    return parse(run("sudo", args, timeoutMs), (output) => output.stdout);
}

/** The running kernel's build config: Ubuntu installs it beside the kernel in /boot; /proc/config.gz is the kernel's own copy. */
function kernelConfig(): Reading<string> {
    const release = parse(run("uname", ["-r"], COMMAND_TIMEOUT_MS), (output) => output.stdout);
    if (!release.ok) return release;

    const boot = `/boot/config-${release.value}`;
    if (existsSync(boot)) return parse(ok(boot), (path) => readFileSync(path, "utf8"));

    if (existsSync(PROC_CONFIG))
        return parse(ok(PROC_CONFIG), (path) => gunzipSync(readFileSync(path)).toString("utf8"));

    return failed(`no kernel config at ${boot} or ${PROC_CONFIG}`);
}

/** The kernel config's own line for Bluetooth, `CONFIG_BT=y`, `CONFIG_BT=m` or `# CONFIG_BT is not set`; kconfig omits a symbol whose dependencies are unmet, so no line is Bluetooth off as well. */
function bluetoothConfigLine(): Reading<string> {
    return parse(
        kernelConfig(),
        (config) => config.split("\n").find((entry) => /^(# )?CONFIG_BT[= ]/.test(entry)) ?? BLUETOOTH_ABSENT,
    );
}

function bluezOwned(): Reading<boolean> {
    const call = ["--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus"];
    call.push("NameHasOwner", "s", "org.bluez");
    return parse(run("busctl", call, COMMAND_TIMEOUT_MS), (output) => {
        const answer = (JSON.parse(output.stdout) as { data: [unknown] }).data[0];
        if (typeof answer !== "boolean") throw new TypeError(`NameHasOwner answered ${JSON.stringify(answer)}`);

        return answer;
    });
}

function controllers(): Reading<number> {
    return parse(
        run("bluetoothctl", ["list"], COMMAND_TIMEOUT_MS),
        (output) => output.stdout.split("\n").filter((line) => line.startsWith("Controller ")).length,
    );
}

function property(path: string, name: string): Reading<string> {
    return sudo(["busctl", "get-property", "org.bluez", path, ADAPTER, name]);
}

function address(path: string): Reading<string> {
    return parse(property(path, "Address"), (value) => value.replace(/^s "(.*)"$/, "$1"));
}

/** Addresses of the devices hci0 knows. */
function knownToHci0(): Reading<string[]> {
    const call = ["busctl", "--json=short", "call", "org.bluez", "/", "org.freedesktop.DBus.ObjectManager"];
    call.push("GetManagedObjects");
    return parse(sudo(call), (json) => {
        const objects = inventoryOf(json);
        return Object.entries(objects)
            .filter(([path, interfaces]) => path.startsWith(`${HCI0}/dev_`) && "org.bluez.Device1" in interfaces)
            .map(([, interfaces]) => String(interfaces["org.bluez.Device1"]?.Address?.data));
    });
}

/** hci0 forgets the device at `target`, through hci0's own RemoveDevice. */
function forget(target: string): Reading<string> {
    const device = `${HCI0}/dev_${target.replaceAll(":", "_")}`;
    return parse(sudo(["busctl", "call", "org.bluez", HCI0, ADAPTER, "RemoveDevice", "o", device]), () => "removed");
}

/** What the scan step found: its rows, and hci1's address once every row passed, else "". */
interface Scan {
    rows: Check[];
    peer: string;
}

/** A subprocess's exit once Bun has seen it; pending while it still runs. */
function exitOf(child: Bun.Subprocess): Reading<Exit> {
    if (child.exitCode === null && child.signalCode === null) return pending("still running");

    return ok({ code: child.exitCode, signal: child.signalCode });
}

async function awaitBluez(): Promise<Check> {
    const owned = await settle(bluezOwned, (value) => value, SETTLE_TIMEOUT_MS, POLL_MS);
    return verdict("bluetoothd owns org.bluez", owned, (value) => value);
}

async function awaitControllers(): Promise<Check> {
    const count = await settle(controllers, (value) => value >= CONTROLLERS, SETTLE_TIMEOUT_MS, POLL_MS);
    return verdict(`bluetoothctl lists ${CONTROLLERS} controllers`, count, (value) => value >= CONTROLLERS);
}

/** A boolean adapter property read back until it shows `expected`; the row carries what busctl printed. */
async function awaitProperty(path: string, name: string, expected: boolean): Promise<Check> {
    const wanted = `b ${expected}`;
    const read = await settle(
        () => property(path, name),
        (value) => value === wanted,
        SETTLE_TIMEOUT_MS,
        POLL_MS,
    );
    return verdict(`${path} ${name} is ${expected}`, read, (value) => value === wanted);
}

/** Sets a boolean adapter property to true and reads it back. */
async function assertProperty(path: string, name: string): Promise<Check> {
    const set = sudo(["busctl", "set-property", "org.bluez", path, ADAPTER, name, "b", "true"]);
    if (!set.ok) return verdict(`${path} ${name} is true`, set, () => false);

    return awaitProperty(path, name, true);
}

/** bluetoothctl keeps the D-Bus connection that owns hci0's discovery open until stopScan. */
async function startScan(hci0Address: string): Promise<ScanClient> {
    const client = new ScanClient(["sudo", "bluetoothctl"]);
    await client.tell(`select ${hci0Address}`);
    await client.tell("scan on");
    return client;
}

/** Closes the session with `scan off` and `quit`; session.ts owns the rule its row follows. */
async function stopScan(client: ScanClient): Promise<Check> {
    const aliveAtStop = client.alive;
    await client.tell("scan off");
    const stopped = await awaitProperty(HCI0, "Discovering", false);
    await client.tell("quit");
    await client.close();
    const exit = await settle(
        () => client.exit(),
        () => true,
        COMMAND_TIMEOUT_MS,
        POLL_MS,
    );
    if (!exit.ok) sudo(["kill", String(client.pid)]);

    const closed = sessionVerdict("bluetoothctl scan session closed", {
        aliveAtStop,
        writeError: client.writeError,
        exit,
        tail: client.tail,
    });
    return stopped.passed ? closed : failedRow(closed.name, `${stopped.result}; ${closed.result}`);
}

/** A scan on hci0 finds hci1: hci0 forgets a remembered peer first, so a fresh discovery is what brings it back; hci1's address rides along for a recorder that follows. */
async function assertScanSeesHci1(): Promise<Scan> {
    const hci0 = address(HCI0);
    if (!hci0.ok) return { rows: [verdict("hci0 address", hci0, () => true)], peer: "" };

    const hci1 = address(HCI1);
    if (!hci1.ok) return { rows: [verdict("hci1 address", hci1, () => true)], peer: "" };

    const target = hci1.value;
    const list = (value: string[]): string => value.join(", ") || "(nothing)";
    const rows: Check[] = [];
    let known = knownToHci0();
    if (known.ok && known.value.includes(target)) {
        const forgotten = verdict(`hci0 forgets hci1 (${target})`, forget(target), () => true);
        rows.push(forgotten);
        if (!forgotten.passed) return { rows, peer: "" };

        known = knownToHci0();
    }

    const absent = verdict("hci1 absent from hci0 before the scan", known, (value) => !value.includes(target), list);
    rows.push(absent);
    if (!absent.passed) return { rows, peer: "" };

    const client = await startScan(hci0.value);
    const discovering = await awaitProperty(HCI0, "Discovering", true);
    rows.push(discovering);
    if (discovering.passed) {
        const seen = await settle(knownToHci0, (value) => value.includes(target), SCAN_TIMEOUT_MS, POLL_MS);
        rows.push(verdict(`scan on hci0 sees hci1 (${target})`, seen, (value) => value.includes(target), list));
    }

    rows.push(await stopScan(client));
    return { rows, peer: rows.every((row) => row.passed) ? target : "" };
}

function startBtvirt(): Bun.Subprocess {
    const btvirt = Bun.spawn(["sudo", "btvirt", `-l${CONTROLLERS}`], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
    });
    btvirt.unref();
    return btvirt;
}

/** sudo relays SIGTERM to btvirt, so the child goes with its PID; the row passes only on the expected shutdown (exit 0 from btvirt's handler, or the signal itself), with the exit in its text. */
async function stopBtvirt(btvirt: Bun.Subprocess): Promise<Check> {
    const kill = sudo(["kill", String(btvirt.pid)]);
    if (!kill.ok) return verdict("btvirt stopped", kill, () => false);

    const exit = await settle(
        () => exitOf(btvirt),
        () => true,
        COMMAND_TIMEOUT_MS,
        POLL_MS,
    );
    return verdict("btvirt stopped", exit, expectedShutdown, showExit);
}

/** The runner's preparation, each step gated on the one before; a failed step ends the run with its row. */
function prepare(): Check[] {
    const steps: [string, string[], number][] = [
        ["apt-get update", ["apt-get", "update", "--error-on=any"], INSTALL_TIMEOUT_MS],
        [
            "apt-get install bluez bluez-test-tools",
            ["apt-get", "install", "-y", "bluez", "bluez-test-tools"],
            INSTALL_TIMEOUT_MS,
        ],
        ["modprobe hci_vhci", ["modprobe", "hci_vhci"], COMMAND_TIMEOUT_MS],
        ["systemctl start bluetooth", ["systemctl", "start", "bluetooth"], COMMAND_TIMEOUT_MS],
    ];
    const rows: Check[] = [];
    for (const [name, args, timeoutMs] of steps) {
        const row = verdict(
            name,
            sudo(args, timeoutMs),
            () => true,
            () => "ok",
        );
        rows.push(row);
        if (!row.passed) break;
    }

    return rows;
}

/** The steps on the virtual controllers, in order; each gated on every row before it. btvirt is stopped whatever happens, except under `keep` once the whole list passed with hci1's address in hand: then it stays up for the recorder. */
async function exercise(keep: boolean): Promise<Scan> {
    const btvirt = startBtvirt();
    let peer = "";
    const steps: (() => Promise<Check | Check[]>)[] = [
        awaitControllers,
        async () =>
            verdict(
                "systemctl restart bluetooth",
                sudo(["systemctl", "restart", "bluetooth"]),
                () => true,
                () => "ok",
            ),
        awaitBluez,
        awaitControllers,
        () => assertProperty(HCI0, "Powered"),
        () => assertProperty(HCI1, "Powered"),
        () => assertProperty(HCI0, "Discoverable"),
        () => assertProperty(HCI1, "Discoverable"),
        async () => {
            const scan = await assertScanSeesHci1();
            peer = scan.peer;
            return scan.rows;
        },
    ];
    const rows: Check[] = [];
    let completed = false;
    try {
        for (const step of steps) {
            const result = await step();
            rows.push(...(Array.isArray(result) ? result : [result]));
            if (!rows.every((row) => row.passed)) break;
        }
        completed = true;
    } finally {
        // a loop that threw, or stopped on a failed row, never keeps btvirt; nor does one that passed without the address
        if (keep && completed && peer !== "" && rows.every((row) => row.passed)) {
            rows.push(verdict("btvirt kept for the recorder", ok(`pid ${btvirt.pid}, hci1 ${peer}`), () => true));
        } else {
            peer = "";
            rows.push(await stopBtvirt(btvirt));
            if (keep && completed && rows.every((row) => row.passed)) {
                rows.push(failedRow("btvirt kept for the recorder", "hci1's address was not read"));
            }
        }
    }

    return { rows, peer };
}

async function main(): Promise<number> {
    const keep = process.argv.includes(KEEP_FLAG);
    const bluetooth = bluetoothConfigLine();
    if (bluetooth.ok && !BLUETOOTH_BUILT.test(bluetooth.value)) {
        const skipped = `${NO_BLUETOOTH_KERNEL}: ${bluetooth.value}`;
        console.log(`::notice::${skipped}`);
        report([verdict("kernel CONFIG_BT", ok(skipped), () => true)]);
        if (keep) stepOutput("btvirt", "skipped");
        return 0;
    }

    // an unreadable config decides nothing: modprobe below is the hard check either way
    const checks: Check[] = bluetooth.ok ? [verdict("kernel CONFIG_BT", bluetooth, () => true)] : [];
    if (!bluetooth.ok) console.log(`::warning::${bluetooth.error}`);

    checks.push(...prepare());
    const modprobe = checks.find((check) => check.name === "modprobe hci_vhci");
    if (modprobe && !modprobe.passed) {
        console.log(
            `::error::hci_vhci is not loadable on this runner kernel, so the host BlueZ tier cannot run: ${modprobe.result}`,
        );
    }

    if (checks.every((check) => check.passed)) checks.push(await awaitBluez());

    const exercised = checks.every((check) => check.passed) ? await exercise(keep) : { rows: [], peer: "" };
    checks.push(...exercised.rows);

    report(checks);
    const passed = checks.every((check) => check.passed);
    if (keep && passed) {
        stepOutput("btvirt", "kept");
        stepOutput("peer-address", exercised.peer);
    }

    return passed ? 0 : 1;
}

process.exit(await main());

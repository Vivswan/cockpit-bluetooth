// The developer session end to end, which no unit test sees: scripts/dev.mts started here on two ports the OS hands
// out, its panel pressed through a real browser in four of its groups (a device slider, a fault, an incoming request,
// a page state) and its one held row read, the Cockpit page behind the session's login read back after each press,
// and the panel's mock log pane read for the AddBattery and FailNext calls and the agent's reply.
//
// One session per worker: a fixture starts it for the first test that uses it and stops it after the last, whatever
// the tests did; serial, so a failure skips the rest.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Locator, Page } from "@playwright/test";

import { runLabels } from "../harness/container/engine";
import { freePorts } from "../harness/ports";
import { answerHere, deviceRow, devicePath, expect, lane, logIn, pageFrame, pairingDialog, test as base, toggleOf } from "./fixtures";

const ROOT = join(import.meta.dirname, "..", "..");
const LOGIN = { user: "demo", password: "bluetooth-demo" };
const START_TIMEOUT_MS = 300_000;
const STOP_TIMEOUT_MS = 40_000;
const KEYBOARD = "00:11:22:33:44:01";

/** The session's two ports: Cockpit's, which its container publishes and labels, and the panel's. */
interface Ports {
    readonly cockpit: number;
    readonly panel: number;
}

/** A session's child from its spawn: its lines as they come, its panel's announcement, and its exit. */
interface Session {
    readonly child: ChildProcess;
    readonly lines: string[];
    readonly announced: Promise<void>;
    readonly exited: Promise<number | null>;
}

/** Spawns `argv` with the session's ports in its environment and follows its output. */
function spawnSession(argv: readonly [string, ...string[]], ports: Ports): Session {
    const [command, ...args] = argv;
    const env = { ...process.env, HARNESS_PORT: String(ports.cockpit), PANEL_PORT: String(ports.panel) };
    const child = spawn(command, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    const lines: string[] = [];
    const announced = Promise.withResolvers<void>();
    for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on("line", (line) => {
            lines.push(line);
            if (line.startsWith("dev: panel ")) announced.resolve();
        });
    }

    return { child, lines, announced: announced.promise, exited: once(child, "exit").then(([code]) => code as number | null) };
}

/** The first of `racers` to settle, or `late` after `ms`; the timer holds nothing open and ends with the race. */
async function within<T, L>(ms: number, late: L, ...racers: Promise<T>[]): Promise<T | L> {
    const timer = new AbortController();
    try {
        return await Promise.race([...racers, sleep(ms, late, { signal: timer.signal, ref: false })]);
    } finally {
        timer.abort();
    }
}

/** SIGINT to the session, and its exit code: null when the signal ended it or it outlived the stop timeout. */
function stop(session: Session): Promise<number | null> {
    session.child.kill("SIGINT");

    return within(STOP_TIMEOUT_MS, null, session.exited);
}

/**
 * Waits for the session to announce its panel. One that exits first or stays silent past `timeoutMs` is stopped the
 * way a finished one is, and the start fails with its lines.
 */
async function announced(session: Session, timeoutMs: number): Promise<void> {
    const outcome = await within(
        timeoutMs,
        `did not announce its panel within ${timeoutMs / 1000} s`,
        session.announced.then(() => "announced"),
        session.exited.then((code) => `exited with ${code} before announcing its panel`),
    );
    if (outcome === "announced") return;

    await stop(session);
    throw new Error(`the session ${outcome}:\n${session.lines.join("\n")}`);
}

/** The dev containers of the harness port the engine still has, by the harness's run label every run of `bun run dev` sets for this checkout and port: "<id> <state>" per line. */
function devContainers(cockpitPort: number): string {
    const engine = process.env.HARNESS_ENGINE ?? "podman";

    return execFileSync(engine, ["ps", "--all", "--filter", runLabels({ kind: "dev", port: cockpitPort }).filter, "--format", "{{.ID}} {{.State}}"], { encoding: "utf8" }).trim();
}

/** The panel's row whose button carries exactly this label. */
function panelRow(panel: Page, label: string): Locator {
    return panel.locator(".row").filter({ has: panel.getByRole("button", { name: label, exact: true }) }).first();
}

/** The session a worker's tests share: its process, its ports, and the browser page on its panel. */
interface Dev {
    readonly session: Session;
    readonly ports: Ports;
    readonly panel: Page;
}

const test = base.extend<Record<never, never>, { dev: Dev }>({
    // one session per worker: started before the first test that uses it, stopped after the last whatever the tests did
    dev: [
        async ({ sharedContext, sharedPage }, use) => {
            const [cockpit, panel] = freePorts();
            const ports = { cockpit, panel };
            const session = spawnSession([process.execPath, join(ROOT, "scripts", "dev.mts")], ports);
            // the image is the runner's, built moments ago under the same tag, so the start is the container's and the
            // page's build
            await announced(session, START_TIMEOUT_MS);
            // from here the session is stopped whatever happens: a browser step that fails, a test, the last test's end
            try {
                const panelPage = await sharedContext.newPage();
                await panelPage.goto(`http://127.0.0.1:${panel}/`);
                await expect(panelPage.locator(".row").first()).toBeVisible({ timeout: 30_000 });
                await logIn(sharedPage, LOGIN, { origin: `http://127.0.0.1:${cockpit}`, administrative: false });
                await sharedPage.goto(`http://127.0.0.1:${cockpit}/bluetooth`);
                await expect(pageFrame(sharedPage).getByRole("heading", { name: "Bluetooth", exact: true })).toBeVisible({ timeout: 30_000 });

                await use({ session, ports, panel: panelPage });
            } finally {
                // SIGINT, a clean exit, and the label query that found the container running (a test row) finds nothing
                const code = await stop(session);
                expect(code, `the session's exit after SIGINT; its lines:\n${session.lines.join("\n")}`).toBe(0);
                expect(devContainers(cockpit)).toBe("");
            }
        },
        { scope: "worker", timeout: START_TIMEOUT_MS + STOP_TIMEOUT_MS + 60_000 },
    ],
});

test.describe.configure({ mode: "serial" });
// the VM lane (test/harness/nixos-vm) runs every spec file against real bluetoothd on a server: no podman there, and the
// session's fake is what this file drives, so the whole file skips and the fixture never starts a session
test.skip(() => lane.real, "drives the fake BlueZ through the developer session, which the VM lane has not");

test("a start that times out stops the session it spawned", async () => {
    // in the dev script's place, a child that prints nothing and waits for a signal
    const [cockpit, panel] = freePorts();
    const silent = spawnSession([process.execPath, "-e", "setInterval(() => {}, 1000)"], { cockpit, panel });

    await expect(announced(silent, 500)).rejects.toThrow("did not announce its panel within 0.5 s");

    expect([silent.child.exitCode, silent.child.signalCode]).toEqual([null, "SIGINT"]);
});

test("the session announces its two URLs, and the panel holds one row: the restart into the user running now, disabled", async ({ dev, sessionUser }) => {
    expect(dev.session.lines.filter((line) => line.startsWith("dev: Cockpit") || line.startsWith("dev: panel"))).toEqual([
        `dev: Cockpit  http://localhost:${dev.ports.cockpit}/bluetooth  (log in as demo / bluetooth-demo)`,
        `dev: panel    http://localhost:${dev.ports.panel}/`,
    ]);
    // the session inherits the runner's HARNESS_USER, so that user's restart row is the one held
    const held = panelRow(dev.panel, sessionUser === "root" ? "Restart as administrator" : "Restart as limited: no administrative access");
    await expect(held.getByRole("button")).toBeDisabled();
    await expect(held.locator("small")).toHaveText("the session running now");
    await expect(dev.panel.locator(".row small")).toHaveText(["the session running now"]);
});

test("the session's container carries the run label while it runs", ({ dev }) => {
    expect(dev.session.child.exitCode).toBeNull();
    expect(devContainers(dev.ports.cockpit)).toMatch(/ running$/);
});

test("a battery slider filled sends AddBattery, and the page shows the reading", async ({ dev, page }) => {
    await dev.panel.getByLabel("Battery %, Example Keyboard", { exact: true }).fill("42");

    await expect(dev.panel.locator("#mock")).toContainText(`AddBattery "${devicePath(KEYBOARD)}" 42 ""`);
    await expect(deviceRow(page, KEYBOARD).getByTestId("device-battery")).toHaveText("42%");
});

test("a fault armed for the device's next Connect reaches the page's alert", async ({ dev, page }) => {
    const row = panelRow(dev.panel, "Fail the device's next");
    // the row's picks by the name each carries (the route reads the same names); their labels wrap them, so a label's text carries the options too
    await row.locator('select[name="operation"]').selectOption("Connect");
    await row.locator('select[name="error"]').selectOption("org.bluez.Error.NotReady");
    await row.getByRole("button", { name: "Fail the device's next", exact: true }).click();
    await expect(dev.panel.locator("#mock")).toContainText(`FailNext "${devicePath(KEYBOARD)}" "Connect" "org.bluez.Error.NotReady"`);
    // a paired device's main action is Connect
    await panelRow(dev.panel, "Mark paired").getByRole("button").click();
    await expect(deviceRow(page, KEYBOARD)).toHaveAttribute("data-paired", "true");

    await deviceRow(page, KEYBOARD).locator('[data-action="connect"]').click();

    await expect(pageFrame(page).getByTestId("action-alert")).toContainText("Turn Bluetooth on first.");
});

test("an incoming request reaches the page once it answers pairing requests, and the panel says whose agent is default", async ({ dev, page }) => {
    await expect(dev.panel.locator("small.agent")).toContainText("no default agent");
    await pageFrame(page).getByRole("button", { name: /^Adapter settings/ }).click();
    await toggleOf(answerHere(page)).click();
    await expect(answerHere(page)).toBeChecked();
    await expect(dev.panel.locator("small.agent")).toContainText("default agent /org/cockpit/bluetooth/agent");

    await panelRow(dev.panel, "Allow pairing").getByRole("button").click();

    const prompt = pairingDialog(page, "authorize");
    await expect(prompt).toContainText("Allow pairing with Example Keyboard?");
    await prompt.locator('[data-action="confirm"]').click();
    await expect(dev.panel.locator("#mock")).toContainText('"LastAgentReply": "RequestAuthorization:ok"');
});

test("a page state row puts the page into the state and the way back brings it to ready", async ({ dev, page }) => {
    const frame = pageFrame(page);
    await panelRow(dev.panel, "Service stopped: org.bluez leaves the bus, the unit stays installed").getByRole("button").click();
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");
    await expect(frame.getByText("Bluetooth service is stopped")).toBeVisible();

    await panelRow(dev.panel, "Ready again: installed, org.bluez back, the unit running, radio on").getByRole("button").click();
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
});

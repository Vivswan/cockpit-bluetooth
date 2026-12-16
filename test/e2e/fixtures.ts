// cockpit-ws --local-session serves one browser session per container start, so a spec's tests share one page in
// order. Each spec declares `test.describe.configure({ mode: "serial" })` itself: a failure then skips the rest of
// that spec, whose page may be left in any state (Playwright restarts the worker after a failure).
import { execFileSync } from "node:child_process";
import AxeBuilder from "@axe-core/playwright";
import {
    type BrowserContext,
    test as base,
    expect,
    type FrameLocator,
    type Locator,
    type Page,
} from "@playwright/test";

import { parseSessionUser, type SessionUser } from "../harness/container/session-user";
import { rfkillBits, setRfkill, switchDirectory } from "../harness/container/sysfs";
import { laneOf, type Login } from "../harness/nixos-vm/knobs";

// Cockpit names each page frame cockpit1:<host>/<package>; the shell keeps other frames mounted beside it.
const FRAME_NAME = "cockpit1:localhost/bluetooth";
const PAGE_FRAME = `iframe[name="${FRAME_NAME}"]`;

const BLUEZ_NAME = "org.bluez";
const SYSTEMD_NAME = "org.freedesktop.systemd1";
const BLUEZ_MOCK_IFACE = "org.bluez.Mock";
const DBUSMOCK_IFACE = "org.freedesktop.DBus.Mock";
/** The fake unit's object and interface, for the specs that read it back. */
export const UNIT_PATH = "/org/freedesktop/systemd1/unit/bluetooth_service";
export const UNIT_IFACE = "org.freedesktop.systemd1.Unit";
// The template's own helpers (AddAdapter, AddDevice, ...) sit on /; test/fake-bluez's files put theirs (AddFixtureSet,
// FailNext, ...) on /org/bluez.
const HARNESS_PATH = "/org/bluez";

/** Calls into one fake on the harness container's system bus: busctl against its well-known name. */
interface Mock {
    call(path: string, iface: string, method: string, signature: string, ...args: string[]): string;
    /** One property as busctl prints it, such as `b true`, `u 300` or `s "Test box"`; throws when the object lacks it. */
    property(path: string, iface: string, name: string): string;
}

/** The fake BlueZ, which can also give up its bus name to show the page a stopped daemon, and take it back. */
export interface BluezMock extends Mock {
    /** A method test/fake-bluez's files add on org.bluez.Mock at /org/bluez. */
    harness(method: string, signature: string, ...args: string[]): string;
    releaseName(): void;
    claimName(): void;
}

/** The adapter's rfkill switch as the page reads it from sysfs; `set` writes both bits as the kernel prints them. */
interface Rfkill {
    set(state: { readonly soft: boolean; readonly hard: boolean }): void;
    read(): { readonly soft: boolean; readonly hard: boolean };
}

/** The per-test fixtures: the two fakes, the rfkill switch, and who the Cockpit session under test runs as. */
interface TestFixtures {
    mock: BluezMock;
    systemd: Mock;
    rfkill: Rfkill;
    sessionUser: SessionUser;
}

interface WorkerFixtures {
    sharedContext: BrowserContext;
    sharedPage: Page;
}

/** The variables run.mts exports: the container engine it chose, this spec's container, and the rfkill switch's directory. */
function harnessVariable(name: "HARNESS_ENGINE" | "HARNESS_CONTAINER" | "HARNESS_RFKILL_SWITCH"): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} is unset: bun run e2e starts the container and names it to the suite`);
    }

    return value;
}

/**
 * busctl on the container's system bus: `call` returns the trimmed reply, `get-property` one value as busctl prints
 * it, `emit` broadcasts a signal. `--` keeps a negative number, such as an RSSI, out of the options.
 */
function busctl(verb: "call" | "get-property" | "emit", ...args: string[]): string {
    const argv = ["exec", harnessVariable("HARNESS_CONTAINER"), "busctl", "--system", "--", verb, ...args];

    return execFileSync(harnessVariable("HARNESS_ENGINE"), argv, { encoding: "utf8", stdio: "pipe" }).trim();
}

/** The page's own frame inside Cockpit's shell. */
export function pageFrame(page: Page): FrameLocator {
    return page.frameLocator(PAGE_FRAME);
}

/**
 * The box around a PatternFly input and its label, where a pointer lands on the label: a switch's own input is
 * transparent (opacity 0, absolutely positioned), so a click aimed at it never reaches it.
 */
export function toggleOf(input: Locator): Locator {
    return input.locator("..");
}

/** The device rows of a group's row group; its label row, which names the group, is not one of them. */
export function rowsOf(group: Locator): Locator {
    return group.getByTestId("device-row");
}

/**
 * Axe over the page frame: it ran inside the frame (a `frame-tested` pass names the iframe; a frame axe could not
 * reach lands under `incomplete` with no violations, which would read as clean) and found nothing serious or critical.
 */
export async function expectAccessible(page: Page): Promise<void> {
    const scan = await new AxeBuilder({ page }).include(PAGE_FRAME).analyze();

    const tested = scan.passes.find((result) => result.id === "frame-tested")?.nodes ?? [];
    const testedFrames = tested.map((node) => node.target.flat().join(" "));
    expect(testedFrames, "axe never ran inside the page frame").toContainEqual(expect.stringContaining(FRAME_NAME));

    const severe = scan.violations
        .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
        .map((violation) => `${violation.id}: ${violation.help}`);
    expect(severe).toEqual([]);
}

/** Flips an adapter's Powered from outside the page through the fake's SetAdapterProperty, with the fake's own consequences. */
export function setPowered(mock: BluezMock, adapter: string, powered: boolean): void {
    mock.harness("SetAdapterProperty", "ssv", adapter, "Powered", "b", String(powered));
}

/** Moves the fake unit: dbusmock's UpdateProperties on the unit object emits the PropertiesChanged Cockpit's service proxy follows. */
export function setUnit(systemd: Mock, property: "ActiveState" | "LoadState", value: string): void {
    systemd.call(UNIT_PATH, DBUSMOCK_IFACE, "UpdateProperties", "sa{sv}", UNIT_IFACE, "1", property, "s", value);
}

function mockOf(destination: string): Mock {
    return {
        call: (path, iface, method, signature, ...args) =>
            busctl("call", destination, path, iface, method, signature, ...args),
        property: (path, iface, name) => busctl("get-property", destination, path, iface, name),
    };
}

/** The BlueZ mock; the bus denies calls to it while it owns no name, so the way back is a signal it listens for. */
function bluezMock(): BluezMock {
    const mock = mockOf(BLUEZ_NAME);

    return {
        ...mock,
        harness: (method, signature, ...args) => mock.call(HARNESS_PATH, BLUEZ_MOCK_IFACE, method, signature, ...args),
        releaseName: () => {
            mock.call("/", BLUEZ_MOCK_IFACE, "ReleaseName", "");
        },
        claimName: () => {
            busctl("emit", "/", BLUEZ_MOCK_IFACE, "ClaimName");
        },
    };
}

/** The switch files on the host side of the bind mount, which the container's root alone may write. */
function rfkillSwitch(): Rfkill {
    const entry = switchDirectory(harnessVariable("HARNESS_RFKILL_SWITCH"));

    return {
        set: (bits) => setRfkill(entry, bits),
        read: () => rfkillBits(entry),
    };
}

// The VM lane (test/harness/nixos-vm): real bluetoothd behind Cockpit's login page, where the fake-driven tests skip.
const LANE = laneOf(process.env);
/** True on the VM lane, where real bluetoothd answers and nothing of the fakes exists. */
export const real = LANE.real;

/** Cockpit's login, with administrative access preselected: what the container's root session has from the start. */
async function logIn(page: Page, login: Login): Promise<void> {
    await page.goto("/");
    await page.locator("#login-user-input").waitFor();
    await page.evaluate((user) => localStorage.setItem(`superuser:${user}`, "any"), login.user);
    await page.locator("#login-user-input").fill(login.user);
    await page.locator("#login-password-input").fill(login.password);
    await page.locator("#login-button").click();
    await page.locator("#content").waitFor();
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
    sharedContext: [
        async ({ browser }, use) => {
            // the VM's Cockpit serves a self-signed certificate
            const context = await browser.newContext({ ignoreHTTPSErrors: LANE.real });
            await use(context);
            await context.close();
        },
        { scope: "worker" },
    ],
    sharedPage: [
        async ({ sharedContext }, use) => {
            const page = await sharedContext.newPage();
            if (LANE.real) await logIn(page, LANE.login);
            await use(page);
        },
        { scope: "worker" },
    ],
    context: async ({ sharedContext }, use) => {
        await use(sharedContext);
    },
    page: async ({ sharedPage }, use) => {
        await use(sharedPage);
    },
    mock: async ({}, use) => {
        await use(bluezMock());
    },
    systemd: async ({}, use) => {
        await use(mockOf(SYSTEMD_NAME));
    },
    rfkill: async ({}, use) => {
        await use(rfkillSwitch());
    },
    sessionUser: async ({}, use) => {
        await use(parseSessionUser(process.env.HARNESS_USER));
    },
});

export { expect };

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
import * as v from "valibot";

import { type Inventory, inventoryOf } from "../harness/busctl";
import { parseSessionUser, type SessionUser } from "../harness/container/session-user";
import { rfkillBits, setRfkill, switchDirectory } from "../harness/container/sysfs";
import { type Lane, laneOf, type Login } from "../harness/nixos-vm/knobs";
import { sshCommand } from "../harness/nixos-vm/ssh";

// Cockpit names each page frame cockpit1:<host>/<package>; the shell keeps other frames mounted beside it.
const FRAME_NAME = "cockpit1:localhost/bluetooth";
const PAGE_FRAME = `iframe[name="${FRAME_NAME}"]`;

const BLUEZ_NAME = "org.bluez";
const SYSTEMD_NAME = "org.freedesktop.systemd1";
const BLUEZ_MOCK_IFACE = "org.bluez.Mock";
const DBUSMOCK_IFACE = "org.freedesktop.DBus.Mock";
const ADAPTER_IFACE = "org.bluez.Adapter1";
const BLUETOOTH_UNIT = "bluetooth.service";
/** The fake unit's object and interface, for the specs that read it back. */
export const UNIT_PATH = "/org/freedesktop/systemd1/unit/bluetooth_service";
export const UNIT_IFACE = "org.freedesktop.systemd1.Unit";
// The template's own helpers (AddAdapter, AddDevice, ...) sit on /; test/fake-bluez's files put theirs (AddFixtureSet,
// FailNext, ...) on /org/bluez.
const HARNESS_PATH = "/org/bluez";
// The VM lane (test/harness/nixos-vm): real bluetoothd behind Cockpit's login page, and ssh to the server for what
// the page does not do itself (busctl, systemctl, rfkill).
/** The lane the suite runs in; the pairing spec reads the peer from it. */
export const lane: Lane = laneOf(process.env);

// what util-linux's rfkill prints with -J
const RfkillList = v.object({
    rfkilldevices: v.array(
        v.object({
            type: v.string(),
            soft: v.picklist(["blocked", "unblocked"]),
            hard: v.picklist(["blocked", "unblocked"]),
        }),
    ),
});
// what busctl's short JSON prints for dbusmock's GetMethodCalls: `data` holds the reply's one argument, an a(tav), which
// is one entry per call with its timestamp and its arguments as variants
const MethodCalls = v.object({
    data: v.tuple([v.array(v.tuple([v.number(), v.array(v.object({ data: v.unknown() }))]))]),
});

/** One D-Bus service on the host under test, through busctl against its well-known name. */
interface BusService {
    call(path: string, iface: string, method: string, signature: string, ...args: string[]): string;
    /** One property as busctl prints it, such as `b true`, `u 300` or `s "Test box"`; throws when the object lacks it. */
    property(path: string, iface: string, name: string): string;
    /** One property's value as busctl's JSON gives it: a string, a number, a boolean, an array; the caller parses its shape. */
    value(path: string, iface: string, name: string): unknown;
}

/** The adapter properties a test sets from outside the page: the fake's SetAdapterProperty, a busctl write on real BlueZ. */
type AdapterSwitch = "Powered" | "Discoverable" | "Pairable";

/**
 * BlueZ as both lanes answer it: busctl on org.bluez, an adapter switch flipped from outside the page, and the daemon
 * gone and back (the fake gives up its bus name and takes it back; the VM stops and starts bluetooth.service).
 */
interface Bluez extends BusService {
    setAdapterProperty(adapter: string, property: AdapterSwitch, value: boolean): void;
    releaseName(): void;
    claimName(): void;
    /** Every object bluetoothd exports, by path: the read-back of a device added or removed. */
    inventory(): Inventory;
}

/** The fake BlueZ: a Bluez that is also armed through org.bluez.Mock, and read back through dbusmock's call record. The VM lane has neither, so both throw there; a test that uses them calls skipOnReal first. */
export interface BluezMock extends Bluez {
    /** A method test/fake-bluez's files add on org.bluez.Mock at /org/bluez. */
    harness(method: string, signature: string, ...args: string[]): string;
    /** The arguments of every call of `method` the fake saw on the object at `path`, oldest first: dbusmock's GetMethodCalls. */
    methodCalls(path: string, method: string): readonly (readonly unknown[])[];
}

/** The adapter's rfkill switch as the page reads it from sysfs; `set` writes both bits as the kernel prints them. */
interface Rfkill {
    set(state: { readonly soft: boolean; readonly hard: boolean }): void;
    read(): { readonly soft: boolean; readonly hard: boolean };
}

/** The per-test fixtures: BlueZ as either lane answers it, the fake with its arming, the fake systemd, the rfkill switch, and who the Cockpit session under test runs as. */
interface TestFixtures {
    bluez: Bluez;
    mock: BluezMock;
    systemd: BusService;
    rfkill: Rfkill;
    sessionUser: SessionUser;
}

interface WorkerFixtures {
    sharedContext: BrowserContext;
    sharedPage: Page;
}

/** The variables run.mts exports: the container engine it chose, this spec's container, the image it runs, and the rfkill switch's directory. */
export function harnessVariable(
    name: "HARNESS_ENGINE" | "HARNESS_CONTAINER" | "HARNESS_IMAGE" | "HARNESS_RFKILL_SWITCH",
): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} is unset: bun run e2e starts the container and names it to the suite`);
    }

    return value;
}

/**
 * Runs a command on the host under test and returns its trimmed output: in the harness container through the engine,
 * on the VM's server over ssh (test.nix mints the key and names the host in the client's ssh config).
 */
function onServer(argv: string[]): string {
    const [program, ...args] = lane.real
        ? sshCommand(lane.server, argv)
        : [harnessVariable("HARNESS_ENGINE"), "exec", harnessVariable("HARNESS_CONTAINER"), ...argv];

    return execFileSync(program, args, { encoding: "utf8", stdio: "pipe" }).trim();
}

/**
 * busctl on the system bus of the host under test: `call` returns the trimmed reply, `get-property` one value as
 * busctl prints it, `emit` broadcasts a signal. `--` keeps a negative number, such as an RSSI, out of the options.
 */
function busctl(verb: "call" | "get-property" | "set-property" | "emit", ...args: string[]): string {
    return onServer(["busctl", "--system", "--", verb, ...args]);
}

/** The same as busctl's short JSON: `{"type": ..., "data": ...}` for a property, the reply's arguments for a call. */
function busctlJson(verb: "call" | "get-property", ...args: string[]): string {
    return onServer(["busctl", "--system", "--json=short", "--", verb, ...args]);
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

/** The page's pairing prompt of `kind` (confirm, request-pin, authorize, ...), as the pairing flow raises it. */
export function pairingDialog(page: Page, kind: string): Locator {
    return pageFrame(page).locator(`[data-testid="pairing-dialog"][data-kind="${kind}"]`);
}

/** Any pairing prompt the page shows, whatever its kind. */
export function anyPairingDialog(page: Page): Locator {
    return pageFrame(page).locator('[data-testid="pairing-dialog"]');
}

/** The switch that makes the page answer pairing requests itself (`toggleOf` for a click). */
export function answerHere(page: Page): Locator {
    return pageFrame(page).getByTestId("answer-here");
}

/** The object path of the device at `address` on the start-up adapter, as the fake and BlueZ form it. */
export function devicePath(address: string): string {
    return `/org/bluez/hci0/dev_${address.replaceAll(":", "_")}`;
}

/** The page's row of the device at `address`. */
export function deviceRow(page: Page, address: string): Locator {
    return pageFrame(page).locator(`[data-testid="device-row"][data-address="${address}"]`);
}

/** The device rows of one card. */
export function rowsOf(group: Locator): Locator {
    return group.getByTestId("device-row");
}

/** An element's left edge in the page frame's own coordinates. */
export function leftOf(element: Locator): Promise<number> {
    return element.evaluate((node) => node.getBoundingClientRect().left);
}

/** An element's right edge in the page frame's own coordinates. */
export function rightOf(element: Locator): Promise<number> {
    return element.evaluate((node) => node.getBoundingClientRect().right);
}

/** An element's vertical centre in the page frame's own coordinates. */
export function centreY(element: Locator): Promise<number> {
    return element.evaluate((node) => node.getBoundingClientRect().y + node.getBoundingClientRect().height / 2);
}

/** The two styles Cockpit's shell and the page frame take from the browser's prefers-color-scheme while the shell's style setting is auto, as a fresh session's is. */
export type Theme = "light" | "dark";

// The class each document carries in the dark theme: the shell's, under either PatternFly version cockpit ships, and
// the page's own (pkg/lib/cockpit-dark-theme.ts).
const THEME_MARKS = {
    shell: {
        dark: "html.pf-v5-theme-dark, html.pf-v6-theme-dark",
        light: "html:not(.pf-v5-theme-dark):not(.pf-v6-theme-dark)",
    },
    frame: { dark: "html.pf-v6-theme-dark", light: "html:not(.pf-v6-theme-dark)" },
} as const;

/** Waits until the shell's document and the page frame's both carry the theme's class, or both lack it. */
export async function themeApplied(page: Page, theme: Theme): Promise<void> {
    await page.locator(THEME_MARKS.shell[theme]).waitFor({ state: "attached" });
    await pageFrame(page).locator(THEME_MARKS.frame[theme]).waitFor({ state: "attached" });
}

/** Runs `body` with the browser preferring `theme`, then puts the browser's default back and waits for the light marks: the tests of a spec file share one page. */
export async function underTheme(page: Page, theme: Theme, body: () => Promise<void>): Promise<void> {
    await page.emulateMedia({ colorScheme: theme });
    await themeApplied(page, theme);
    try {
        await body();
    } finally {
        await page.emulateMedia({ colorScheme: null });
        await themeApplied(page, "light");
    }
}

/** Runs `body` with the page's viewport at `size`, then restores it whatever `body` did: the tests of a spec file share one page. */
export async function atViewport(
    page: Page,
    size: { readonly width: number; readonly height: number },
    body: () => Promise<void>,
): Promise<void> {
    const before = page.viewportSize();
    await page.setViewportSize(size);
    try {
        await body();
    } finally {
        if (before !== null) await page.setViewportSize(before);
    }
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

/**
 * Nothing in the page frame is scrolled or scrollable sideways: every element's scrollLeft is 0, and every box that
 * scrolls sideways (overflow-x auto, scroll or hidden) fits its content, unless its own style cuts its text to an
 * ellipsis (overflow-x hidden with text-overflow ellipsis), which holds wider text by design. A box that cannot scroll
 * (visible, clip) may hold wider content, as the drawer's row holds its collapsed panel. A fault names the element
 * and its numbers.
 */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
    const faults = await pageFrame(page)
        .locator("body")
        .evaluate(() => {
            const scrollers = new Set(["auto", "scroll", "hidden"]);
            const found: string[] = [];
            for (const element of document.querySelectorAll("*")) {
                if (!(element instanceof HTMLElement)) continue;
                const name = [element.tagName.toLowerCase(), ...[...element.classList].map((cls) => `.${cls}`)].join(
                    "",
                );
                if (element.scrollLeft !== 0) found.push(`${name} scrollLeft=${element.scrollLeft}`);
                const style = getComputedStyle(element);
                const overflows = element.scrollWidth > element.clientWidth;
                const ellipsis = style.overflowX === "hidden" && style.textOverflow === "ellipsis";
                if (overflows && !ellipsis && scrollers.has(style.overflowX)) {
                    found.push(`${name} scrollWidth=${element.scrollWidth} clientWidth=${element.clientWidth}`);
                }
            }

            return found;
        });

    expect(faults).toEqual([]);
}

/** Adds a device to the fake by address and alias alone; "" leaves it unnamed, a device bluetoothd knows by address. */
export function addDevice(mock: BluezMock, adapter: string, address: string, alias: string): void {
    mock.harness("AddDeviceFull", "sssa{sv}", adapter, address, alias, "0");
}

/** Moves the fake unit: dbusmock's UpdateProperties on the unit object emits the PropertiesChanged Cockpit's service proxy follows. */
export function setUnit(systemd: BusService, property: "ActiveState" | "LoadState", value: string): void {
    systemd.call(UNIT_PATH, DBUSMOCK_IFACE, "UpdateProperties", "sa{sv}", UNIT_IFACE, "1", property, "s", value);
}

/** How many times the fake saw a method on an object: the length of its recorded call list. */
export function methodCallCount(mock: BluezMock, path: string, method: string): number {
    return mock.methodCalls(path, method).length;
}

function serviceOf(destination: string): BusService {
    return {
        call: (path, iface, method, signature, ...args) =>
            busctl("call", destination, path, iface, method, signature, ...args),
        property: (path, iface, name) => busctl("get-property", destination, path, iface, name),
        value: (path, iface, name) =>
            v.parse(
                v.object({ data: v.unknown() }),
                JSON.parse(busctlJson("get-property", destination, path, iface, name)),
            ).data,
    };
}

/** BlueZ through busctl, with each lane's own way to flip an adapter switch from outside the page and to take the daemon away and bring it back. */
function bluezOf(): Bluez {
    const bus = serviceOf(BLUEZ_NAME);
    const inventory = (): Inventory =>
        inventoryOf(busctlJson("call", BLUEZ_NAME, "/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects"));
    if (lane.real) {
        return {
            ...bus,
            inventory,
            setAdapterProperty: (adapter, property, value) => {
                busctl(
                    "set-property",
                    BLUEZ_NAME,
                    `/org/bluez/${adapter}`,
                    ADAPTER_IFACE,
                    property,
                    "b",
                    String(value),
                );
            },
            releaseName: () => {
                onServer(["systemctl", "stop", BLUETOOTH_UNIT]);
            },
            claimName: () => {
                onServer(["systemctl", "start", BLUETOOTH_UNIT]);
            },
        };
    }

    return {
        ...bus,
        inventory,
        setAdapterProperty: (adapter, property, value) => {
            bus.call(
                HARNESS_PATH,
                BLUEZ_MOCK_IFACE,
                "SetAdapterProperty",
                "ssv",
                adapter,
                property,
                "b",
                String(value),
            );
        },
        releaseName: () => {
            bus.call("/", BLUEZ_MOCK_IFACE, "ReleaseName", "");
        },
        // the bus denies calls to the fake while it owns no name, so the way back is a signal it listens for
        claimName: () => {
            busctl("emit", "/", BLUEZ_MOCK_IFACE, "ClaimName");
        },
    };
}

/** The fake's arming and its call record on top of Bluez; refused on the VM lane, where a test that got here forgot its skipOnReal. */
function bluezMock(bluez: Bluez): BluezMock {
    return {
        ...bluez,
        harness: (method, signature, ...args) => {
            if (lane.real) {
                throw new Error(`${method} arms the fake BlueZ, which the VM lane has not: skipOnReal(reason) first`);
            }

            return bluez.call(HARNESS_PATH, BLUEZ_MOCK_IFACE, method, signature, ...args);
        },
        methodCalls: (path, method) => {
            if (lane.real) {
                throw new Error(
                    `GetMethodCalls reads the fake BlueZ's record, which the VM lane has not: skipOnReal(reason) first`,
                );
            }
            const reply = busctlJson("call", BLUEZ_NAME, path, DBUSMOCK_IFACE, "GetMethodCalls", "s", method);

            const [record] = v.parse(MethodCalls, JSON.parse(reply)).data;

            return record.map(([, args]) => args.map((arg) => arg.data));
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

/** util-linux's rfkill on the VM's server; a hardware block is the machine's own, so only the soft bit can be set. */
function rfkillOnServer(): Rfkill {
    return {
        set: (bits) => {
            if (bits.hard) {
                throw new Error("a hardware block cannot be set on the VM's radio: skipOnReal(reason) first");
            }
            onServer(["rfkill", bits.soft ? "block" : "unblock", "bluetooth"]);
        },
        read: () => {
            const listed = v.parse(RfkillList, JSON.parse(onServer(["rfkill", "-J"])));
            const radio = listed.rfkilldevices.find((device) => device.type === "bluetooth");
            if (radio === undefined) throw new Error("rfkill -J lists no bluetooth switch on the server");

            return { soft: radio.soft === "blocked", hard: radio.hard === "blocked" };
        },
    };
}

/** Where a login goes and what it asks for: an origin other than BASE_URL's, and administrative access preselected, as the container's root session has it from the start. */
export interface LoginAt {
    readonly origin?: string;
    readonly administrative: boolean;
}

/** Cockpit's login page at the origin, filled and submitted; resolves once the shell is up. */
export async function logIn(page: Page, login: Login, at: LoginAt): Promise<void> {
    await page.goto(`${at.origin ?? ""}/`);
    await page.locator("#login-user-input").waitFor();
    if (at.administrative) {
        await page.evaluate((user) => localStorage.setItem(`superuser:${user}`, "any"), login.user);
    }
    await page.locator("#login-user-input").fill(login.user);
    await page.locator("#login-password-input").fill(login.password);
    await page.locator("#login-button").click();
    await page.locator("#content").waitFor();
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
    sharedContext: [
        async ({ browser }, use) => {
            // the VM's Cockpit serves a self-signed certificate
            const context = await browser.newContext({ ignoreHTTPSErrors: lane.real });
            await use(context);
            await context.close();
        },
        { scope: "worker" },
    ],
    sharedPage: [
        async ({ sharedContext }, use) => {
            const page = await sharedContext.newPage();
            if (lane.real) await logIn(page, lane.login, { administrative: true });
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
    bluez: async ({}, use) => {
        await use(bluezOf());
    },
    mock: async ({ bluez }, use) => {
        await use(bluezMock(bluez));
    },
    systemd: async ({}, use) => {
        await use(serviceOf(SYSTEMD_NAME));
    },
    rfkill: async ({}, use) => {
        await use(lane.real ? rfkillOnServer() : rfkillSwitch());
    },
    sessionUser: async ({}, use) => {
        await use(parseSessionUser(process.env.HARNESS_USER));
    },
});

/** Skips the test on the VM lane; the reason names what of the fake it drives. */
export function skipOnReal(reason: string): void {
    test.skip(lane.real, reason);
}

/** Skips the test on the container lane; the reason names what of the VM it needs. */
export function skipOnFake(reason: string): void {
    test.skip(!lane.real, reason);
}

export { expect };

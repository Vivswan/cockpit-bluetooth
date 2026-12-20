// The adapter card, the scan bar and the host state against BlueZ: the fake (00_adapter.py's hci0, "Test box",
// 00:01:02:03:04:05) or the VM's real one, whose alias and address the first test reads back. The tests share one
// page and run in order; what arms the fake skips on the VM lane with its reason.
import { setTimeout as sleep } from "node:timers/promises";
import type { FrameLocator, Locator } from "@playwright/test";
import * as v from "valibot";
import {
    type BluezMock,
    centreY,
    expect,
    expectAccessible,
    leftOf,
    methodCallCount,
    pageFrame,
    skipOnReal,
    test,
    toggleOf,
} from "./fixtures";

const ADAPTER = "hci0";
const ADAPTER_PATH = "/org/bluez/hci0";
const ADAPTER_IFACE = "org.bluez.Adapter1";
const TEMPLATE_PATH = "/";
const TEMPLATE_IFACE = "org.bluez.Mock";
const SYSTEM_NAME = "Test box";

// a second adapter, which brings the picker in place of the name
const SECOND_ADAPTER = { name: "hci1", alias: "Second box" };

// a third adapter, which arrives and leaves under the picker
const THIRD_ADAPTER = { name: "hci2", alias: "Third box" };

const COUNTDOWN = /^(\d+):(\d\d) left$/;

// The least the countdown reads right after Scan: the page's five minutes less its own latency, "4:50 left"
const FIRST_READING_S = 290;

const EXTERNAL_LABEL = "Scanning, started by another program";

// A start the page sent on its own would show well within this: its call and BlueZ's answer take under a second
const SETTLE_MS = 2000;

const SAMPLE_MS = 250;

// The settings with a timeout of their own, and a timeout value the page offers for each
const TIMED_SETTINGS = [
    { setting: "Discoverable", timeout: "300" },
    { setting: "Pairable", timeout: "60" },
] as const;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ sharedPage }) => {
    await sharedPage.goto("/bluetooth");
});

/** The settings expander open, whatever an earlier test left it at. */
async function openSettings(card: Locator): Promise<void> {
    const rename = card.getByTestId("rename-adapter");
    if (!(await rename.isVisible())) await card.locator('[data-action="adapter-settings"]').click();
    await expect(rename).toBeVisible();
}

/** The countdown's minutes and seconds as one number of seconds; NaN when the text is not a countdown. */
function secondsLeft(text: string | null): number {
    const match = COUNTDOWN.exec(text ?? "");
    if (match === null) return Number.NaN;

    return Number(match[1]) * 60 + Number(match[2]);
}

/** Runs `check`, which asserts without waiting, every SAMPLE_MS for `ms`: what must not happen had the window. */
async function holdsFor(ms: number, check: () => Promise<void>): Promise<void> {
    const until = Date.now() + ms;
    do {
        await check();
        await sleep(SAMPLE_MS);
    } while (Date.now() < until);
    await check();
}

/**
 * The page's own scan with its Stop refused by the bus: BlueZ keeps the page's discovery client, so the scan stays
 * the page's, and the refusal's alert is up.
 */
async function holdRefusedScan(frame: FrameLocator, mock: BluezMock): Promise<void> {
    const bar = frame.getByTestId("scan-bar");
    await bar.locator('[data-action="scan"]').click();
    await expect(bar).toHaveAttribute("data-ours", "true");
    await expect.poll(() => mock.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b true");

    mock.harness(
        "FailNext",
        "ssss",
        ADAPTER_PATH,
        "StopDiscovery",
        "org.freedesktop.DBus.Error.AccessDenied",
        "Rejected",
    );
    await bar.locator('[data-action="stop-scan"]').click();
    await expect(frame.getByTestId("action-alert")).toContainText("Scan:");
}

test("the card shows the adapter as bluetoothd reports it, powered, on a ready page", async ({ page, bluez }) => {
    const frame = pageFrame(page);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
    const card = frame.getByTestId("adapter-card");
    await expect(card).toHaveAttribute("data-powered", "true");
    const alias = v.parse(v.string(), bluez.value(ADAPTER_PATH, ADAPTER_IFACE, "Alias"));
    const address = v.parse(v.string(), bluez.value(ADAPTER_PATH, ADAPTER_IFACE, "Address"));
    await expect(card.getByTestId("adapter-name")).toHaveText(alias);
    await expect(card.getByTestId("adapter-address")).toHaveText(address);
    await expect(frame.getByTestId("scan-bar")).toHaveAttribute("data-status", "idle");
});

test("the power switch writes Powered, and the card follows Powered from outside too", async ({ page, bluez }) => {
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    const power = card.locator('[data-action="power"]');
    const scan = frame.getByTestId("scan-bar").locator('[data-action="scan"]');

    await toggleOf(power).click();
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Powered")).toBe("b false");
    await expect(card).toHaveAttribute("data-powered", "false");
    await expect(power).not.toBeChecked();
    await expect(scan).toBeDisabled();

    await toggleOf(power).click();
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Powered")).toBe("b true");
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(scan).toBeEnabled();

    bluez.setAdapterProperty(ADAPTER, "Powered", false);
    await expect(card).toHaveAttribute("data-powered", "false");
    await expect(power).not.toBeChecked();
    bluez.setAdapterProperty(ADAPTER, "Powered", true);
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(power).toBeChecked();
});

test("Rename writes Alias; the reset restores the system name", async ({ page, bluez }) => {
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    await openSettings(card);
    const alias = card.getByTestId("adapter-alias");
    // the fake's "Test box"; the VM's hostname
    const systemName = (await alias.textContent()) ?? "";

    await card.getByTestId("rename-adapter").click();
    const dialog = frame.getByTestId("name-dialog");
    await dialog.locator("#name-dialog-field").fill("Workshop box");
    await dialog.locator('[data-action="save"]').click();
    await expect(alias).toHaveText("Workshop box");
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Alias")).toBe('s "Workshop box"');

    await card.getByTestId("rename-adapter").click();
    await frame.getByTestId("name-dialog").locator('[data-action="reset"]').click();
    await expect(alias).toHaveText(systemName);
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Alias")).toBe(`s "${systemName}"`);
});

test("Discoverable and Pairable write their timeout, then their switch", async ({ page, bluez }) => {
    const card = pageFrame(page).getByTestId("adapter-card");
    await openSettings(card);

    for (const { setting, timeout } of TIMED_SETTINGS) {
        const id = `adapter-${setting.toLowerCase()}`;
        const toggle = card.getByTestId(`${id}-switch`);
        // the template starts Pairable on and Discoverable off; each switch starts off here
        bluez.setAdapterProperty(ADAPTER, setting, false);
        await expect(toggle).not.toBeChecked();

        await card.getByTestId(`${id}-timeout`).selectOption(timeout);
        await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, `${setting}Timeout`)).toBe(`u ${timeout}`);

        await toggleOf(toggle).click();
        await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, setting)).toBe("b true");
        await expect(toggle).toBeChecked();
        await toggleOf(toggle).click();
        await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, setting)).toBe("b false");
        await expect(toggle).not.toBeChecked();
    }
});

test("a refused timeout write leaves the switch off and enables nothing", async ({ page, mock }) => {
    skipOnReal("FailNext is the fake's");
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    await openSettings(card);

    for (const { setting } of TIMED_SETTINGS) {
        const toggle = card.getByTestId(`adapter-${setting.toLowerCase()}-switch`);
        mock.setAdapterProperty(ADAPTER, setting, false);
        await expect(toggle).not.toBeChecked();

        // the switch writes its timeout first: refused, the switch stays off and nothing enables the setting
        const operation = `Set ${setting}Timeout`;
        mock.harness(
            "FailNext",
            "ssss",
            ADAPTER_PATH,
            operation,
            "org.bluez.Error.InvalidArguments",
            "Invalid arguments",
        );
        await toggleOf(toggle).click();
        const alert = frame.getByTestId("action-alert");
        await expect(alert).toContainText(`${setting}: Bluetooth could not use these settings.`);
        await expect(toggle).not.toBeChecked();
        await expect.poll(() => mock.property(ADAPTER_PATH, ADAPTER_IFACE, setting)).toBe("b false");
        await alert.getByRole("button", { name: /^Close/ }).click();
        await expect(alert).toHaveCount(0);

        // the refusal left nothing behind: the next write enables the setting, and the one after disables it
        await toggleOf(toggle).click();
        await expect.poll(() => mock.property(ADAPTER_PATH, ADAPTER_IFACE, setting)).toBe("b true");
        await expect(toggle).toBeChecked();
        await toggleOf(toggle).click();
        await expect.poll(() => mock.property(ADAPTER_PATH, ADAPTER_IFACE, setting)).toBe("b false");
        await expect(toggle).not.toBeChecked();
    }
});

test("Scan starts discovery and counts down; Stop scan ends it", async ({ page, bluez }) => {
    const bar = pageFrame(page).getByTestId("scan-bar");
    await expect(bar).toHaveAttribute("data-status", "idle");

    await bar.locator('[data-action="scan"]').click();
    await expect(bar).toHaveAttribute("data-status", "scanning");
    await expect(bar).toHaveAttribute("data-ours", "true");
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b true");

    const countdown = bar.getByTestId("scan-countdown");
    await expect(countdown).toHaveText(COUNTDOWN);
    const first = secondsLeft(await countdown.textContent());
    expect(first).toBeGreaterThanOrEqual(FIRST_READING_S);
    await expect.poll(async () => secondsLeft(await countdown.textContent())).toBeLessThan(first);

    await bar.locator('[data-action="stop-scan"]').click();
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b false");
});

test("a scan another program started is named as such; Scan joins it with the countdown, Stop leaves it running", async ({
    page,
    mock,
}) => {
    skipOnReal("Discovering set from outside is the fake's; a real discovery ends with its D-Bus client");
    const bar = pageFrame(page).getByTestId("scan-bar");
    const named = bar.getByText(EXTERNAL_LABEL, { exact: true });
    const scan = bar.locator('[data-action="scan"]');
    const stop = bar.locator('[data-action="stop-scan"]');

    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "true");
    await expect(bar).toHaveAttribute("data-status", "scanning");
    await expect(bar).toHaveAttribute("data-ours", "false");
    await expect(named).toBeVisible();
    await expect(bar.getByTestId("scan-countdown")).toHaveCount(0);
    await expect(stop).toHaveCount(0);
    await expect(scan).toBeEnabled();
    await expectAccessible(page);

    await scan.click();
    await expect(bar).toHaveAttribute("data-ours", "true");
    await expect(bar.getByTestId("scan-countdown")).toHaveText(COUNTDOWN);
    await expect(stop).toBeVisible();
    await expect(named).toHaveCount(0);

    // the page joined a running scan without a call of its own, so its Stop sends none: the fake, which has no
    // per-client sessions and ends discovery on any StopDiscovery, still reads Discovering true
    await stop.click();
    await expect(bar).toHaveAttribute("data-ours", "false");
    await expect(named).toBeVisible();
    expect(mock.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b true");

    // the other program stops and starts again: the name goes and comes back
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "true");
    await expect(named).toBeVisible();
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
});

test("a Stop BlueZ refuses leaves the scan the page's own: the bar says Scanning, not another program", async ({
    page,
    mock,
}) => {
    skipOnReal("FailNext is the fake's");
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");
    const scan = bar.locator('[data-action="scan"]');
    const stop = bar.locator('[data-action="stop-scan"]');

    await holdRefusedScan(frame, mock);
    await expect(bar).toHaveAttribute("data-ours", "true");
    await expect(bar.getByText("Scanning", { exact: true })).toBeVisible();
    await expect(bar.getByText(EXTERNAL_LABEL, { exact: true })).toHaveCount(0);
    await expect(bar.getByTestId("scan-countdown")).toHaveCount(0);
    await expect(scan).toBeEnabled();
    expect(mock.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b true");

    // the refusal was armed once: Scan, then Stop, ends the scan and takes the alert with the intent
    await scan.click();
    await stop.click();
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect(frame.getByTestId("action-alert")).toHaveCount(0);
    await expect.poll(() => mock.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b false");
});

// A running scan has the bar's spinner turning beside its words, whoever started it: words alone read as a scan at rest.
test("a spinner turns beside Scanning, centred on its line, for the page's own scan and for another program's", async ({
    page,
    mock,
}) => {
    skipOnReal("Discovering set from outside is the fake's");
    const bar = pageFrame(page).getByTestId("scan-bar");
    const spinner = bar.locator(".pf-v6-c-spinner");
    // one decorative spinner, centred on the line of the words naming the scan
    const spinnerBeside = async (words: Locator): Promise<void> => {
        await expect(spinner).toHaveCount(1);
        await expect(spinner).toHaveAttribute("aria-hidden", "true");
        expect(Math.abs((await centreY(spinner)) - (await centreY(words)))).toBeLessThanOrEqual(1);
    };
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect(spinner).toHaveCount(0);

    await bar.locator('[data-action="scan"]').click();
    await expect(bar).toHaveAttribute("data-ours", "true");
    await spinnerBeside(bar.getByText("Scanning", { exact: true }));
    await bar.locator('[data-action="stop-scan"]').click();
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect(spinner).toHaveCount(0);

    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "true");
    await expect(bar).toHaveAttribute("data-ours", "false");
    await spinnerBeside(bar.getByText(EXTERNAL_LABEL, { exact: true }));
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
});

// The collapsed toggle's summary names Discoverable and Pairable, two readings that mean nothing while the adapter is
// off: the toggle stands alone then, the settings stay reachable behind it, and the summary returns with the power.
test("the settings summary leaves with the power, the settings stay reachable, and it comes back with it", async ({
    page,
    bluez,
}) => {
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    const toggle = card.locator('[data-action="adapter-settings"]');
    const summary = card.getByTestId("adapter-summary");
    const rename = card.getByTestId("rename-adapter");
    // the summary shows beside the collapsed toggle; the expander goes back to how this row found it
    const wasOpen = await rename.isVisible();
    if (wasOpen) await toggle.click();
    await expect(rename).toBeHidden();
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(summary).toContainText("Discoverable");
    await expect(summary).toContainText("Pairable");

    bluez.setAdapterProperty(ADAPTER, "Powered", false);
    await expect(card).toHaveAttribute("data-powered", "false");
    await expect(summary).toHaveCount(0);
    await expect(toggle).toHaveText("Adapter settings");
    await toggle.click();
    await expect(rename).toBeVisible();
    await toggle.click();
    await expect(rename).toBeHidden();

    bluez.setAdapterProperty(ADAPTER, "Powered", true);
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(summary).toContainText("Pairable");
    if (wasOpen) await openSettings(card);
});

test("powering off while scanning returns the bar to idle without an alert, from the switch and from outside", async ({
    page,
    bluez,
}) => {
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");
    const card = frame.getByTestId("adapter-card");
    const power = card.locator('[data-action="power"]');

    await bar.locator('[data-action="scan"]').click();
    await expect(bar).toHaveAttribute("data-status", "scanning");

    await toggleOf(power).click();
    await expect(card).toHaveAttribute("data-powered", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect(bar.locator('[data-action="scan"]')).toBeDisabled();
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b false");
    await expect(frame.getByTestId("action-alert")).toHaveCount(0);

    await toggleOf(power).click();
    await expect(card).toHaveAttribute("data-powered", "true");

    // from outside the page, which cannot withdraw the intent first: the power going ends it, and its return starts
    // nothing
    await bar.locator('[data-action="scan"]').click();
    await expect(bar).toHaveAttribute("data-ours", "true");
    bluez.setAdapterProperty(ADAPTER, "Powered", false);
    await expect(card).toHaveAttribute("data-powered", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
    bluez.setAdapterProperty(ADAPTER, "Powered", true);
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(bar).toHaveAttribute("data-status", "idle");
    await holdsFor(SETTLE_MS, async () => {
        expect(await bar.getAttribute("data-status")).toBe("idle");
        expect(bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b false");
    });
    await expect(bar.locator('[data-action="scan"]')).toBeEnabled();
    await expect(frame.getByTestId("action-alert")).toHaveCount(0);
});

test("a refused power write shows the alert of its tier, with its button", async ({ page, mock }) => {
    skipOnReal("FailNext is the fake's");
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    const power = card.locator('[data-action="power"]');
    mock.harness("FailNext", "ssss", ADAPTER_PATH, "Set Powered", "org.bluez.Error.Blocked", "Blocked");

    await toggleOf(power).click();
    const alert = frame.getByTestId("action-alert");
    await expect(alert).toContainText("Power: Radio switched off by a hardware or software switch.");
    await expect(alert.getByRole("button", { name: "View logs" })).toBeVisible();
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(power).toBeChecked();
    await expect.poll(() => mock.property(ADAPTER_PATH, ADAPTER_IFACE, "Powered")).toBe("b true");

    await alert.getByRole("button", { name: /^Close/ }).click();
    await expect(frame.getByTestId("action-alert")).toHaveCount(0);
});

test("the page says so when the adapter goes, and is ready again when one returns, owing nothing to the old one's scan", async ({
    page,
    mock,
}) => {
    skipOnReal("RemoveAdapterWithDevices and AddAdapter are the fake's");
    const frame = pageFrame(page);
    const state = frame.getByTestId("host-state");
    const bar = frame.getByTestId("scan-bar");

    // the page still holds the old adapter's discovery client when it goes
    await holdRefusedScan(frame, mock);

    mock.call(TEMPLATE_PATH, TEMPLATE_IFACE, "RemoveAdapterWithDevices", "s", ADAPTER);
    await expect(state).toHaveAttribute("data-state", "no-adapter");
    await expect(frame.getByText("No Bluetooth adapter found")).toBeVisible();
    await expect(frame.getByTestId("adapter-card")).toHaveCount(0);

    mock.call(TEMPLATE_PATH, TEMPLATE_IFACE, "AddAdapter", "ss", ADAPTER, SYSTEM_NAME);
    await expect(state).toHaveAttribute("data-state", "ready");
    const card = frame.getByTestId("adapter-card");
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(card.getByTestId("adapter-name")).toHaveText(SYSTEM_NAME);
    await expect(frame.getByTestId("action-alert")).toHaveCount(0);

    // a scan on the replacement is another program's, not the old scan the page could not stop
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "true");
    await expect(bar.getByText(EXTERNAL_LABEL, { exact: true })).toBeVisible();
    await expect(bar).toHaveAttribute("data-ours", "false");
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
});

test("org.bluez released and reclaimed under the page's scan: the page recovers to ready, the fake receives no further call, and the scan reads as another program's", async ({
    page,
    mock,
}) => {
    skipOnReal("the fake gives up and reclaims its bus name; a real bluetoothd restart takes its adapters with it");
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");
    const state = frame.getByTestId("host-state");
    const named = bar.getByText(EXTERNAL_LABEL, { exact: true });
    const starts = methodCallCount(mock, ADAPTER_PATH, "StartDiscovery");
    const stops = methodCallCount(mock, ADAPTER_PATH, "StopDiscovery");

    // the press is one StartDiscovery: the count's positive control
    await bar.locator('[data-action="scan"]').click();
    await expect(bar).toHaveAttribute("data-ours", "true");
    await expect.poll(() => methodCallCount(mock, ADAPTER_PATH, "StartDiscovery")).toBe(starts + 1);

    mock.releaseName();
    await expect(state).toHaveAttribute("data-state", "no-service");
    mock.claimName();
    await expect(state).toHaveAttribute("data-state", "ready");

    // the fake received nothing across the owner change (the store test proves nothing was issued), so it kept
    // Discovering true: a scan the page no longer holds reads as another program's, and stays so
    await expect(named).toBeVisible();
    await holdsFor(SETTLE_MS, async () => {
        expect(await named.isVisible()).toBe(true);
        expect(await bar.getByTestId("scan-countdown").count()).toBe(0);
        expect(methodCallCount(mock, ADAPTER_PATH, "StartDiscovery")).toBe(starts + 1);
        expect(methodCallCount(mock, ADAPTER_PATH, "StopDiscovery")).toBe(stops);
    });

    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
});

/** The font size and weight an element renders with. */
function fontOf(element: Locator): Promise<string> {
    return element.evaluate((node) => `${getComputedStyle(node).fontSize} ${getComputedStyle(node).fontWeight}`);
}

// The settings' layout, measured in the browser: no unit test sees a box.
test("the settings' switches share one column and one look, Name sits level with its value, and View logs is the plain link", async ({
    page,
}) => {
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    const viewLogs = card.locator('[data-action="view-logs"]');
    const settingsToggle = card.getByRole("button", { name: /^Adapter settings/ });
    await openSettings(card);
    const toggle = (id: string): Locator => toggleOf(card.locator(`#${id}`)).locator(".pf-v6-c-switch__toggle");

    const lefts = await Promise.all(["adapter-discoverable", "adapter-pairable", "pairing-answer-here"].map((id) => leftOf(toggle(id))));
    expect(new Set(lefts).size).toBe(1);
    const nameLabel = card.locator('label[for="adapter-alias"]');
    expect(Math.abs((await centreY(nameLabel)) - (await centreY(card.getByTestId("adapter-alias"))))).toBeLessThanOrEqual(2);
    await expect(card.locator(".pf-v6-c-switch__toggle-icon")).toHaveCount(4);
    await expect(viewLogs).toContainClass("pf-m-link");
    await expect(viewLogs).not.toContainClass("pf-m-inline");
    await expect(viewLogs).toHaveCSS("text-decoration-line", "none");
    expect(Math.abs((await centreY(viewLogs)) - (await centreY(settingsToggle)))).toBeLessThanOrEqual(2);
});

// The picker in the title's place, measured and driven in the browser. The fake's AddAdapter brings the second and
// third adapters.
test("two adapters: the picker keeps the title's face and the focus, the address shows once, and the Power switch sits on the title's line", async ({
    page,
    mock,
}) => {
    skipOnReal("AddAdapter is the fake's");
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    const picker = card.getByTestId("adapter-picker");
    const power = toggleOf(card.locator("#adapter-power"));
    // the picker's own options: the timeout selects' native options carry the role too, without the attribute
    const options = frame.locator('[role="option"]');
    const monoAddresses = options.locator(".pf-v6-c-menu__item-description .pf-v6-u-font-family-monospace");
    const addAdapter = (adapter: { name: string; alias: string }): void => {
        mock.call(TEMPLATE_PATH, TEMPLATE_IFACE, "AddAdapter", "ss", adapter.name, adapter.alias);
    };
    const removeAdapter = (adapter: { name: string }): void => {
        mock.call(TEMPLATE_PATH, TEMPLATE_IFACE, "RemoveAdapterWithDevices", "s", adapter.name);
    };
    const titleFont = await fontOf(card.getByTestId("adapter-name"));
    const titleLeft = await leftOf(card.getByTestId("adapter-name"));
    const address = (await card.getByTestId("adapter-address").textContent()) ?? "";

    addAdapter(SECOND_ADAPTER);
    const secondAddress = v.parse(v.string(), mock.value(`/org/bluez/${SECOND_ADAPTER.name}`, ADAPTER_IFACE, "Address"));
    await expect(picker).toHaveText(SYSTEM_NAME);
    await expect(picker).toHaveAccessibleName(`Adapter: ${SYSTEM_NAME}`);
    expect(await fontOf(picker)).toBe(titleFont);
    expect(Math.abs((await leftOf(picker)) - titleLeft)).toBeLessThanOrEqual(1);
    await expect(card.getByText(address)).toHaveCount(1);
    // the switch's 14 px text sits on the baseline of the picker's 24 px text, which puts their centres 2 px apart
    expect(Math.abs((await centreY(power)) - (await centreY(picker)))).toBeLessThanOrEqual(3);
    await expect(picker).toHaveAttribute("aria-haspopup", "listbox");

    await picker.click();
    await expect(frame.getByRole("listbox", { name: "Adapter" })).toBeVisible();
    await expect(options.locator(".pf-v6-c-menu__item-text")).toHaveText([SYSTEM_NAME, SECOND_ADAPTER.alias]);
    await expect(monoAddresses).toHaveText([address, secondAddress]);

    await options.nth(1).click();
    await expect(picker).toHaveText(SECOND_ADAPTER.alias);
    await expect(picker).toHaveAccessibleName(`Adapter: ${SECOND_ADAPTER.alias}`);
    await expect(card.getByTestId("adapter-address")).toHaveText(secondAddress);
    await expect(picker).toBeFocused();
    await picker.click();
    await options.nth(0).click();
    await expect(picker).toHaveText(SYSTEM_NAME);
    await expect(picker).toBeFocused();

    // an adapter arriving under the open menu closes it
    await picker.click();
    await expect(options).toHaveCount(2);
    addAdapter(THIRD_ADAPTER);
    await expect(options).toHaveCount(0);

    // the selected adapter leaves under the open menu while its own option holds the focus
    await picker.click();
    await options.nth(2).click();
    await expect(picker).toHaveText(THIRD_ADAPTER.alias);
    await picker.click();
    await page.keyboard.press("ArrowUp");
    await expect(options.nth(2)).toBeFocused();
    removeAdapter(THIRD_ADAPTER);
    await expect(options).toHaveCount(0);
    await expect(picker).toHaveText(SYSTEM_NAME);
    await expect(picker).toBeFocused();

    // the open state goes with the second adapter: back, the picker starts closed
    await picker.click();
    await expect(options).toHaveCount(2);
    removeAdapter(SECOND_ADAPTER);
    await expect(picker).toHaveCount(0);
    addAdapter(SECOND_ADAPTER);
    await expect(picker).toBeVisible();
    await expect(options).toHaveCount(0);

    removeAdapter(SECOND_ADAPTER);
    await expect(picker).toHaveCount(0);
});

test("the ready page, settings open, has no serious or critical axe violations", async ({ page }) => {
    await openSettings(pageFrame(page).getByTestId("adapter-card"));

    await expectAccessible(page);
});

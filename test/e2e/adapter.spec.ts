// The adapter card, the scan bar and the host state against BlueZ: the fake (00_adapter.py's hci0, "Test box",
// 00:01:02:03:04:05) or the VM's real one, whose alias and address the first test reads back. The tests share one
// page and run in order; what arms the fake skips on the VM lane with its reason.
import type { Locator } from "@playwright/test";
import * as v from "valibot";
import { expect, expectAccessible, pageFrame, skipOnReal, test, toggleOf } from "./fixtures";

const ADAPTER = "hci0";
const ADAPTER_PATH = "/org/bluez/hci0";
const ADAPTER_IFACE = "org.bluez.Adapter1";
const TEMPLATE_PATH = "/";
const TEMPLATE_IFACE = "org.bluez.Mock";
const SYSTEM_NAME = "Test box";
const COUNTDOWN = /^(\d+) s left$/;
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

function secondsLeft(text: string | null): number {
    return Number(COUNTDOWN.exec(text ?? "")?.[1] ?? Number.NaN);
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
    await expect.poll(async () => secondsLeft(await countdown.textContent())).toBeLessThan(first);

    await bar.locator('[data-action="stop-scan"]').click();
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect.poll(() => bluez.property(ADAPTER_PATH, ADAPTER_IFACE, "Discovering")).toBe("b false");
});

test("a scan BlueZ runs without the page shows as not ours, with Scan still offered", async ({ page, mock }) => {
    skipOnReal("Discovering set from outside is the fake's; a real discovery ends with its D-Bus client");
    const bar = pageFrame(page).getByTestId("scan-bar");

    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "true");
    await expect(bar).toHaveAttribute("data-status", "scanning");
    await expect(bar).toHaveAttribute("data-ours", "false");
    await expect(bar.locator('[data-action="scan"]')).toBeEnabled();
    await expect(bar.getByTestId("scan-countdown")).toHaveCount(0);

    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
});

test("powering off while scanning returns the bar to idle without an alert", async ({ page, bluez }) => {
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

test("the page says so when the adapter goes, and is ready again when one returns", async ({ page, mock }) => {
    skipOnReal("RemoveAdapterWithDevices and AddAdapter are the fake's");
    const frame = pageFrame(page);
    const state = frame.getByTestId("host-state");

    mock.call(TEMPLATE_PATH, TEMPLATE_IFACE, "RemoveAdapterWithDevices", "s", ADAPTER);
    await expect(state).toHaveAttribute("data-state", "no-adapter");
    await expect(frame.getByText("No Bluetooth adapter found")).toBeVisible();
    await expect(frame.getByTestId("adapter-card")).toHaveCount(0);

    mock.call(TEMPLATE_PATH, TEMPLATE_IFACE, "AddAdapter", "ss", ADAPTER, SYSTEM_NAME);
    await expect(state).toHaveAttribute("data-state", "ready");
    const card = frame.getByTestId("adapter-card");
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(card.getByTestId("adapter-name")).toHaveText(SYSTEM_NAME);
});

test("the ready page, settings open, has no serious or critical axe violations", async ({ page }) => {
    await openSettings(pageFrame(page).getByTestId("adapter-card"));

    await expectAccessible(page);
});

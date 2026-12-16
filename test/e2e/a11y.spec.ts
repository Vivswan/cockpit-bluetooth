// axe over the host states the fakes reach today: ready (adapter card and scan bar), radio switched off, no
// adapter, and with nobody owning org.bluez: stopped, running but not answering, not installed, then the recovery
// to ready. Zero serious or critical violations is the bar, with axe shown to have scanned the page frame; every
// exposed control has an accessible name; Tab reaches the adapter card's controls and the scan button. The smoke
// spec checks the first paint for serious and critical violations. The device list and the details drawer join this
// file once the page has them.
import AxeBuilder from "@axe-core/playwright";
import type { FrameLocator, Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Cockpit names each page frame cockpit1:<host>/<package>; the shell keeps other frames mounted beside it.
const FRAME_NAME = "cockpit1:localhost/bluetooth";
const PAGE_FRAME = `iframe[name="${FRAME_NAME}"]`;
const ADAPTER = "/org/bluez/hci0";
const ADAPTER_NAME = "hci0";
const ADAPTER_ALIAS = "Test box";
const ADAPTER_IFACE = "org.bluez.Adapter1";
const BLUEZ_MOCK_IFACE = "org.bluez.Mock";
const DBUSMOCK_IFACE = "org.freedesktop.DBus.Mock";
const UNIT = "/org/freedesktop/systemd1/unit/bluetooth_service";
const UNIT_IFACE = "org.freedesktop.systemd1.Unit";
const DEVICES = [
    ["00:11:22:33:44:01", "Example Keyboard"],
    ["00:11:22:33:44:02", "Example Headset"],
] as const;
const SEVERE = new Set(["serious", "critical"]);
// The roles the page's controls carry; an exposed element of any of them needs a name.
const CONTROL_ROLES = ["button", "link", "switch", "checkbox", "combobox", "textbox"] as const;
const MAX_TABS = 20;

test.describe.configure({ mode: "serial" });

/**
 * The page frame is accessible: axe ran inside it (a `frame-tested` pass names the iframe; a frame axe could not
 * reach lands under `incomplete` with no violations, which is no pass), found nothing serious or critical, and
 * every exposed control has an accessible name.
 */
async function expectAccessible(page: Page): Promise<void> {
    const scan = await new AxeBuilder({ page }).include(PAGE_FRAME).analyze();
    const testedFrames = (scan.passes.find((result) => result.id === "frame-tested")?.nodes ?? []).map((node) =>
        node.target.flat().join(" "),
    );
    expect(testedFrames, "axe did not scan the page frame").toContainEqual(expect.stringContaining("cockpit1"));

    const severe = scan.violations
        .filter((violation) => SEVERE.has(violation.impact ?? ""))
        .map((violation) => violation.id);
    expect(severe).toEqual([]);

    const frame = page.frameLocator(PAGE_FRAME);
    for (const role of CONTROL_ROLES) {
        for (const control of await frame.getByRole(role).all()) {
            await expect(control).toHaveAccessibleName(/\S/);
        }
    }
}

/** What Tab must reach in the ready state: the adapter card's controls, then the scan button. */
function readyControls(frame: FrameLocator): Locator[] {
    return [
        frame.getByRole("switch", { name: "Power" }),
        frame.getByRole("button", { name: /^Adapter settings/ }),
        frame.getByRole("button", { name: "View logs" }),
        frame.getByRole("button", { name: "Scan for devices" }),
    ];
}

function setPowered(mock: { call: (...args: string[]) => string }, powered: boolean): void {
    mock.call(
        ADAPTER,
        DBUSMOCK_IFACE,
        "UpdateProperties",
        "sa{sv}",
        ADAPTER_IFACE,
        "1",
        "Powered",
        "b",
        String(powered),
    );
}

function setUnit(
    systemd: { call: (...args: string[]) => string },
    property: "ActiveState" | "LoadState",
    value: string,
): void {
    systemd.call(UNIT, DBUSMOCK_IFACE, "UpdateProperties", "sa{sv}", UNIT_IFACE, "1", property, "s", value);
}

test("ready: the adapter card with its settings open, and the scan bar", async ({ page }) => {
    await page.goto("/bluetooth");
    const frame = page.frameLocator(PAGE_FRAME);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
    await expect(frame.getByTestId("scan-bar")).toBeVisible();
    // The settings fold their controls away as hidden; open, they are exposed to axe and to the name check.
    await frame.getByRole("button", { name: /^Adapter settings/ }).click();
    await expect(frame.getByRole("button", { name: "Rename" })).toBeVisible();

    await expectAccessible(page);
});

test("Tab reaches the adapter card's controls and the scan button", async ({ page }) => {
    const frame = page.frameLocator(PAGE_FRAME);
    const focused = frame.locator(":focus");
    const waiting = new Set(readyControls(frame));
    // A click on the heading sets the keyboard's starting point at the top of the page frame.
    await frame.getByRole("heading", { name: "Bluetooth", exact: true }).click();

    for (let tab = 0; tab < MAX_TABS && waiting.size > 0; tab += 1) {
        await page.keyboard.press("Tab");
        for (const control of waiting) {
            if ((await control.and(focused).count()) === 1) waiting.delete(control);
        }
    }

    expect([...waiting].map(String), "Tab never reached these controls").toEqual([]);
});

test("radio switched off", async ({ page, mock, rfkill }) => {
    const frame = page.frameLocator(PAGE_FRAME);
    rfkill.set({ soft: true, hard: false });
    // bluetoothd reports a blocked adapter as powered off; the page re-reads the switch on that change.
    setPowered(mock, false);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "radio-off");
    await expect(frame.getByTestId("radio-off")).toBeVisible();

    await expectAccessible(page);

    rfkill.set({ soft: false, hard: false });
    setPowered(mock, true);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
});

test("no adapter", async ({ page, mock }) => {
    const frame = page.frameLocator(PAGE_FRAME);
    mock.call("/", BLUEZ_MOCK_IFACE, "RemoveAdapterWithDevices", "s", ADAPTER_NAME);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-adapter");

    await expectAccessible(page);

    mock.call("/", BLUEZ_MOCK_IFACE, "AddAdapter", "ss", ADAPTER_NAME, ADAPTER_ALIAS);
    for (const [address, alias] of DEVICES) {
        mock.call("/", BLUEZ_MOCK_IFACE, "AddDevice", "sss", ADAPTER_NAME, address, alias);
    }
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
});

test.describe("nobody owns org.bluez", () => {
    test.beforeAll(({ mock }) => {
        mock.releaseName();
    });

    test.afterAll(({ mock, systemd }) => {
        setUnit(systemd, "LoadState", "loaded");
        setUnit(systemd, "ActiveState", "inactive");
        mock.claimName();
    });

    test("the service is stopped", async ({ page }) => {
        const frame = page.frameLocator(PAGE_FRAME);
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");
        await expect(frame.getByRole("button", { name: "Start Bluetooth service" })).toBeVisible();

        await expectAccessible(page);
    });

    test("the service runs but does not answer", async ({ page, systemd }) => {
        const frame = page.frameLocator(PAGE_FRAME);
        setUnit(systemd, "ActiveState", "active");
        await expect(frame.getByText("The Bluetooth service is unavailable.")).toBeVisible();

        await expectAccessible(page);
    });

    test("the service is not installed", async ({ page, systemd }) => {
        const frame = page.frameLocator(PAGE_FRAME);
        setUnit(systemd, "ActiveState", "inactive");
        setUnit(systemd, "LoadState", "not-found");
        await expect(frame.getByText("Bluetooth support is not installed")).toBeVisible();

        await expectAccessible(page);
    });
});

test("back to ready once org.bluez is owned again", async ({ page }) => {
    await expect(page.frameLocator(PAGE_FRAME).getByTestId("host-state")).toHaveAttribute("data-state", "ready");

    await expectAccessible(page);
});

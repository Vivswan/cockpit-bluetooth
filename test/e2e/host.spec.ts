// The host state's recovery actions against what the session may do. A plain user (HARNESS_USER=limited) gets the
// admin-access tier on Unblock and on Start: the alert offers Cockpit's administrative-access switch; Unblock's sits
// one page gutter under the banner. Root's Unblock clears a software block through rfkill and the page reads the
// switch again at once; a hardware block offers no Unblock. A switch flipped while the adapter is already off, with no
// Powered change to read on, reaches the page within its recheck interval. Root's Start starts the unit, and the page
// is ready once org.bluez is owned again. View logs opens Cockpit's own journal page filtered to bluetooth.service. On
// the VM lane the block is the server's real rfkill; the stopped unit never shows there, since the page's channel
// activates it, so those rows skip.
import type { Locator } from "@playwright/test";
import { atViewport, expect, lane, pageFrame, setUnit, skipOnReal, test, UNIT_IFACE, UNIT_PATH } from "./fixtures";

const ADAPTER_NAME = "hci0";
const ADMIN_ACCESS = "Turn on administrative access";
const NO_PERMISSION = "You don't have permission for this action.";
const UNBLOCK = '[data-action="unblock"]';

test.describe.configure({ mode: "serial" });

/**
 * The space between the radio-off banner's bottom edge and `alert`'s top edge, with the page column's own row gap
 * as the rhythm to hold it to; both read in one evaluate, from one layout.
 */
function gapUnderBanner(alert: Locator): Promise<{ readonly gap: number; readonly gutter: number }> {
    return alert.evaluate((node) => {
        const banner = document.querySelector('[data-testid="radio-off"]');
        const column = document.querySelector(".pf-v6-l-stack.pf-m-gutter");
        if (banner === null || column === null) throw new Error("the banner or the page column is not rendered");

        return {
            gap: node.getBoundingClientRect().top - banner.getBoundingClientRect().bottom,
            gutter: Number.parseFloat(getComputedStyle(column).rowGap),
        };
    });
}

test.beforeAll(async ({ sharedPage }) => {
    await sharedPage.goto("/bluetooth");
});

test.describe("a software block on the radio", () => {
    test.beforeAll(({ bluez, rfkill }) => {
        rfkill.set({ soft: true, hard: false });
        // bluetoothd reports a blocked adapter as powered off; the page re-reads the switch on that change.
        bluez.setAdapterProperty(ADAPTER_NAME, "Powered", false);
    });

    test.afterAll(({ bluez, rfkill }) => {
        rfkill.set({ soft: false, hard: false });
        bluez.setAdapterProperty(ADAPTER_NAME, "Powered", true);
    });

    test("the banner offers Unblock", async ({ page }) => {
        const frame = pageFrame(page);

        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "radio-off");
        await expect(frame.getByTestId("radio-off").locator(UNBLOCK)).toBeVisible();
    });

    test("a plain user's Unblock gets the administrative-access switch, one page gutter under the banner", async ({
        page,
        sessionUser,
    }) => {
        test.skip(sessionUser !== "limited", "the admin-access tier needs a session without administrative access");
        const frame = pageFrame(page);

        await frame.getByTestId("radio-off").locator(UNBLOCK).click();

        const alert = frame.getByTestId("action-alert").filter({ hasText: "Unblock" });
        await expect(alert).toContainText(NO_PERMISSION);
        await expect(alert.getByRole("button", { name: ADMIN_ACCESS })).toBeVisible();

        await test.step("the alert sits one page gutter under the banner, at 2000, 1280 and 900", async () => {
            for (const width of [2000, 1280, 900]) {
                await atViewport(page, { width, height: 720 }, async () => {
                    const rhythm = await gapUnderBanner(alert);
                    expect(rhythm.gutter, `the page column's gutter at ${width}`).toBeGreaterThan(0);
                    expect(rhythm.gap, `the gap under the banner at ${width}`).toBeCloseTo(rhythm.gutter, 0);
                });
            }
        });
    });

    test("root's Unblock clears the block, and the page reads the switch again", async ({
        page,
        rfkill,
        sessionUser,
    }) => {
        test.skip(sessionUser !== "root", "rfkill unblock needs administrative access");
        const frame = pageFrame(page);

        await frame.getByTestId("radio-off").locator(UNBLOCK).click();

        await expect.poll(() => rfkill.read().soft).toBe(false);
        // bluetoothd powers the adapter on now; the fake leaves Powered alone, and the switch alone decides.
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
    });
});

test("a hardware block offers no Unblock", async ({ page, bluez, rfkill }) => {
    skipOnReal("a hardware block is the machine's own; the fake's switch file alone can set it");
    const frame = pageFrame(page);
    // The software block's restore has landed: the page is ready and the card powered before the next block.
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
    await expect(frame.getByTestId("adapter-card")).toHaveAttribute("data-powered", "true");

    rfkill.set({ soft: false, hard: true });
    bluez.setAdapterProperty(ADAPTER_NAME, "Powered", false);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "radio-off");

    await expect(frame.getByTestId("radio-off")).toBeVisible();
    await expect(frame.getByTestId("radio-off").locator(UNBLOCK)).toHaveCount(0);

    rfkill.set({ soft: false, hard: false });
    bluez.setAdapterProperty(ADAPTER_NAME, "Powered", true);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
});

test.describe("a switch flipped while the adapter is already off", () => {
    test.skip(
        lane.real,
        "after an unblock real bluetoothd powers the adapter on by itself; the fake leaves it off, which the last step pins",
    );

    test.beforeAll(({ bluez }) => {
        bluez.setAdapterProperty(ADAPTER_NAME, "Powered", false);
    });

    test.afterAll(({ bluez, rfkill }) => {
        rfkill.set({ soft: false, hard: false });
        bluez.setAdapterProperty(ADAPTER_NAME, "Powered", true);
    });

    test("a block with no Powered change shows the banner within 5 s; lifting it shows the powered-off adapter", async ({
        page,
        rfkill,
    }) => {
        const frame = pageFrame(page);
        await expect(frame.getByTestId("adapter-card")).toHaveAttribute("data-powered", "false");
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");

        rfkill.set({ soft: true, hard: false });

        await expect(frame.getByTestId("radio-off")).toBeVisible({ timeout: 5000 });
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "radio-off");

        rfkill.set({ soft: false, hard: false });

        await expect(frame.getByTestId("radio-off")).toHaveCount(0, { timeout: 5000 });
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
        await expect(frame.getByTestId("adapter-card")).toHaveAttribute("data-powered", "false");
    });
});

test.describe("nobody owns org.bluez", () => {
    // the page's Start state is reachable on a real system only when activation fails; the fake systemd proves it
    test.skip(
        lane.real,
        "org.bluez is D-Bus-activated on the VM: the page's channel starts dbus-org.bluez.service by itself",
    );

    test.beforeAll(({ bluez }) => {
        bluez.releaseName();
    });

    test.afterAll(({ bluez, systemd }) => {
        setUnit(systemd, "ActiveState", "inactive");
        bluez.claimName();
    });

    test("a plain user's Start gets the administrative-access switch", async ({ page, sessionUser }) => {
        test.skip(sessionUser !== "limited", "the admin-access tier needs a session without administrative access");
        const frame = pageFrame(page);
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");

        await frame.getByRole("button", { name: "Start Bluetooth service" }).click();

        const alert = frame.getByTestId("action-alert");
        await expect(alert).toContainText(NO_PERMISSION);
        await expect(alert.getByRole("button", { name: ADMIN_ACCESS })).toBeVisible();
    });

    test("root's Start activates the unit; the page is ready once org.bluez is owned", async ({
        page,
        mock,
        systemd,
        sessionUser,
    }) => {
        test.skip(sessionUser !== "root", "the fake unit refuses StartUnit to anyone but root");
        const frame = pageFrame(page);
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");

        await frame.getByRole("button", { name: "Start Bluetooth service" }).click();

        // A Type=dbus unit: the start job runs until BlueZ owns its name, which the fake's bluetoothd does here.
        await expect(frame.getByText("Starting Bluetooth service...")).toBeVisible();
        await expect.poll(() => systemd.property(UNIT_PATH, UNIT_IFACE, "ActiveState")).toBe('s "activating"');
        mock.claimName();
        await expect.poll(() => systemd.property(UNIT_PATH, UNIT_IFACE, "ActiveState")).toBe('s "active"');
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
    });
});

test("View logs opens Cockpit's journal filtered to bluetooth.service", async ({ page }) => {
    const frame = pageFrame(page);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");

    await frame.locator('[data-action="view-logs"]').first().click();

    await expect(page).toHaveURL(/\/system\/logs#\/\?prio=debug&service=bluetooth\.service$/);
});

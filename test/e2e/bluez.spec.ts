// The page against a BlueZ that goes and comes back. The fake gives its bus name up before the first load, in a
// container of this spec's own, and the page recovers to ready on its own once the name is claimed. On the VM lane
// bluetooth.service is stopped before the load, and the page's own org.bluez channel activates it again
// (dbus-org.bluez.service), so the page is ready with no click. The shell is then loaded a second time: without a
// session bus for the bridge, that second load disconnected the Cockpit session on cockpit 314, 337 and 374 (#35, the
// bridge's own defect in https://github.com/cockpit-project/cockpit/issues/24026), so the harness gives it one.
import { expect, pageFrame, skipOnFake, skipOnReal, test } from "./fixtures";

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ bluez, sharedPage }) => {
    bluez.releaseName();
    await sharedPage.goto("/bluetooth");
});

/** The page is ready after a second shell load too, and the session stayed. */
async function expectReadyAfterReload(page: Parameters<typeof pageFrame>[0]): Promise<void> {
    const frame = pageFrame(page);
    await page.goto("/bluetooth");

    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready", { timeout: 10_000 });
    await expect(page.getByText("Disconnected")).toHaveCount(0);
}

test("loaded with nobody owning org.bluez, the page recovers to ready when the name is claimed, and a second shell load keeps the session", async ({
    page,
    bluez,
}) => {
    skipOnReal("org.bluez is D-Bus-activated on the VM: the page's channel starts dbus-org.bluez.service by itself");
    const frame = pageFrame(page);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");

    bluez.claimName();

    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
    await expectReadyAfterReload(page);
});

test("loaded with bluetoothd stopped, the page's own channel activates it, and a second shell load keeps the session", async ({
    page,
}) => {
    skipOnFake("the fake has no D-Bus activation; the test above claims the name by hand");
    await expect(pageFrame(page).getByTestId("host-state")).toHaveAttribute("data-state", "ready");

    await expectReadyAfterReload(page);
});

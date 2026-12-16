// The page against a fake BlueZ whose bus name goes and comes back: loaded while nobody owns org.bluez, it shows the
// service missing and recovers to ready on its own once the name is claimed. The release comes before the first
// load, in a container of this spec's own. The shell is then loaded a second time: without a session bus for the
// bridge, that second load disconnected the Cockpit session on cockpit 314, 337 and 374 (#35, the bridge's own
// defect in https://github.com/cockpit-project/cockpit/issues/24026), so the harness gives it one.
import { expect, pageFrame, real, test } from "./fixtures";

test.describe.configure({ mode: "serial" });
test.skip(real, "drives the fake BlueZ: its bus name released and claimed");

test.beforeAll(async ({ mock, sharedPage }) => {
    mock.releaseName();
    await sharedPage.goto("/bluetooth");
});

test("loaded with nobody owning org.bluez, the page recovers to ready when the name is claimed, and a second shell load keeps the session", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");

    mock.claimName();

    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");

    await page.goto("/bluetooth");

    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready", { timeout: 10_000 });
    await expect(page.getByText("Disconnected")).toHaveCount(0);
});

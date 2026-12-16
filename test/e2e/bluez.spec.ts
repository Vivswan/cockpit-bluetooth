// The page against a fake BlueZ whose bus name goes and comes back: loaded while nobody owns org.bluez, it shows the
// service missing and recovers to ready on its own once the name is claimed. The release comes before the first
// load, in a container of this spec's own: a page that watched its owner leave and is then reloaded disconnects the
// Cockpit session, as measured in the harness containers on cockpit 314, 337 and 374 (#35).
import { expect, pageFrame, test } from "./fixtures";

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ mock, sharedPage }) => {
    mock.releaseName();
    await sharedPage.goto("/bluetooth");
});

test("loaded with nobody owning org.bluez, the page recovers to ready when the name is claimed", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");

    mock.claimName();

    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
});

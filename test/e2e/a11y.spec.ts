// axe over the host states the fakes reach today: ready (adapter card and scan bar), radio switched off, no
// adapter, and with nobody owning org.bluez: stopped, running but not answering, not installed, then the recovery
// to ready. Zero serious or critical violations is the bar, with axe shown to have scanned the page frame; every
// exposed control has an accessible name; Tab reaches the adapter card's controls and the scan button. The smoke
// spec checks the first paint for serious and critical violations. The details drawer is scanned open on a device
// with services, its title holding focus; the device list's own rows are the devices spec's. The ready page with
// its devices and the radio-off banner with the plain user's Unblock alert are scanned under the dark style too,
// where axe's colour-contrast rule reads the dark tokens; at a phone's width both device cards keep their titles and
// nothing scrolls sideways.
import type { FrameLocator, Locator, Page } from "@playwright/test";
import {
    atViewport,
    type BluezMock,
    expect,
    expectAccessible,
    expectNoHorizontalScroll,
    lane,
    pageFrame,
    setUnit,
    skipOnReal,
    test,
    underTheme,
} from "./fixtures";

const ADAPTER_NAME = "hci0";
const ADAPTER_ALIAS = "Test box";
const BLUEZ_MOCK_IFACE = "org.bluez.Mock";
const DEVICES = [
    ["00:11:22:33:44:01", "Example Keyboard"],
    ["00:11:22:33:44:02", "Example Headset"],
] as const;
// AddFixtureSet's phone offers Audio Source, a profile with Connect and Disconnect; its keyboard has the wake switch;
// its watch is unpaired, so a Pair can be armed on it
const FIXTURE_PHONE = "AA:BB:CC:DD:EE:03";
const FIXTURE_KEYBOARD = "CA:BB:CC:DD:EE:02";
const FIXTURE_WATCH = "CA:BB:CC:DD:EE:04";
// A device of this spec's own: unpaired, with one connectable profile and the wake property, so the drawer shows
// both kinds of action while it pairs
const PAIRING_TABLET = "AA:BB:CC:DD:EE:07";
const UUID_AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb";
// The roles the page's controls carry; an exposed element of any of them needs a name.
const CONTROL_ROLES = ["button", "link", "switch", "checkbox", "combobox", "textbox"] as const;
const MAX_TABS = 20;

// A phone's width: the shell folds its sidebar away, the page frame takes it all, and the tables stack.
const PHONE_WIDTH = { width: 375, height: 800 };

test.describe.configure({ mode: "serial" });

// A timed notice can disappear during the next row's indexed control walk. Each row starts without pairing
// notices, and a notice that stays fails the check. Before the first row the page is not open, so there is nothing
// to close.
test.beforeEach(async ({ page }) => {
    const frame = pageFrame(page);
    if ((await frame.locator("#app").count()) === 0) return;
    const notices = frame.getByTestId("pairing-notice");
    await notices.getByRole("button", { name: /^Close / }).evaluateAll((buttons) => {
        for (const button of buttons) (button as HTMLElement).click();
    });
    await expect(notices).toHaveCount(0);
});
/** The shared axe check over the page frame, then this spec's own: every exposed control has an accessible name. */
async function expectAccessibleAndNamed(page: Page): Promise<void> {
    await expectAccessible(page);

    const frame = pageFrame(page);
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

test("ready: the adapter card with its settings open, and the scan bar", async ({ page }) => {
    await page.goto("/bluetooth");
    const frame = pageFrame(page);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
    await expect(frame.getByTestId("scan-bar")).toBeVisible();
    // The settings fold their controls away as hidden; open, they are exposed to axe and to the name check.
    await frame.getByRole("button", { name: /^Adapter settings/ }).click();
    await expect(frame.getByRole("button", { name: "Rename" })).toBeVisible();

    await expectAccessibleAndNamed(page);
});

test("Tab reaches the adapter card's controls and the scan button", async ({ page }) => {
    const frame = pageFrame(page);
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

// The two-adapter picker: its toggle, the open listbox and its options are controls the one-adapter page never shows.
test("ready: two adapters, the picker open", async ({ page, mock }) => {
    skipOnReal("AddAdapter is the fake's");
    const frame = pageFrame(page);
    const picker = frame.getByTestId("adapter-picker");
    mock.call("/", BLUEZ_MOCK_IFACE, "AddAdapter", "ss", "hci1", "Second box");
    await picker.click();
    await expect(frame.getByRole("listbox", { name: "Adapter" })).toBeVisible();

    await expectAccessibleAndNamed(page);

    await page.keyboard.press("Escape");
    mock.call("/", BLUEZ_MOCK_IFACE, "RemoveAdapterWithDevices", "s", "hci1");
    await expect(picker).toHaveCount(0);
});

/** The paired card and the other-devices card, both filled by the fixture set. */
function deviceCards(frame: FrameLocator): Locator[] {
    return ["paired", "unpaired"].map((group) => frame.locator(`[data-testid="device-card"][data-group="${group}"]`));
}

/** The name button of the row of the device at `address`, which opens its details. */
function nameButton(frame: FrameLocator, address: string): Locator {
    return frame.locator(`[data-testid="device-row"][data-address="${address}"]`).getByTestId("device-name");
}

/** Puts the adapter back with the spec's plain devices, and waits for the ready page. */
async function restoreAdapter(frame: FrameLocator, mock: BluezMock): Promise<void> {
    mock.call("/", BLUEZ_MOCK_IFACE, "AddAdapter", "ss", ADAPTER_NAME, ADAPTER_ALIAS);
    for (const [address, alias] of DEVICES) {
        mock.call("/", BLUEZ_MOCK_IFACE, "AddDevice", "sss", ADAPTER_NAME, address, alias);
    }
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
}

/** Opens Rename on the spec's first plain device, then takes the last adapter away under the open dialog. */
async function renameUnderLeavingAdapter(frame: FrameLocator, mock: BluezMock): Promise<Locator> {
    const [address] = DEVICES[0];
    await frame.locator(`[data-testid="device-row"][data-address="${address}"] [data-action="menu"]`).click();
    await frame.locator('[data-action="rename"]').click();
    const dialog = frame.getByTestId("name-dialog");
    await expect(dialog).toBeVisible();

    mock.call("/", BLUEZ_MOCK_IFACE, "RemoveAdapterWithDevices", "s", ADAPTER_NAME);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-adapter");

    return dialog;
}

/** Opens the details of the device at `address` from its row and waits for the title to hold focus. */
async function openDetails(frame: FrameLocator, address: string): Promise<Locator> {
    await nameButton(frame, address).click();
    const drawer = frame.getByTestId("device-details");
    await expect(drawer.getByRole("heading", { level: 2 })).toBeFocused();

    return drawer;
}

test("device details: Advanced open on a profile's actions, then the wake switch", async ({ page, mock }) => {
    skipOnReal("the fixture set is the fake's");
    const frame = pageFrame(page);
    mock.harness("AddFixtureSet", "s", ADAPTER_NAME);

    const phone = await openDetails(frame, FIXTURE_PHONE);
    await phone.getByRole("button", { name: "Advanced" }).click();
    await expect(phone.locator('[data-action="connect-profile"]')).toBeVisible();
    await expectAccessibleAndNamed(page);

    const keyboard = await openDetails(frame, FIXTURE_KEYBOARD);
    await expect(keyboard.locator('[data-action="wake-allowed"]')).toBeVisible();
    await expectAccessibleAndNamed(page);

    await keyboard.getByRole("button", { name: "Close details" }).click();
    await expect(keyboard.getByRole("heading", { level: 2 })).toHaveCount(0);
    await expect(nameButton(frame, FIXTURE_KEYBOARD)).toBeFocused();
});

test("a row finishing its pairing keeps its menu, offers Details, which opens the drawer, and nothing to cancel", async ({
    page,
    mock,
}) => {
    skipOnReal("armed pairs are the fake's");
    const frame = pageFrame(page);
    const watch = frame.locator(`[data-testid="device-row"][data-address="${FIXTURE_WATCH}"]`);
    const watchPath = `/org/bluez/${ADAPTER_NAME}/dev_${FIXTURE_WATCH.replaceAll(":", "_")}`;
    mock.harness("ArmNextPair", "sss", watchPath, "DisplayPasskey", "123456");
    await watch.locator('[data-action="pair"]').click();
    await expect(frame.getByTestId("pairing-code")).toContainText("123 456");
    mock.harness("MarkPaired", "s", watchPath);
    await expect(watch.getByTestId("device-status")).toContainText("Paired. Finishing...");

    await expect(watch.locator('[data-action="cancel-pairing"]')).toHaveCount(0);
    await expect(watch.locator('[data-action="menu"]')).toHaveCount(1);
    const details = watch.locator('button[data-action="details"]');
    await expect(details).toBeEnabled();
    // The pairing prompt is modal until the pair finishes, so the click is dispatched past its backdrop (the handler
    // behind the button is what this pins), and the drawer's title is read by element, since the modal hides the
    // page from the accessibility tree.
    await details.dispatchEvent("click");
    const drawer = frame.getByTestId("device-details");
    await expect(drawer.locator("h2")).toHaveText("Round watch");

    await expectAccessibleAndNamed(page);

    mock.harness("FinishPair", "s", watchPath);
    await expect(frame.getByTestId("pairing-code")).toHaveCount(0);
    await expect(watch).toHaveAttribute("data-paired", "true");
    await drawer.getByRole("button", { name: "Close details" }).click();
    await expect(drawer.getByRole("heading", { level: 2 })).toHaveCount(0);
});

test("the drawer's profile actions, their retry and the wake switch wait while the shown device pairs", async ({
    page,
    mock,
}) => {
    skipOnReal("armed pairs and FailNext are the fake's");
    const frame = pageFrame(page);
    const tabletPath = `/org/bluez/${ADAPTER_NAME}/dev_${PAIRING_TABLET.replaceAll(":", "_")}`;
    mock.harness(
        "AddDeviceFull",
        "sssa{sv}",
        ADAPTER_NAME,
        PAIRING_TABLET,
        "Pairing tablet",
        "2",
        "UUIDs",
        "as",
        "1",
        UUID_AUDIO_SOURCE,
        "WakeAllowed",
        "b",
        "false",
    );
    const drawer = await openDetails(frame, PAIRING_TABLET);
    await drawer.getByRole("button", { name: "Advanced" }).click();
    const connect = drawer.locator('[data-action="connect-profile"]');
    const menu = drawer.locator(`[data-action="menu"][data-uuid="${UUID_AUDIO_SOURCE}"]`);
    // The menu's Disconnect, read with the menu open, then closed by its toggle again: the toggle itself never disables,
    // so a choice can return the focus to it. Its clicks are dispatched, for the pairing prompt's backdrop below.
    const disconnect = frame.locator('[role="menu"] [data-action="disconnect-profile"] button');
    const expectActions = async (enabled: boolean): Promise<void> => {
        for (const action of [connect, drawer.locator('[data-action="wake-allowed"]')]) {
            await expect(action).toBeEnabled({ enabled });
        }
        await menu.dispatchEvent("click");
        await expect(disconnect).toBeEnabled({ enabled });
        await menu.dispatchEvent("click");
        await expect(disconnect).toHaveCount(0);
    };
    await expectActions(true);

    // A Connect refused as Busy leaves Try again on the profile; the gate takes the retry with the actions. It is read
    // by text: the pairing prompt hides the page from the accessibility tree while it is up.
    mock.harness("FailNext", "ssss", tabletPath, "ConnectProfile", "org.bluez.Error.Busy", "Busy");
    await connect.click();
    const retry = drawer.getByText("Try again", { exact: true });
    await expect(retry).toBeVisible();

    mock.harness("ArmNextPair", "sss", tabletPath, "DisplayPasskey", "654321");
    // The click is dispatched to the Pair button, as the drawer's own controls take theirs here: the gate behind it
    // is what this pins, not the pointer path.
    await nameButton(frame, PAIRING_TABLET)
        .locator("xpath=ancestor::tr")
        .locator('[data-action="pair"]')
        .dispatchEvent("click");
    await expect(frame.getByTestId("pairing-code")).toContainText("654 321");
    await expectActions(false);
    await expect(retry).toHaveCount(0);

    mock.harness("MarkPaired", "s", tabletPath);
    mock.harness("FinishPair", "s", tabletPath);
    await expect(frame.getByTestId("pairing-code")).toHaveCount(0);
    await expectActions(true);
    await expect(retry).toBeVisible();

    await drawer.getByRole("button", { name: "Close details" }).click();
    await expect(drawer.locator("h2")).toHaveCount(0);
});

test("dark style: the ready page with both device cards", async ({ page }) => {
    skipOnReal("the fixture set is the fake's");
    const frame = pageFrame(page);
    // a card renders empty too: a row in each is what puts both tables under axe
    for (const card of deviceCards(frame)) {
        await expect(card.getByTestId("device-row").first()).toBeVisible();
    }

    await underTheme(page, "dark", () => expectAccessibleAndNamed(page));
});

test("375 px: both device cards keep their titles, nothing scrolls sideways, no serious or critical axe violations", async ({
    page,
}) => {
    skipOnReal("the fixture set is the fake's");
    const frame = pageFrame(page);

    await atViewport(page, PHONE_WIDTH, async () => {
        for (const card of deviceCards(frame)) {
            await expect(card.getByTestId("group-count")).toBeVisible();
        }
        await expectNoHorizontalScroll(page);
        await expectAccessibleAndNamed(page);
    });
});

test("radio switched off", async ({ page, bluez, rfkill }) => {
    const frame = pageFrame(page);
    rfkill.set({ soft: true, hard: false });
    // bluetoothd reports a blocked adapter as powered off; the page re-reads the switch on that change.
    bluez.setAdapterProperty(ADAPTER_NAME, "Powered", false);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "radio-off");
    await expect(frame.getByTestId("radio-off")).toBeVisible();

    await expectAccessibleAndNamed(page);

    rfkill.set({ soft: false, hard: false });
    bluez.setAdapterProperty(ADAPTER_NAME, "Powered", true);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
});

test("dark style: the radio-off banner with the plain user's Unblock alert under it", async ({
    page,
    bluez,
    rfkill,
    sessionUser,
}) => {
    test.skip(
        sessionUser !== "limited",
        "the Unblock alert needs the admin-access tier, a session without administrative access",
    );
    const frame = pageFrame(page);
    const alert = frame.getByTestId("action-alert").filter({ hasText: "Unblock" });
    rfkill.set({ soft: true, hard: false });
    bluez.setAdapterProperty(ADAPTER_NAME, "Powered", false);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "radio-off");

    await underTheme(page, "dark", async () => {
        await frame.getByTestId("radio-off").locator('[data-action="unblock"]').click();
        await expect(alert.getByRole("button", { name: "Turn on administrative access" })).toBeVisible();

        await expectAccessibleAndNamed(page);
    });

    await alert.getByRole("button", { name: /^Close/ }).click();
    await expect(alert).toHaveCount(0);
    rfkill.set({ soft: false, hard: false });
    bluez.setAdapterProperty(ADAPTER_NAME, "Powered", true);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");
});

test("no adapter: the last adapter leaving while the drawer holds the focus lands it on the panel's first action", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    skipOnReal("RemoveAdapterWithDevices is the fake's");
    await openDetails(frame, FIXTURE_PHONE);
    mock.call("/", BLUEZ_MOCK_IFACE, "RemoveAdapterWithDevices", "s", ADAPTER_NAME);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-adapter");
    await expect(frame.getByRole("button", { name: "Check again" })).toBeFocused();

    await expectAccessibleAndNamed(page);

    await restoreAdapter(frame, mock);
});

test("no adapter: a row's dialog closing after the list left lands the focus on the panel's first action", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    skipOnReal("RemoveAdapterWithDevices is the fake's");
    const dialog = await renameUnderLeavingAdapter(frame, mock);
    await dialog.locator('[data-action="cancel"]').click();
    await expect(frame.getByRole("button", { name: "Check again" })).toBeFocused();

    await restoreAdapter(frame, mock);
});

test("no adapter: a row's dialog cancelled after the adapter came back lands the focus on the new list's search field", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    skipOnReal("RemoveAdapterWithDevices is the fake's");
    const dialog = await renameUnderLeavingAdapter(frame, mock);
    await restoreAdapter(frame, mock);
    // the opener left with the old list; the new list owes nothing, so the page's rule lands the focus
    await dialog.locator('[data-action="cancel"]').click();
    await expect(frame.locator("#device-search")).toBeFocused();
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
        setUnit(systemd, "LoadState", "loaded");
        setUnit(systemd, "ActiveState", "inactive");
        bluez.claimName();
    });

    test("the service is stopped", async ({ page }) => {
        const frame = pageFrame(page);
        await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "no-service");
        await expect(frame.getByRole("button", { name: "Start Bluetooth service" })).toBeVisible();

        await expectAccessibleAndNamed(page);
    });

    test("the service runs but does not answer", async ({ page, systemd }) => {
        const frame = pageFrame(page);
        setUnit(systemd, "ActiveState", "active");
        await expect(frame.getByText("Bluetooth service is unavailable")).toBeVisible();

        await expectAccessibleAndNamed(page);
    });

    test("the service is not installed", async ({ page, systemd }) => {
        const frame = pageFrame(page);
        setUnit(systemd, "ActiveState", "inactive");
        setUnit(systemd, "LoadState", "not-found");
        await expect(frame.getByText("Bluetooth support is not installed")).toBeVisible();

        await expectAccessibleAndNamed(page);
    });
});

test("back to ready once org.bluez is owned again", async ({ page }) => {
    skipOnReal("org.bluez is D-Bus-activated on the VM: the page's channel starts dbus-org.bluez.service by itself");
    await expect(pageFrame(page).getByTestId("host-state")).toHaveAttribute("data-state", "ready");

    await expectAccessibleAndNamed(page);
});

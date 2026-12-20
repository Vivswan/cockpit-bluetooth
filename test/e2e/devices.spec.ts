// The device list against the fake BlueZ. AddFixtureSet's five devices (the audio, input, phone, wearable and other
// badges) join 00_adapter.py's two; the tests share one page and run in order, and nothing arrives on its own: the one
// test that wants nearby devices arms them itself.
import type { FrameLocator, Locator } from "@playwright/test";
import {
    addDevice,
    atViewport,
    centreY,
    devicePath,
    deviceRow,
    expect,
    expectAccessible,
    expectNoHorizontalScroll,
    leftOf,
    pageFrame,
    rightOf,
    rowsOf,
    skipOnReal,
    test,
    toggleOf,
} from "./fixtures";

const ADAPTER = "hci0";
const DEVICE_IFACE = "org.bluez.Device1";
const BLUEZ_MOCK_IFACE = "org.bluez.Mock";

// AddFixtureSet's devices, by what they are to the page
const SPEAKER = "AA:BB:CC:DD:EE:01";
const KEYBOARD = "CA:BB:CC:DD:EE:02";
const PHONE = "AA:BB:CC:DD:EE:03";
const WATCH = "CA:BB:CC:DD:EE:04";
const GADGET = "AA:BB:CC:DD:EE:05";

// A device bluetoothd knows by address alone, added where a test wants an unnamed one
const NAMELESS = "AA:BB:CC:DD:EE:06";

// A connected device for the details drawer, added after the row counts are done with
const HEADSET = "AA:BB:CC:DD:EE:08";

const UUID_AUDIO_SINK = "0000110b-0000-1000-8000-00805f9b34fb";
const UUID_HANDS_FREE = "0000111e-0000-1000-8000-00805f9b34fb";
const UUID_HID_OVER_GATT = "00001812-0000-1000-8000-00805f9b34fb";

// The fixture set plus 00_adapter.py's Example Keyboard and Example Headset
const FIXTURE_ROWS = 7;

const NEARBY = 3;
const LONG_NAMED = "AA:BB:CC:DD:EE:10";

// An alias with a line break in it, longer than any name cell, as a device or a rename may send one
const BROKEN_LINE = "AA:BB:CC:DD:EE:12";

const BROKEN_LINE_ALIAS =
    "Kitchen speaker on the shelf by the window, the one that plays the morning news\nand the evening concert";
const LONG_NAME = "Conference room ceiling speaker array with subwoofer unit 7A";
const SELF_NAMED = "AA:BB:CC:DD:EE:11";
const UNNAMED = Array.from({ length: 20 }, (_, i) => `AA:BB:CC:DD:F0:${(i + 1).toString(16).padStart(2, "0")}`);

// The frame is narrower than PatternFly's md breakpoint: the panel takes the whole width and the table stacks
const NARROW = { width: 900, height: 800 };

// A wide frame: the panel takes a third of the drawer beside the table, which keeps its columns
const WIDE = { width: 2000, height: 1000 };

// A phone's width: the shell's navigation folds to a bottom bar and the stacked rows have the frame's whole width
const PHONE_WIDTH = { width: 375, height: 800 };

// PatternFly shows a tooltip 300 ms after the pointer enters its trigger; a wait past that proves one absent
const TOOLTIP_SETTLE_MS = 500;

test.describe.configure({ mode: "serial" });
skipOnReal("the fixture set is the fake's");

test.beforeAll(async ({ sharedPage }) => {
    await sharedPage.goto("/bluetooth");
});

/** How many times `text` occurs in the row's own text. */
function timesShown(row: Locator, text: string): Promise<number> {
    return row.evaluate((node, needle) => (node.textContent ?? "").split(needle).length - 1, text);
}

/** One of the two cards: the paired devices, or the other (unpaired) ones. */
function card(frame: FrameLocator, name: "paired" | "unpaired"): Locator {
    return frame.locator(`[data-testid="device-card"][data-group="${name}"]`);
}

/** Opens the row's menu and picks the item with `action`; the menu renders in a portal, outside the row. */
async function pickMenuItem(frame: FrameLocator, device: Locator, action: string): Promise<void> {
    await device.locator('[data-action="menu"]').click();
    await frame.locator(`[data-action="${action}"]`).click();
}

/** Opens the device's details through its menu, until the title holds focus. */
async function openDetails(frame: FrameLocator, device: Locator): Promise<void> {
    await pickMenuItem(frame, device, "details");
    await expect(frame.locator("#device-details-title")).toBeFocused();
}

/** Closes the details with their close button, until the panel's contents are gone. */
async function closeDetails(frame: FrameLocator): Promise<void> {
    await frame.getByRole("button", { name: "Close details" }).click();
    await expect(frame.locator("#device-details-title")).toHaveCount(0);
}

/** The adapter card and the device's first cell start inside the page frame's own viewport, whatever the drawer did. */
async function expectLeftEdgesInsideFrame(frame: FrameLocator, device: Locator): Promise<void> {
    expect(await leftOf(frame.getByTestId("adapter-card"))).toBeGreaterThanOrEqual(0);
    expect(await leftOf(device.locator("td").first())).toBeGreaterThanOrEqual(0);
}

// Paired devices and the other ones are two cards, each named by its heading with its count; a scan finds devices
// not yet paired, so its controls sit in the Other card's header alone.
test("the fixture set fills both cards, connected first then by name; Scan is the Other card's", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    await expect(frame.getByTestId("host-state")).toHaveAttribute("data-state", "ready");

    mock.harness("AddFixtureSet", "s", ADAPTER);
    await expect(frame.getByTestId("device-row")).toHaveCount(FIXTURE_ROWS);
    await expect(frame.getByRole("heading", { name: "Paired devices (3)" })).toBeVisible();
    await expect(frame.getByRole("heading", { name: "Other devices (4)" })).toBeVisible();
    await expect(card(frame, "paired").getByTestId("group-count")).toHaveAttribute("data-count", "3");
    await expect(card(frame, "unpaired").getByTestId("group-count")).toHaveAttribute("data-count", "4");
    await expect(card(frame, "unpaired").getByTestId("scan-bar").locator('[data-action="scan"]')).toBeVisible();
    await expect(card(frame, "paired").getByTestId("scan-bar")).toHaveCount(0);

    const kinds: readonly (readonly [address: string, kind: string])[] = [
        [SPEAKER, "audio"],
        [KEYBOARD, "input"],
        [PHONE, "phone"],
        [WATCH, "wearable"],
        [GADGET, "other"],
    ];
    for (const [address, kind] of kinds) {
        await expect(deviceRow(page, address).getByTestId("kind-badge")).toHaveAttribute("data-kind", kind);
    }

    // the connected keyboard leads its card; the rest follow by name
    const paired = rowsOf(card(frame, "paired"));
    await expect(paired.nth(0)).toHaveAttribute("data-address", KEYBOARD);
    await expect(paired.nth(1)).toHaveAttribute("data-address", PHONE);
    await expect(paired.nth(2)).toHaveAttribute("data-address", SPEAKER);
});

// The main button holds the labels a row shows at rest and sizes itself by the widest; its name is the shown label alone.
test("a row says what its device is doing and offers the next step, by name", async ({ page }) => {
    const keyboard = deviceRow(page, KEYBOARD);
    await expect(keyboard.getByTestId("device-status")).toContainText("Connected");
    await expect(keyboard.getByTestId("device-status")).toContainText("Trusted");
    await expect(keyboard.locator('[data-action="disconnect"]')).toBeVisible();
    await expect(keyboard.locator('[data-action="disconnect"]')).toHaveAccessibleName("Disconnect");

    const speaker = deviceRow(page, SPEAKER);
    await expect(speaker.getByTestId("device-status")).toContainText("Disconnected");
    await expect(speaker.locator('[data-action="connect"]')).toBeVisible();
    await expect(speaker.locator('[data-action="connect"]')).toHaveAccessibleName("Connect");

    await expect(deviceRow(page, WATCH).locator('[data-action="pair"]')).toBeVisible();
    await expect(deviceRow(page, WATCH).locator('[data-action="pair"]')).toHaveAccessibleName("Pair");
});

test("Connect and Disconnect call the device; the row follows", async ({ page, mock }) => {
    const speaker = deviceRow(page, SPEAKER);

    await speaker.locator('[data-action="connect"]').click();
    await expect(speaker).toHaveAttribute("data-connected", "true");
    await expect.poll(() => mock.property(devicePath(SPEAKER), DEVICE_IFACE, "Connected")).toBe("b true");

    await speaker.locator('[data-action="disconnect"]').click();
    await expect(speaker).toHaveAttribute("data-connected", "false");
    await expect.poll(() => mock.property(devicePath(SPEAKER), DEVICE_IFACE, "Connected")).toBe("b false");
});

test("a refused connect shows its tier under the row; Try again repeats the attempt", async ({ page, mock }) => {
    const speaker = deviceRow(page, SPEAKER);
    // the failure shows in the row right under the device's own
    const alert = speaker.locator("xpath=following-sibling::tr[1]").getByTestId("action-alert");

    const path = devicePath(SPEAKER);
    mock.harness("FailNext", "ssss", path, "Connect", "org.bluez.Error.Failed", "br-connection-profile-unavailable");
    await speaker.locator('[data-action="connect"]').click();
    await expect(alert).toContainText(
        "Connect Kitchen speaker: This device offers no service this system can connect to.",
    );
    await expect(alert.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expect(speaker).toHaveAttribute("data-connected", "false");
    await alert.getByRole("button", { name: /^Close/ }).click();
    await expect(alert).toHaveCount(0);

    mock.harness("FailNext", "ssss", path, "Connect", "org.bluez.Error.Busy", "Busy");
    await speaker.locator('[data-action="connect"]').click();
    await expect(alert).toContainText("Connect Kitchen speaker: Bluetooth is busy.");
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(speaker).toHaveAttribute("data-connected", "true");
    await expect(alert).toHaveCount(0);

    await speaker.locator('[data-action="disconnect"]').click();
    await expect(speaker).toHaveAttribute("data-connected", "false");
});

test("a battery reading brings the column; its removal takes it away", async ({ page, mock }) => {
    const frame = pageFrame(page);
    const keyboard = deviceRow(page, KEYBOARD);

    mock.harness("AddBattery", "sys", devicePath(KEYBOARD), "77", "");
    await expect(keyboard.getByTestId("device-battery")).toHaveText("77%");
    mock.harness("AddBattery", "sys", devicePath(KEYBOARD), "12", "");
    await expect(keyboard.getByTestId("device-battery")).toHaveText("12%");

    mock.harness("RemoveBattery", "s", devicePath(KEYBOARD));
    await expect(frame.getByTestId("device-battery")).toHaveCount(0);
});

test("signal readings show during the page's own scan only, and go with it", async ({ page, mock }) => {
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");
    const watch = deviceRow(page, WATCH);
    const path = devicePath(WATCH);

    await bar.locator('[data-action="scan"]').click();
    await expect(bar).toHaveAttribute("data-status", "scanning");
    mock.harness("SetRSSI", "sn", path, "-60");
    await expect(watch.getByTestId("device-signal")).toHaveText("-60 dBm");

    await bar.locator('[data-action="stop-scan"]').click();
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect(frame.getByTestId("device-signal")).toHaveCount(0);

    // a scan another application runs reports readings too; the column stays away. The Trusted change after the
    // report shows the page has taken in everything up to it.
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "true");
    await expect(bar).toHaveAttribute("data-ours", "false");
    mock.harness("SetRSSI", "sn", path, "-55");
    mock.call(path, "org.freedesktop.DBus.Properties", "Set", "ssv", DEVICE_IFACE, "Trusted", "b", "true");
    await expect(watch).toHaveAttribute("data-trusted", "true");
    await expect.poll(() => mock.property(path, DEVICE_IFACE, "RSSI")).toBe("n -55");
    await expect(frame.getByTestId("device-signal")).toHaveCount(0);

    mock.call(path, "org.freedesktop.DBus.Properties", "Set", "ssv", DEVICE_IFACE, "Trusted", "b", "false");
    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await expect(bar).toHaveAttribute("data-status", "idle");
    await expect(watch).toHaveAttribute("data-trusted", "false");
});

test("nearby devices come with a scan and go after it", async ({ page, mock }) => {
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");
    const rows = frame.getByTestId("device-row");

    mock.harness("ArmNearby", "uuu", String(NEARBY), "100", "400");
    await bar.locator('[data-action="scan"]').click();
    await expect(rows).toHaveCount(FIXTURE_ROWS + NEARBY);
    await expect(frame.getByTestId("device-name").filter({ hasText: "Nearby speaker" })).toBeVisible();

    await bar.locator('[data-action="stop-scan"]').click();
    await expect(rows).toHaveCount(FIXTURE_ROWS);
    mock.harness("DisarmNearby", "");
});

test("Trust and Block through the menu; Block asks first; Unblock is the main action", async ({ page, mock }) => {
    const frame = pageFrame(page);
    const phone = deviceRow(page, PHONE);
    const path = devicePath(PHONE);

    await pickMenuItem(frame, phone, "trust");
    await expect(phone).toHaveAttribute("data-trusted", "true");
    await expect(phone.getByTestId("device-status")).toContainText("Trusted");
    await expect.poll(() => mock.property(path, DEVICE_IFACE, "Trusted")).toBe("b true");

    const confirm = frame.getByTestId("confirm-dialog");
    await pickMenuItem(frame, phone, "block");
    await expect(confirm).toContainText("Block Example phone?");
    await expect(confirm).toContainText(PHONE);
    await confirm.locator('[data-action="cancel"]').click();
    await expect(confirm).toHaveCount(0);
    await expect(phone).toHaveAttribute("data-blocked", "false");

    await pickMenuItem(frame, phone, "block");
    await confirm.locator('[data-action="confirm"]').click();
    await expect(phone).toHaveAttribute("data-blocked", "true");
    await expect(phone.getByTestId("device-status")).toContainText("Blocked");
    await expect.poll(() => mock.property(path, DEVICE_IFACE, "Blocked")).toBe("b true");

    await expect(phone.locator('[data-action="unblock"]')).toHaveAccessibleName("Unblock");
    await phone.locator('[data-action="unblock"]').click();
    await expect(phone).toHaveAttribute("data-blocked", "false");
    await expect.poll(() => mock.property(path, DEVICE_IFACE, "Blocked")).toBe("b false");
});

test("Rename through the menu; the reset returns the device's own name", async ({ page, mock }) => {
    const frame = pageFrame(page);
    const watch = deviceRow(page, WATCH);

    await pickMenuItem(frame, watch, "rename");
    const dialog = frame.getByTestId("name-dialog");
    await dialog.locator("#name-dialog-field").fill("Bedside watch");
    await dialog.locator('[data-action="save"]').click();
    await expect(watch.getByTestId("device-name")).toHaveText("Bedside watch");
    await expect.poll(() => mock.property(devicePath(WATCH), DEVICE_IFACE, "Alias")).toBe('s "Bedside watch"');

    await pickMenuItem(frame, watch, "rename");
    await frame.getByTestId("name-dialog").locator('[data-action="reset"]').click();
    await expect(watch.getByTestId("device-name")).toHaveText("Round watch");
    await expect.poll(() => mock.property(devicePath(WATCH), DEVICE_IFACE, "Alias")).toBe('s "Round watch"');
});

test("search matches names and addresses in both cards, whatever the case; Clear filters shows meanwhile", async ({
    page,
}) => {
    const frame = pageFrame(page);
    const rows = frame.getByTestId("device-row");
    const search = frame.getByTestId("device-search");
    const hide = frame.getByTestId("hide-unnamed");
    const clear = frame.locator('[data-action="clear-filters"]');

    await expect(clear).toHaveCount(0);
    await search.fill("WATCH");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-address", WATCH);
    await expect(clear).toBeVisible();
    // the paired card says what emptied it
    await expect(card(frame, "paired").getByText("No paired devices match your filters")).toBeVisible();
    await search.fill("ee-03");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-address", PHONE);
    // the paired phone and the two unpaired Example devices: each card keeps its own matches
    await search.fill("example");
    await expect(rows).toHaveCount(3);
    await expect(rowsOf(card(frame, "paired"))).toHaveCount(1);
    await expect(rowsOf(card(frame, "unpaired"))).toHaveCount(2);
    await search.fill("no such device");
    await expect(card(frame, "paired").getByText("No paired devices match your filters")).toBeVisible();
    await expect(card(frame, "unpaired").getByText("No other devices match your filters")).toBeVisible();

    // Clear filters from the keyboard: it goes with the filters, and the focus lands on the search field
    await clear.focus();
    await page.keyboard.press("Enter");
    await expect(rows).toHaveCount(FIXTURE_ROWS);
    await expect(clear).toHaveCount(0);
    await expect(search).toBeFocused();
    await expect(hide).not.toBeChecked();
    await toggleOf(hide).click();
    await expect(hide).toBeChecked();
});

test("a device known by address alone hides behind Hide unnamed devices; Clear filters unhides it", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    const rows = frame.getByTestId("device-row");
    const hide = frame.getByTestId("hide-unnamed");
    const clear = frame.locator('[data-action="clear-filters"]');

    addDevice(mock, ADAPTER, NAMELESS, "");
    await expect(frame.getByText("Hide unnamed devices (1 hidden)")).toBeVisible();
    await expect(rows).toHaveCount(FIXTURE_ROWS);

    // a hidden device is a filter at work: Clear filters shows, and unchecks the box
    await clear.click();
    await expect(hide).not.toBeChecked();
    await expect(clear).toHaveCount(0);
    // BlueZ's own fallback alias is no name, so the address stands as the name, once, in the address's own face
    await expect(deviceRow(page, NAMELESS).getByTestId("device-name").getByTestId("device-address")).toHaveText(
        NAMELESS,
    );
    expect(await timesShown(deviceRow(page, NAMELESS), NAMELESS)).toBe(1);
    await expect(rows).toHaveCount(FIXTURE_ROWS + 1);

    await toggleOf(hide).click();
    await expect(rows).toHaveCount(FIXTURE_ROWS);
});

// Powered off, a row's main action is Details: the page supplies the details handler, so every row keeps its menu and
// offers Details as its main button, and nothing else.
test("powering off reports the connected-device count and leaves every row with its menu and Details as its main action", async ({
    page,
}) => {
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    const power = card.locator('[data-action="power"]');
    const keyboard = deviceRow(page, KEYBOARD);

    await toggleOf(power).click();
    const confirm = frame.getByTestId("confirm-dialog");
    await expect(confirm).toContainText("1 connected device will disconnect.");
    await confirm.locator('[data-action="confirm"]').click();
    await expect(card).toHaveAttribute("data-powered", "false");
    await expect(frame.getByTestId("device-row")).toHaveCount(FIXTURE_ROWS);
    await expect(frame.locator('[data-testid="device-row"] [data-action="menu"]')).toHaveCount(FIXTURE_ROWS);
    await expect(frame.locator('[data-testid="device-row"] button[data-action="details"]')).toHaveCount(FIXTURE_ROWS);
    for (const details of await frame.locator('[data-testid="device-row"] button[data-action="details"]').all()) {
        await expect(details).toHaveAccessibleName("Details");
    }
    await expect(
        frame.locator(
            '[data-testid="device-row"] button[data-action]:not([data-action="menu"]):not([data-action="details"])',
        ),
    ).toHaveCount(0);
    // the name stays a link to the details, and the menu keeps its Details item beside Trust
    await expect(frame.locator('[data-testid="device-row"] button[data-testid="device-name"]')).toHaveCount(
        FIXTURE_ROWS,
    );
    await keyboard.locator('[data-action="menu"]').click();
    await expect(frame.locator('[data-action="trust"], [data-action="untrust"]').first()).toBeVisible();
    await expect(frame.getByRole("menu").locator('[data-action="details"]')).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(keyboard).toHaveAttribute("data-connected", "false");

    await toggleOf(power).click();
    await expect(card).toHaveAttribute("data-powered", "true");
    await expect(keyboard.locator('[data-action="connect"]')).toBeVisible();
});

test("Forget asks with the address, Cancel focused, then removes the device; an expired one leaves alone", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    const rows = frame.getByTestId("device-row");

    await pickMenuItem(frame, deviceRow(page, GADGET), "forget");
    const confirm = frame.getByTestId("confirm-dialog");
    await expect(confirm).toContainText("Forget Unknown gadget?");
    await expect(confirm).toContainText(GADGET);
    await expect(confirm.locator('[data-action="cancel"]')).toBeFocused();
    await confirm.locator('[data-action="confirm"]').click();
    await expect(deviceRow(page, GADGET)).toHaveCount(0);
    await expect(rows).toHaveCount(FIXTURE_ROWS - 1);

    mock.harness("ExpireDevice", "s", devicePath(WATCH));
    await expect(deviceRow(page, WATCH)).toHaveCount(0);
    await expect(rows).toHaveCount(FIXTURE_ROWS - 2);
});

// PatternFly lays the closed panel out past the list and slides it in by a transform (over the list under the md
// width, beside it from there). The row around both is overflow: clip, so the title's focus during the slide scrolls
// nothing; this opens the drawer the way the row does, twice per width, with the list at its widest.
test("the details drawer, opened and reopened at two widths, scrolls nothing sideways and keeps the card and the names in view", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    // The widest the list gets: a 60-character name (paired, so it shares the paired card's table with the Battery
    // and Signal readings), a name that is the device's own address, and the hidden count.
    mock.harness("AddDeviceFull", "sssa{sv}", ADAPTER, LONG_NAMED, LONG_NAME, "1", "Paired", "b", "true");
    addDevice(mock, ADAPTER, SELF_NAMED, SELF_NAMED);
    for (const address of UNNAMED) addDevice(mock, ADAPTER, address, "");
    const device = deviceRow(page, LONG_NAMED);
    await expect(device.getByTestId("device-name")).toHaveText(LONG_NAME);
    await expect(deviceRow(page, SELF_NAMED).getByTestId("device-name")).toHaveText(SELF_NAMED);
    expect(await timesShown(deviceRow(page, SELF_NAMED), SELF_NAMED)).toBe(1);
    await expect(frame.getByText(`Hide unnamed devices (${UNNAMED.length + 1} hidden)`)).toBeVisible();

    const openTwiceAndCheck = async (): Promise<void> => {
        await openDetails(frame, device);
        await closeDetails(frame);
        await openDetails(frame, device);
        await expectNoHorizontalScroll(page);
        await expectLeftEdgesInsideFrame(frame, device);
        await expectAccessible(page);
        await closeDetails(frame);
        await expectNoHorizontalScroll(page);
    };

    await openTwiceAndCheck();
    await atViewport(page, NARROW, openTwiceAndCheck);
});

/** Waits for the open panel's slide to end: its right edge meets the list area's, where the expanded panel rests. */
async function panelSettled(frame: FrameLocator, panel: Locator): Promise<void> {
    const areaRight = await rightOf(frame.getByTestId("host-state"));
    await expect.poll(() => rightOf(panel)).toBe(areaRight);
}

/**
 * Of the device's Status and actions cells, Power and Scan, those whose right edge passes the open panel's left edge.
 */
async function coveredByPanel(frame: FrameLocator, panel: Locator, device: Locator): Promise<string[]> {
    const panelLeft = await leftOf(panel);
    const parts: readonly (readonly [name: string, element: Locator])[] = [
        ["status", device.getByTestId("device-status")],
        ["actions", device.locator("td").last()],
        ["power", toggleOf(frame.getByTestId("adapter-card").locator('[data-action="power"]'))],
        ["scan", frame.getByTestId("scan-bar").locator('[data-action="scan"]')],
    ];
    const covered: string[] = [];
    for (const [name, element] of parts) {
        if ((await rightOf(element)) > panelLeft) covered.push(name);
    }

    return covered;
}

// Inline from PatternFly's md width, under which the table stacks, the list gives the panel its width: the Status and
// actions cells, Power and Scan end at or before the panel's left edge. Under that width the panel overlays the
// stacked list.
test("the open drawer covers no cell, Power or Scan at 1280 and 2000, and overlays the stacked list at 900", async ({
    page,
}) => {
    const frame = pageFrame(page);
    const device = deviceRow(page, LONG_NAMED);
    const panel = frame.getByTestId("device-details");
    const card = frame.getByTestId("adapter-card");
    // the Stack's gutter, which the open panel keeps from the cards so their borders never meet
    const gutter = await card
        .locator("xpath=../..")
        .evaluate((stack) => Number.parseFloat(getComputedStyle(stack).rowGap));
    const beside = async (): Promise<void> => {
        await openDetails(frame, device);
        await panelSettled(frame, panel);
        expect(await coveredByPanel(frame, panel, device)).toEqual([]);
        expect((await leftOf(panel)) - (await rightOf(card))).toBe(gutter);
        await closeDetails(frame);
    };

    await beside();
    await atViewport(page, WIDE, beside);
    await atViewport(page, NARROW, async () => {
        await openDetails(frame, device);
        await panelSettled(frame, panel);
        expect(await leftOf(panel)).toBe(await leftOf(card));
        expect(await rightOf(panel)).toBe(await rightOf(card));
        expect(await coveredByPanel(frame, panel, device)).toEqual(["status", "actions", "power", "scan"]);
        await closeDetails(frame);
    });
});

/**
 * Whether the text in `box` is laid out wider than the box: a Range over the contents, which a hidden overflow does
 * not clip, against the box itself, by more than the 1/64 px the browser fits a line in. The same predicate as the
 * page's, at the suite's zoom of one; the tooltip's presence is the reading independent of it.
 */
function textWider(box: Locator): Promise<boolean> {
    return box.evaluate((node) => {
        const range = node.ownerDocument.createRange();
        range.selectNodeContents(node);

        return range.getBoundingClientRect().width - node.getBoundingClientRect().width > 1 / 64;
    });
}

/** Waits until `tooltip` shows `text` and has faded in, so a pointer leaving next is not what the fade hid. */
async function tooltipShown(tooltip: Locator, text: string): Promise<void> {
    await expect(tooltip).toHaveText(text);
    await expect.poll(() => tooltip.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");
}

/** The span that clips the text under a name link or the title: Cockpit's Truncate under the page's wrapper. */
function clippingSpan(box: Locator): Locator {
    return box.locator(".truncated-text > span > span");
}

/**
 * How a row's name and kind badge lie: the name's lines, whether its text is cut, where the badge sits (right of the
 * name on its line, under it, or astray: over it or past the cell), and whether the badge's own text is cut.
 */
interface NameLayout {
    readonly lines: number;
    readonly cut: boolean;
    readonly badge: "beside" | "under" | "astray";
    readonly badgeCut: boolean;
}

async function nameLayout(row: Locator): Promise<NameLayout> {
    const cut = await textWider(row.getByTestId("device-name"));
    const badgeCut = await clipsText(row.getByTestId("kind-badge"));
    const laid = await row.evaluate((node) => {
        const name = node.querySelector<HTMLElement>('[data-testid="device-name"]');
        const badge = node.querySelector<HTMLElement>('[data-testid="kind-badge"]');
        const cell = name?.closest("td");
        if (!name || !badge || !cell) throw new Error("the row lacks its name link, its badge or its cell");
        const [n, b, c] = [name, badge, cell].map((element) => element.getBoundingClientRect());
        const inside = n.right <= c.right && b.right <= c.right;
        let badgeAt: NameLayout["badge"] = "astray";
        if (inside && b.left >= n.right && b.top < n.bottom && b.bottom > n.top) badgeAt = "beside";
        else if (inside && b.top >= n.bottom) badgeAt = "under";

        return { lines: Math.round(n.height / Number.parseFloat(getComputedStyle(name).lineHeight)), badge: badgeAt };
    });

    return { ...laid, cut, badgeCut };
}

// A name is one line: whole while it fits the cell alone, its badge beside it while the pair fits and under it
// otherwise, never cut or clipped for its badge; a name wider than the cell alone ends in an ellipsis, the whole name
// in the link's accessible name and in a tooltip on the link and on the title; a name that fits shows no tooltip.
// Fails when a long name wraps, a badge is pushed out or clipped, a tooltip shows on a whole name or misses a cut
// one, or the title's tooltip outlives the pointer, the focus, or an Escape.
test("a name is one line: whole while it fits, its badge beside or under it; a longer one is cut, whole in its tooltip", async ({
    page,
}) => {
    const frame = pageFrame(page);
    const device = deviceRow(page, LONG_NAMED);
    const name = device.getByTestId("device-name");
    const short = deviceRow(page, KEYBOARD);
    const tooltip = frame.getByRole("tooltip");
    const title = frame.locator("#device-details-title");
    const heading = frame.getByRole("heading", { name: "Bluetooth", exact: true });
    const whole = { lines: 1, cut: false, badgeCut: false };
    const cutToOne = { lines: 1, cut: true, badgeCut: false };

    // closed at 1280 the long name fits alone (390 px); whether its badge still fits beside it hangs on the optional
    // columns shown, so the badge may sit beside or under, never over the name or past the cell
    expect(await nameLayout(device)).toEqual({ ...whole, badge: expect.stringMatching(/^(beside|under)$/) });
    expect(await nameLayout(short)).toEqual({ ...whole, badge: "beside" });
    await expect(name).toHaveAccessibleName(LONG_NAME);
    // whole, the name carries no tooltip: past PatternFly's delay before it would show
    await name.hover();
    await page.waitForTimeout(TOOLTIP_SETTLE_MS);
    await expect(tooltip).toHaveCount(0);

    await openDetails(frame, device);
    await panelSettled(frame, frame.getByTestId("device-details"));
    expect(await nameLayout(device)).toEqual({ ...cutToOne, badge: "under" });
    expect(await nameLayout(short)).toEqual({ ...whole, badge: expect.stringMatching(/^(beside|under)$/) });
    await expect(name).toHaveAccessibleName(LONG_NAME);
    await expect(clippingSpan(name)).toHaveCSS("text-overflow", "ellipsis");
    await name.hover();
    await tooltipShown(tooltip, LONG_NAME);
    // the name's tooltip lingers past the pointer's leaving; the title's shows only once it is gone
    await heading.hover();
    await expect(tooltip).toHaveCount(0);
    expect(await title.evaluate(contentLines)).toBe(1);
    expect(await textWider(title)).toBe(true);
    await expect(clippingSpan(title)).toHaveCSS("text-overflow", "ellipsis");
    await title.hover();
    await tooltipShown(tooltip, LONG_NAME);
    // the title holds the focus since the open: Tab moves it on and the tooltip goes with it, the pointer still there
    await page.keyboard.press("Tab");
    await expect(frame.getByRole("button", { name: "Close details" })).toBeFocused();
    await expect(tooltip).toHaveCount(0);
    await heading.hover();
    await title.hover();
    await tooltipShown(tooltip, LONG_NAME);
    // Escape dismisses it with the pointer where it is; leaving and entering again brings it back
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
    await heading.hover();
    await title.hover();
    await tooltipShown(tooltip, LONG_NAME);
    await heading.hover();
    await expect(tooltip).toHaveCount(0);
    await short.getByTestId("device-name").hover();
    await page.waitForTimeout(TOOLTIP_SETTLE_MS);
    await expect(tooltip).toHaveCount(0);
    await closeDetails(frame);

    await atViewport(page, NARROW, async () => {
        expect(await nameLayout(device)).toEqual({ ...cutToOne, badge: "under" });
        expect(await nameLayout(short)).toEqual({ ...whole, badge: "beside" });
    });
    await atViewport(page, PHONE_WIDTH, async () => {
        expect(await nameLayout(device)).toEqual({ ...cutToOne, badge: "under" });
        expect(await nameLayout(short)).toEqual({ ...whole, badge: "under" });
    });
});

// An alias may carry a line break; the clipping spans keep it in their text and hold one line regardless, cut to the
// ellipsis beside the open drawer and in the title. Fails when a span keeps the break as a second line, as
// PatternFly's own white-space setting would, or when the break never reaches the page. The device goes whatever the
// outcome, so the rows after this one see the list they expect.
test("an alias with a line break, longer than its cell, is one cut line in the row and in the title", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    addDevice(mock, ADAPTER, BROKEN_LINE, BROKEN_LINE_ALIAS);
    const device = deviceRow(page, BROKEN_LINE);
    try {
        const name = clippingSpan(device.getByTestId("device-name"));
        await expect(name).toBeVisible();
        await openDetails(frame, device);
        const title = clippingSpan(frame.locator("#device-details-title"));
        for (const span of [name, title]) {
            expect(await span.evaluate((node) => node.textContent)).toBe(BROKEN_LINE_ALIAS);
            expect(await span.evaluate(contentLines)).toBe(1);
            expect(await textWider(span)).toBe(true);
            await expect(span).toHaveCSS("text-overflow", "ellipsis");
        }
        await closeDetails(frame);
    } finally {
        mock.harness("ExpireDevice", "s", devicePath(BROKEN_LINE));
        await expect(device).toHaveCount(0);
    }
});

test("Details lists the services without a button; Advanced opens folded, then one Disconnect per service BlueZ connects alone", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    // two services BlueZ connects one at a time and one it connects with the device alone
    mock.harness(
        "AddDeviceFull",
        "sssa{sv}",
        ADAPTER,
        HEADSET,
        "Desk headset",
        "3",
        "UUIDs",
        "as",
        "3",
        UUID_AUDIO_SINK,
        UUID_HANDS_FREE,
        UUID_HID_OVER_GATT,
        "Paired",
        "b",
        "true",
        "Connected",
        "b",
        "true",
    );
    const headset = deviceRow(page, HEADSET);
    await expect(headset).toHaveAttribute("data-connected", "true");

    await openDetails(frame, headset);
    const drawer = frame.getByTestId("device-details");
    await expect(drawer.getByRole("heading", { level: 2 })).toHaveText("Desk headset");
    // the address reads as the list sets it, in monospace
    await expect(drawer.locator("dd.pf-v6-u-font-family-monospace")).toHaveText(HEADSET);
    const list = drawer.getByTestId("service-list");
    await expect(list.getByRole("listitem")).toHaveText(["Audio Sink", "Hands-Free", "HID over GATT"]);
    await expect(list.getByRole("button")).toHaveCount(0);

    const advanced = drawer.getByRole("button", { name: "Advanced" });
    const note = drawer.getByTestId("service-actions-note");
    await expect(advanced).toHaveAttribute("aria-expanded", "false");
    await expect(note).toBeHidden();
    await advanced.click();
    await expect(advanced).toHaveAttribute("aria-expanded", "true");
    await expect(note).toBeVisible();
    // the explanation opens the section, before the first row
    await expect(drawer.getByTestId("service-actions").locator('[role="region"] > :first-child')).toHaveAttribute(
        "data-testid",
        "service-actions-note",
    );
    const disconnects = drawer.locator('[data-action="disconnect-profile"]');
    await expect(disconnects).toHaveCount(2);
    await expect(disconnects.nth(0)).toHaveAttribute("data-uuid", UUID_AUDIO_SINK);
    await expect(disconnects.nth(1)).toHaveAttribute("data-uuid", UUID_HANDS_FREE);
    await expect(drawer.locator('[data-action="connect-profile"]')).toHaveCount(0);
    await expectAccessible(page);
});

test("the menu's Connect calls ConnectProfile for its one service; the device disconnecting turns the buttons to Connect; a refusal keeps the service's sentence; a reopen folds Advanced", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    const drawer = frame.getByTestId("device-details");
    const path = devicePath(HEADSET);

    await drawer.locator(`[data-action="menu"][data-uuid="${UUID_HANDS_FREE}"]`).click();
    await frame.getByRole("menu").locator('[data-action="connect-profile"]').click();
    await expect.poll(() => mock.methodCalls(path, "ConnectProfile")).toEqual([[UUID_HANDS_FREE]]);

    // the drawer follows the device's own Connected, from wherever the change comes
    mock.call("/", BLUEZ_MOCK_IFACE, "DisconnectDevice", "ss", ADAPTER, HEADSET);
    await expect(deviceRow(page, HEADSET)).toHaveAttribute("data-connected", "false");
    await expect(drawer.locator('[data-action="connect-profile"]')).toHaveCount(2);
    await expect(drawer.locator('[data-action="disconnect-profile"]')).toHaveCount(0);

    mock.harness(
        "FailNext",
        "ssss",
        path,
        "ConnectProfile",
        "org.bluez.Error.Failed",
        "br-connection-profile-unavailable",
    );
    await drawer.locator(`[data-action="connect-profile"][data-uuid="${UUID_AUDIO_SINK}"]`).click();
    const alert = drawer.getByTestId("action-alert");
    await expect(alert).toContainText("Connect Audio Sink: This service is not available on this system.");
    await expect(alert.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await alert.getByRole("button", { name: /^Close/ }).click();
    await expect(alert).toHaveCount(0);

    await closeDetails(frame);
    await openDetails(frame, deviceRow(page, HEADSET));
    await expect(drawer.getByRole("button", { name: "Advanced" })).toHaveAttribute("aria-expanded", "false");
    await closeDetails(frame);
});

/** How many lines a cell's content takes: the height of its text over the cell's line height. */
function contentLines(cell: HTMLElement): number {
    const range = cell.ownerDocument.createRange();
    range.selectNodeContents(cell);

    return Math.round(range.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(cell).lineHeight));
}

/** The labels of the cells that are shown with nothing in them. */
function labelledEmptyCells(cells: Element[]): (string | null)[] {
    return cells
        .filter((cell) => cell.textContent?.trim() === "" && getComputedStyle(cell).display !== "none")
        .map((cell) => cell.getAttribute("data-label"));
}

// PatternFly sizes the columns by their content, so the long name once squeezed Battery's header to "Batt..." and
// wrapped a "-56 dBm" reading onto two lines; under the stacked layout a cell with no reading showed its bold label
// beside nothing.
test("beside the long name, Battery and Signal keep one line each; stacked, a cell with no reading shows no label", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");
    const keyboard = deviceRow(page, KEYBOARD);
    const phone = deviceRow(page, PHONE);

    mock.harness("AddBattery", "sys", devicePath(KEYBOARD), "77", "");
    await expect(keyboard.getByTestId("device-battery")).toHaveText("77%");
    await bar.locator('[data-action="scan"]').click();
    mock.harness("SetRSSI", "sn", devicePath(PHONE), "-56");
    await expect(phone.getByTestId("device-signal")).toHaveText("-56 dBm");

    const battery = frame.locator("thead th", { hasText: "Battery" });
    expect(await battery.evaluate((th) => th.scrollWidth <= th.clientWidth)).toBe(true);
    expect(await phone.getByTestId("device-signal").evaluate(contentLines)).toBe(1);
    // wide, the phone's empty Battery cell holds its column beside its Signal reading; stacked, it and its label are
    // gone while the readings stay
    const emptyBattery = phone.getByTestId("device-battery");
    expect(await emptyBattery.evaluate((node) => getComputedStyle(node).display)).toBe("table-cell");
    expect(await leftOf(emptyBattery)).toBe(await leftOf(keyboard.getByTestId("device-battery")));
    await atViewport(page, NARROW, async () => {
        await expect(keyboard.getByTestId("device-battery")).toBeVisible();
        await expect(keyboard.getByTestId("device-battery")).toHaveText("77%");
        await expect(phone.getByTestId("device-signal")).toBeVisible();
        await expect(phone.getByTestId("device-signal")).toHaveText("-56 dBm");
        expect(await frame.locator("td[data-label]").evaluateAll(labelledEmptyCells)).toEqual([]);
    });

    await bar.locator('[data-action="stop-scan"]').click();
    await expect(frame.getByTestId("device-signal")).toHaveCount(0);
    mock.harness("RemoveBattery", "s", devicePath(KEYBOARD));
    await expect(frame.getByTestId("device-battery")).toHaveCount(0);
});

/** Whether some element in `box` cuts its text short: content wider than the element that holds it. */
function clipsText(box: Locator): Promise<boolean> {
    return box.evaluate((node) =>
        [node, ...node.querySelectorAll("*")].some((element) => element.scrollWidth > element.clientWidth),
    );
}

// Stacked, PatternFly sets the actions cell in a column beside the labelled cells, sized for a kebab; with the main
// button beside it a 375 px frame left the name, the badge, the address and the status some 40 px, and the address
// broke one character per line. The cell takes a row of its own under them, its buttons still at the end.
test("at 375 the actions take a row of their own under the labelled cells, whose text keeps its lines", async ({
    page,
}) => {
    const keyboard = deviceRow(page, KEYBOARD);
    const cells = keyboard.locator("td");
    // the lowest edge of the labelled cells shown: the actions row starts under all of them
    const cellsBottom = (): Promise<number> =>
        keyboard
            .locator("td[data-label]")
            .evaluateAll((labelled) =>
                Math.max(
                    ...labelled
                        .filter((cell) => getComputedStyle(cell).display !== "none")
                        .map((cell) => cell.getBoundingClientRect().bottom),
                ),
            );

    await atViewport(page, PHONE_WIDTH, async () => {
        expect(await leftOf(cells.last())).toBe(await leftOf(cells.first()));
        expect(await rightOf(cells.last())).toBe(await rightOf(cells.first()));
        expect(await cells.last().evaluate((cell) => cell.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
            await cellsBottom(),
        );
        expect(await keyboard.getByTestId("device-address").evaluate(contentLines)).toBe(1);
        expect(await keyboard.getByTestId("device-status").locator("div").first().evaluate(contentLines)).toBe(1);
        expect(await clipsText(keyboard.getByTestId("kind-badge"))).toBe(false);
    });
});

// The toolbar aligned its items at the top, so the checkbox sat 8 px above the field's centre, and the field grew
// 37 px for its clear button, pushing the checkbox right while typing.
test("the Hide unnamed checkbox is centred on the search field and stays put when the clear button appears", async ({
    page,
}) => {
    const frame = pageFrame(page);
    const search = frame.getByTestId("device-search");
    const hide = frame.getByTestId("hide-unnamed");
    const rows = frame.getByTestId("device-row");
    const shown = await rows.count();

    expect(Math.abs((await centreY(hide)) - (await centreY(search)))).toBeLessThanOrEqual(2);
    const before = await leftOf(hide);
    await search.fill("a");
    await expect(frame.getByRole("button", { name: "Reset" })).toBeVisible();
    expect(await leftOf(hide)).toBe(before);

    await search.fill("");
    await expect(rows).toHaveCount(shown);
});

// Every main action button shares one width and both cards' Status headers one x. A button sized to its own text
// (Disconnect 118 px, Connect 102, Pair 72) leaves the left edges ragged down a card and across the cards; a Device
// column sized by each table's own content puts the two Status headers 94 px apart at 2000. Beside the open drawer at
// 1280 both tables are at their narrowest, the paired one with its Battery column, where a header or an address is the
// first to clip.
test("the main action buttons share one width and the cards' Status columns one x; nothing clips beside the open drawer", async ({
    page,
    mock,
}) => {
    const frame = pageFrame(page);
    const mainButton = 'td:last-child button[data-action]:not([data-action="menu"])';
    const statusHead = (group: "paired" | "unpaired"): Locator =>
        card(frame, group).locator("thead th", { hasText: "Status" });
    const widthsOf = (buttons: Locator): Promise<number[]> =>
        buttons.evaluateAll((all) => all.map((button) => button.getBoundingClientRect().width));
    // per card: its main buttons, all one width, and that width the widest label's and not a number: one button's
    // content box against the widest label text in its stack (a Range over each span's contents, not the span's
    // box); then one width across the two cards
    const aligned = async (): Promise<void> => {
        for (const group of ["paired", "unpaired"] as const) {
            const buttons = card(frame, group).locator(mainButton);
            expect(await buttons.count()).toBeGreaterThan(0);
            const widths = await widthsOf(buttons);
            expect(new Set(widths).size, `${group} button widths ${widths.join(", ")}`).toBe(1);
            const { content, widest } = await buttons.first().evaluate((button) => {
                const style = getComputedStyle(button);
                const edges = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth];
                const inner = edges.reduce((sum, edge) => sum + Number.parseFloat(edge), 0);
                const texts = [...button.querySelectorAll(".main-action > span")].map((span) => {
                    const range = document.createRange();
                    range.selectNodeContents(span);
                    return range.getBoundingClientRect().width;
                });

                return {
                    content: button.getBoundingClientRect().width - inner,
                    widest: texts.length === 0 ? Number.NaN : Math.max(...texts),
                };
            });
            expect(Math.abs(content - widest), `${group} content ${content}, widest label ${widest}`).toBeLessThanOrEqual(1);
        }
        const across = await widthsOf(frame.locator(`[data-testid="device-row"] ${mainButton}`));
        expect(new Set(across).size, `button widths across the cards ${across.join(", ")}`).toBe(1);
        expect(await leftOf(statusHead("unpaired"))).toBe(await leftOf(statusHead("paired")));
    };
    // each card's header and body cells whose content is wider than the cell, by their text; a card read with no cell
    // in it would pass for the wrong reason
    const clipped = async (): Promise<string[]> => {
        const found: string[] = [];
        for (const group of ["paired", "unpaired"] as const) {
            const cells = card(frame, group).locator("th, td");
            expect(await cells.count()).toBeGreaterThan(0);
            found.push(
                ...(await cells.evaluateAll((all) =>
                    all.filter((cell) => cell.scrollWidth > cell.clientWidth).map((cell) => cell.textContent ?? ""),
                )),
            );
        }

        return found;
    };

    // the keyboard's battery gives the paired table its Battery column for the checks; the rows after expect none
    mock.harness("AddBattery", "sys", devicePath(KEYBOARD), "77", "");
    try {
        await expect(deviceRow(page, KEYBOARD).getByTestId("device-battery")).toHaveText("77%");
        await aligned();
        await atViewport(page, WIDE, aligned);
        await openDetails(frame, deviceRow(page, LONG_NAMED));
        await panelSettled(frame, frame.getByTestId("device-details"));
        expect(await clipped()).toEqual([]);
        await expectNoHorizontalScroll(page);
        await closeDetails(frame);
    } finally {
        mock.harness("RemoveBattery", "s", devicePath(KEYBOARD));
        await expect(frame.getByTestId("device-battery")).toHaveCount(0);
    }
});

test("the list has no serious or critical axe violations", async ({ page }) => {
    await expectAccessible(page);
});

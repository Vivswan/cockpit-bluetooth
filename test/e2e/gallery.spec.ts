// A screenshot of every page state the fake BlueZ and the fake systemd can show, at three widths and in both themes,
// for the visual pass test/e2e/gallery.md describes (the folder and file names are there). Each test arms a state,
// waits for the page's own marker of it, scrolls the state's element into view and captures; the only assertion is
// that each PNG was written with that element inside the frame. The tests share one page in order: the service
// states run with org.bluez released; the adapter then leaves and returns empty; the devices test fills the list
// every later test works on; the adapter-settings test turns on the pairing opt-in the prompts need. The theme is the
// browser's prefers-color-scheme, which the shell and the page frame (pkg/lib/cockpit-dark-theme.ts) follow while
// the shell's style setting is auto, as a fresh session's is; each capture waits for the theme class on both.
import { statSync } from "node:fs";
import { join } from "node:path";
import type { FrameLocator, Locator, Page } from "@playwright/test";
import {
    addDevice,
    type BluezMock,
    test as base,
    devicePath,
    deviceRow,
    expect,
    harnessVariable,
    pageFrame,
    setUnit,
    skipOnReal,
    toggleOf,
} from "./fixtures";

const ADAPTER = "hci0";
const SYSTEM_NAME = "Test box";
const TEMPLATE_PATH = "/";
const BLUEZ_MOCK_IFACE = "org.bluez.Mock";
// AddFixtureSet's devices this spec drives: the connected keyboard (the wake switch, and a battery here), the paired
// speaker (Connect as its main action, the menu, the dialogs), the phone (Audio Source, a connectable service, so
// the drawer offers Advanced), the unpaired watch (the incoming requests' device)
const KEYBOARD = "CA:BB:CC:DD:EE:02";
const SPEAKER = "AA:BB:CC:DD:EE:01";
const PHONE = "AA:BB:CC:DD:EE:03";
const WATCH = "CA:BB:CC:DD:EE:04";
// a second adapter, which brings the adapter picker
const SECOND_ADAPTER = { name: "hci1", alias: "Second box" };
// a paired device whose name is 60 characters long, for the list's and the drawer title's truncation
const LONG_NAME = {
    address: "AA:BB:CC:DD:EE:08",
    alias: "Conference room speakerphone, second floor, east wing, bay 7",
};
// a device whose name is its own address, which the list shows as a name
const SELF_NAMED = "AA:BB:CC:DD:EE:09";
// a device bluetoothd knows by address alone: hidden behind Hide unnamed devices until that switch is off
const NAMELESS = "AA:BB:CC:DD:EE:06";
// the fixture set, the long-named device and the self-named one; the nameless one is hidden
const SHOWN_ROWS = 7;
const NEARBY = 5;
const NEARBY_DELAY_MS = 100;
// the nearby devices go this long after the scan stops, so the next state starts without them
const NEARBY_EXPIRE_MS = 1000;
// the Audio Sink profile, the service an incoming AuthorizeService names here
const AUDIO_SINK_UUID = "0000110b-0000-1000-8000-00805f9b34fb";
const MAX_TABS = 20;
const WIDTHS = [900, 1280, 2000] as const;
const HEIGHT = 1000;
const THEMES = ["light", "dark"] as const;
// The class each document carries in the dark theme: the shell's, under either PatternFly version cockpit ships, and the page's own.
const THEME_MARKS = {
    shell: {
        dark: "html.pf-v5-theme-dark, html.pf-v6-theme-dark",
        light: "html:not(.pf-v5-theme-dark):not(.pf-v6-theme-dark)",
    },
    frame: { dark: "html.pf-v6-theme-dark", light: "html:not(.pf-v6-theme-dark)" },
} as const;
// The unit while nobody owns org.bluez: what each state sets on the fake unit, and the title the page shows for it.
const UNIT_STATES = [
    { state: "service-stopped", active: "inactive", load: "loaded", title: "Bluetooth service is stopped" },
    { state: "service-starting", active: "activating", load: "loaded", title: "Starting the Bluetooth service..." },
    { state: "service-stopping", active: "deactivating", load: "loaded", title: "Bluetooth service is stopping..." },
    { state: "service-unanswering", active: "active", load: "loaded", title: "The Bluetooth service is unavailable." },
    { state: "bluez-missing", active: "inactive", load: "not-found", title: "Bluetooth support is not installed" },
    {
        state: "service-masked",
        active: "inactive",
        load: "masked",
        title: "The Bluetooth service is disabled by system policy.",
    },
    { state: "service-broken", active: "inactive", load: "error", title: "The Bluetooth service cannot load." },
] as const;
// The radio's switch as the page reads it: a software block offers Unblock, a hardware block does not.
const BLOCKS = [
    { state: "radio-off-soft", soft: true, hard: false },
    { state: "radio-off-hard", soft: false, hard: true },
] as const;
// The row menu's dialogs: the item that opens each, and the dialog's test id.
const DIALOGS = [
    { state: "confirm-dialog", item: "block", testId: "confirm-dialog" },
    { state: "name-dialog", item: "rename", testId: "name-dialog" },
] as const;
// Each prompt as an incoming request to the session's agent: the fake's Simulate call, its arguments after the
// device, and the data-kind the prompt carries.
const PROMPTS = [
    { state: "pairing-request-pin", kind: "request-pin", method: "SimulateRequestPinCode", signature: "s", args: [] },
    {
        state: "pairing-request-passkey",
        kind: "request-passkey",
        method: "SimulateRequestPasskey",
        signature: "s",
        args: [],
    },
    {
        state: "pairing-confirm",
        kind: "confirm",
        method: "SimulateRequestConfirmation",
        signature: "su",
        args: ["42817"],
    },
    { state: "pairing-authorize", kind: "authorize", method: "SimulateRequestAuthorization", signature: "s", args: [] },
    {
        state: "pairing-authorize-service",
        kind: "authorize-service",
        method: "SimulateAuthorizeService",
        signature: "ss",
        args: [AUDIO_SINK_UUID],
    },
    {
        state: "pairing-display-passkey",
        kind: "display-passkey",
        method: "SimulateDisplayPasskey",
        signature: "suq",
        args: ["123456", "3"],
    },
    {
        state: "pairing-display-pin",
        kind: "display-pin",
        method: "SimulateDisplayPinCode",
        signature: "ss",
        args: ["0042"],
    },
] as const;

type Theme = (typeof THEMES)[number];

/** Writes one state's captures, every width in every theme, with `shown`, the state's own element, inside the frame. */
type Capture = (state: string, shown: Locator) => Promise<void>;

/** Waits until the shell's document and the page frame's both carry the theme's class, or both lack it. */
async function themeApplied(page: Page, theme: Theme): Promise<void> {
    await page.locator(THEME_MARKS.shell[theme]).waitFor({ state: "attached" });
    await pageFrame(page).locator(THEME_MARKS.frame[theme]).waitFor({ state: "attached" });
}

/** Every width in every theme of one state; animations are stopped, so a drawer or a spinner is caught at rest. */
async function captureState(page: Page, world: string, state: string, shown: Locator): Promise<void> {
    for (const theme of THEMES) {
        await page.emulateMedia({ colorScheme: theme });
        await themeApplied(page, theme);

        for (const width of WIDTHS) {
            await page.setViewportSize({ width, height: HEIGHT });
            await shown.evaluate((node) =>
                node.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
            );
            await expect(shown, `${state} at ${width}`).toBeInViewport({ ratio: 1 });

            const file = join(world, `${state}-${width}-${theme}.png`);
            await page.screenshot({ path: file, animations: "disabled" });
            expect(statSync(file).size, `${file} is empty`).toBeGreaterThan(0);
        }
    }
}

const test = base.extend<{ capture: Capture }>({
    capture: async ({ page, sessionUser }, use, testInfo) => {
        const world = join(testInfo.project.outputDir, `${harnessVariable("HARNESS_IMAGE")}-${sessionUser}`);
        await use((state, shown) => captureState(page, world, state, shown));
    },
});

test.describe.configure({ mode: "serial" });
skipOnReal("every state here is the fake's");

test.beforeAll(async ({ sharedPage }) => {
    await sharedPage.goto("/bluetooth");
});

async function hostStateReached(frame: FrameLocator, state: string): Promise<void> {
    await frame.locator(`[data-testid="host-state"][data-state="${state}"]`).waitFor();
}

async function poweredReached(frame: FrameLocator, powered: boolean): Promise<void> {
    await frame.locator(`[data-testid="adapter-card"][data-powered="${String(powered)}"]`).waitFor();
}

/** Blocks the radio as `bits` say and powers the adapter off, as bluetoothd reports a blocked adapter; the page re-reads the switch on that change. */
async function blockRadio(
    frame: FrameLocator,
    bluez: Pick<BluezMock, "setAdapterProperty">,
    rfkill: { set(bits: { readonly soft: boolean; readonly hard: boolean }): void },
    bits: { readonly soft: boolean; readonly hard: boolean },
): Promise<void> {
    rfkill.set(bits);
    bluez.setAdapterProperty(ADAPTER, "Powered", false);
    await hostStateReached(frame, "radio-off");
}

/** Opens the details of the device at `address` from its row, until the drawer's title shows; returns the title. */
async function openDetails(page: Page, address: string): Promise<Locator> {
    await deviceRow(page, address).getByTestId("device-name").click();
    const title = pageFrame(page).getByTestId("device-details").getByRole("heading", { level: 2 });
    await title.waitFor();

    return title;
}

/** Closes the details from the keyboard, so the focus returning to the row's name shows its ring. */
async function closeDetails(page: Page): Promise<void> {
    const drawer = pageFrame(page).getByTestId("device-details");
    await drawer.getByRole("button", { name: "Close details" }).focus();
    await page.keyboard.press("Enter");
    await drawer.getByRole("heading", { level: 2 }).waitFor({ state: "detached" });
}

test.describe("nobody owns org.bluez", () => {
    test.beforeAll(({ bluez }) => {
        bluez.releaseName();
    });

    test.afterAll(({ bluez, systemd }) => {
        setUnit(systemd, "ActiveState", "inactive");
        setUnit(systemd, "LoadState", "loaded");
        bluez.claimName();
    });

    for (const { state, active, load, title } of UNIT_STATES) {
        test(state, async ({ page, systemd, capture }) => {
            const shown = pageFrame(page).getByText(title, { exact: true });
            setUnit(systemd, "ActiveState", active);
            setUnit(systemd, "LoadState", load);
            await shown.waitFor();

            await capture(state, shown);
        });
    }
});

test("no-adapter", async ({ page, mock, capture }) => {
    const frame = pageFrame(page);
    await hostStateReached(frame, "ready");

    mock.call(TEMPLATE_PATH, BLUEZ_MOCK_IFACE, "RemoveAdapterWithDevices", "s", ADAPTER);
    await hostStateReached(frame, "no-adapter");

    await capture("no-adapter", frame.getByText("No Bluetooth adapter found"));
});

test("empty-list", async ({ page, mock, capture }) => {
    const frame = pageFrame(page);

    mock.call(TEMPLATE_PATH, BLUEZ_MOCK_IFACE, "AddAdapter", "ss", ADAPTER, SYSTEM_NAME);
    await hostStateReached(frame, "ready");

    await capture("empty-list", frame.getByText("No devices yet"));
});

test.describe("the radio switched off", () => {
    test.afterEach(async ({ page, bluez, rfkill }) => {
        rfkill.set({ soft: false, hard: false });
        bluez.setAdapterProperty(ADAPTER, "Powered", true);
        await hostStateReached(pageFrame(page), "ready");
        await poweredReached(pageFrame(page), true);
    });

    for (const { state, soft, hard } of BLOCKS) {
        test(state, async ({ page, bluez, rfkill, capture }) => {
            const frame = pageFrame(page);
            await blockRadio(frame, bluez, rfkill, { soft, hard });

            await capture(state, frame.getByTestId("radio-off"));
        });
    }

    test("admin-access-alert", async ({ page, bluez, rfkill, sessionUser, capture }) => {
        test.skip(sessionUser !== "limited", "the admin-access tier needs a session without administrative access");
        const frame = pageFrame(page);
        const alert = frame.getByTestId("action-alert");
        await blockRadio(frame, bluez, rfkill, { soft: true, hard: false });

        await frame.getByTestId("radio-off").locator('[data-action="unblock"]').click();
        await alert.getByRole("button", { name: "Turn on administrative access" }).waitFor();
        await capture("admin-access-alert", alert);

        await alert.getByRole("button", { name: /^Close/ }).click();
        await alert.waitFor({ state: "detached" });
    });
});

test("adapter-off", async ({ page, bluez, capture }) => {
    const frame = pageFrame(page);

    bluez.setAdapterProperty(ADAPTER, "Powered", false);
    await poweredReached(frame, false);
    await capture("adapter-off", frame.getByTestId("adapter-card"));

    bluez.setAdapterProperty(ADAPTER, "Powered", true);
    await poweredReached(frame, true);
});

test("adapter-picker", async ({ page, mock, capture }) => {
    const picker = pageFrame(page).getByTestId("adapter-picker");

    mock.call(TEMPLATE_PATH, BLUEZ_MOCK_IFACE, "AddAdapter", "ss", SECOND_ADAPTER.name, SECOND_ADAPTER.alias);
    await picker.waitFor();
    await capture("adapter-picker", picker);

    mock.call(TEMPLATE_PATH, BLUEZ_MOCK_IFACE, "RemoveAdapterWithDevices", "s", SECOND_ADAPTER.name);
    await picker.waitFor({ state: "detached" });
});

test("devices", async ({ page, mock, capture }) => {
    const frame = pageFrame(page);

    mock.harness("AddFixtureSet", "s", ADAPTER);
    mock.harness("AddDeviceFull", "sssa{sv}", ADAPTER, LONG_NAME.address, LONG_NAME.alias, "1", "Paired", "b", "true");
    addDevice(mock, ADAPTER, SELF_NAMED, SELF_NAMED);
    addDevice(mock, ADAPTER, NAMELESS, "");
    mock.harness("AddBattery", "sys", devicePath(KEYBOARD), "77", "");
    await expect(frame.getByTestId("device-row")).toHaveCount(SHOWN_ROWS);
    await frame.getByText("Hide unnamed devices (1 hidden)").waitFor();
    await deviceRow(page, KEYBOARD).getByTestId("device-battery").waitFor();

    await capture("devices", deviceRow(page, LONG_NAME.address));
});

test("devices-unnamed-shown", async ({ page, capture }) => {
    const frame = pageFrame(page);
    const hide = frame.getByTestId("hide-unnamed");

    await toggleOf(hide).click();
    await deviceRow(page, NAMELESS).waitFor();
    await capture("devices-unnamed-shown", deviceRow(page, NAMELESS));

    await toggleOf(hide).click();
    await deviceRow(page, NAMELESS).waitFor({ state: "detached" });
});

test("long-name-row", async ({ page, capture }) => {
    const frame = pageFrame(page);
    const search = frame.getByTestId("device-search");

    await search.fill("Conference");
    await expect(frame.getByTestId("device-row")).toHaveCount(1);
    await capture("long-name-row", deviceRow(page, LONG_NAME.address));

    await search.fill("");
    await expect(frame.getByTestId("device-row")).toHaveCount(SHOWN_ROWS);
});

test("search-no-match", async ({ page, capture }) => {
    const frame = pageFrame(page);
    const search = frame.getByTestId("device-search");
    const shown = frame.getByText("No devices match your filters");

    await search.fill("no such device");
    await shown.waitFor();
    await capture("search-no-match", shown);

    await search.fill("");
    await expect(frame.getByTestId("device-row")).toHaveCount(SHOWN_ROWS);
});

test("keyboard-focus", async ({ page, capture }) => {
    const frame = pageFrame(page);
    const scan = frame.getByTestId("scan-bar").locator('[data-action="scan"]');
    const focusedScan = scan.and(frame.locator(":focus"));
    // A click on the heading sets the keyboard's starting point at the top of the page frame.
    await frame.getByRole("heading", { name: "Bluetooth", exact: true }).click();

    for (let tab = 0; tab < MAX_TABS && (await focusedScan.count()) === 0; tab += 1) {
        await page.keyboard.press("Tab");
    }
    await focusedScan.waitFor({ state: "attached" });

    await capture("keyboard-focus", scan);
});

test("scanning-bar", async ({ page, capture }) => {
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");

    await bar.locator('[data-action="scan"]').click();
    await frame.locator('[data-testid="scan-bar"][data-status="scanning"][data-ours="true"]').waitFor();
    await bar
        .getByTestId("scan-countdown")
        .filter({ hasText: /\d:\d\d left/ })
        .waitFor();
    await capture("scanning-bar", bar);

    await bar.locator('[data-action="stop-scan"]').click();
    await frame.locator('[data-testid="scan-bar"][data-status="idle"]').waitFor();
});

test("scanning-nearby", async ({ page, mock, capture }) => {
    const frame = pageFrame(page);
    const bar = frame.getByTestId("scan-bar");

    mock.harness("ArmNearby", "uuu", String(NEARBY), String(NEARBY_DELAY_MS), String(NEARBY_EXPIRE_MS));
    await bar.locator('[data-action="scan"]').click();
    await expect(frame.getByTestId("device-row")).toHaveCount(SHOWN_ROWS + NEARBY);
    await capture("scanning-nearby", frame.getByTestId("device-row").filter({ hasText: "Nearby" }).last());

    await bar.locator('[data-action="stop-scan"]').click();
    mock.harness("DisarmNearby", "");
    await expect(frame.getByTestId("device-row")).toHaveCount(SHOWN_ROWS);
});

test("external-scan", async ({ page, mock, capture }) => {
    const frame = pageFrame(page);

    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "true");
    await frame.locator('[data-testid="scan-bar"][data-status="scanning"][data-ours="false"]').waitFor();
    await capture("external-scan", frame.getByTestId("scan-bar"));

    mock.harness("SetAdapterProperty", "ssv", ADAPTER, "Discovering", "b", "false");
    await frame.locator('[data-testid="scan-bar"][data-status="idle"]').waitFor();
});

test("details-open", async ({ page, capture }) => {
    const title = await openDetails(page, KEYBOARD);

    await capture("details-open", title);
});

test("details-closed", async ({ page, capture }) => {
    await closeDetails(page);

    await capture("details-closed", deviceRow(page, KEYBOARD).getByTestId("device-name"));
});

test("details-long-name", async ({ page, capture }) => {
    const title = await openDetails(page, LONG_NAME.address);
    await capture("details-long-name", title);

    await closeDetails(page);
});

test("details-advanced", async ({ page, capture }) => {
    const drawer = pageFrame(page).getByTestId("device-details");
    const advanced = drawer.getByTestId("service-actions");
    await openDetails(page, PHONE);

    await advanced.getByRole("button", { name: "Advanced" }).click();
    await drawer.locator('[data-action="connect-profile"]').waitFor();
    await capture("details-advanced", advanced);

    await closeDetails(page);
});

test("adapter-settings", async ({ page, capture }) => {
    const frame = pageFrame(page);
    const card = frame.getByTestId("adapter-card");
    const answerHere = frame.getByTestId("answer-here");

    await card.locator('[data-action="adapter-settings"]').click();
    await card.getByTestId("rename-adapter").waitFor();
    await capture("adapter-settings", card.getByTestId("rename-adapter"));

    // the prompts below reach the session's agent once it answers incoming requests; the switch waits for the helper
    await frame.locator('[data-testid="answer-here"]:enabled').waitFor({ state: "attached" });
    await toggleOf(answerHere).click();
    await frame.locator('[data-testid="answer-here"]:checked:enabled').waitFor({ state: "attached" });
    await card.locator('[data-action="adapter-settings"]').click();
    await card.getByTestId("rename-adapter").waitFor({ state: "hidden" });
});

test("row-menu", async ({ page, capture }) => {
    const frame = pageFrame(page);
    const menu = frame.getByRole("menu");

    await deviceRow(page, SPEAKER).locator('[data-action="menu"]').click();
    await menu.waitFor();
    await capture("row-menu", menu);

    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
});

for (const { state, item, testId } of DIALOGS) {
    test(state, async ({ page, capture }) => {
        const frame = pageFrame(page);
        const dialog = frame.getByTestId(testId);

        await deviceRow(page, SPEAKER).locator('[data-action="menu"]').click();
        await frame.locator(`[data-action="${item}"]`).click();
        await dialog.waitFor();
        await capture(state, dialog);

        await dialog.locator('[data-action="cancel"]').click();
        await dialog.waitFor({ state: "detached" });
    });
}

test("connect-refused", async ({ page, mock, capture }) => {
    const frame = pageFrame(page);
    const alert = frame.getByTestId("action-alert");

    mock.harness("FailNext", "ssss", devicePath(SPEAKER), "Connect", "org.bluez.Error.Busy", "Busy");
    await deviceRow(page, SPEAKER).locator('[data-action="connect"]').click();
    await alert.waitFor();
    await capture("connect-refused", alert);

    await alert.getByRole("button", { name: /^Close/ }).click();
    await alert.waitFor({ state: "detached" });
});

test.describe("an incoming request", () => {
    for (const { state, kind, method, signature, args } of PROMPTS) {
        test(state, async ({ page, mock, capture }) => {
            const frame = pageFrame(page);
            const prompt = frame.locator(`[data-testid="pairing-dialog"][data-kind="${kind}"]`);
            const ended = frame.locator('[data-testid="pairing-notice"][data-variant="info"]');

            mock.harness(method, signature, devicePath(WATCH), ...args);
            await prompt.waitFor();
            await capture(state, prompt);

            mock.harness("SimulateCancel", "s", devicePath(WATCH));
            await prompt.waitFor({ state: "detached" });
            await ended.waitFor();
            await ended.getByRole("button", { name: /close/i }).click();
            await ended.waitFor({ state: "detached" });
        });
    }
});

// Pairing through the page: the helper's agent answers the fake bluetoothd's prompts, and the page shows them.
// cockpit-ws --local-session serves one browser session per container, so these cases share one page in order.
// What they share: the adapter settings fold, opened in the first case; the devices each case pairs or leaves
// unpaired for a later one; the switch state the opt-in cases set. Each case arms the fake it needs first.
// Seeds: test/fake-bluez/00_adapter.py (hci0 "Test box", Example Keyboard 00:11:22:33:44:01, Example Headset
// 00:11:22:33:44:02); the phone, speaker and tablet come from AddDevice in beforeAll.

import { spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import * as v from "valibot";
import type { Peer } from "../harness/nixos-vm/knobs";
import {
    answerHere,
    anyPairingDialog,
    devicePath,
    deviceRow,
    expect,
    expectAccessible,
    lane,
    methodCallCount,
    pageFrame,
    pairingDialog,
    skipOnReal,
    test,
    toggleOf,
} from "./fixtures";

const ROOT = "/";
const MANAGER = "/org/bluez";
const BLUEZ_MOCK = "org.bluez.Mock";
const ADAPTER = "hci0";
const ADAPTER_PATH = "/org/bluez/hci0";
const ADAPTER_ALIAS = "Test box";
const KEYBOARD = { address: "00:11:22:33:44:01", alias: "Example Keyboard" };
const HEADSET = { address: "00:11:22:33:44:02", alias: "Example Headset" };
const PHONE = { address: "00:11:22:33:44:03", alias: "Example Phone" };
const SPEAKER = { address: "00:11:22:33:44:04", alias: "Example Speaker" };
const TABLET = { address: "00:11:22:33:44:05", alias: "Example Tablet" };
const DEVICE_IFACE = "org.bluez.Device1";
// the input profile, the one bluetoothd connects by itself; audio and telephony need a media or telephony daemon the VM has not
const HID_UUID = "00001124-0000-1000-8000-00805f9b34fb";
const PROMPT = '[data-testid="pairing-dialog"]';
const NEEDS_PEER = "needs the real-BlueZ VM's peer";
// a pairing over btproxy takes its time; the peer tests' expectations wait up to a minute each
const PEER_TEST_TIMEOUT = 120_000;

// The helper's second line is this marker, visible in its command line.
const HELPER_MARKER = "cockpit-bluetooth-agent";
// The in-container kill exits with this when the container sees the host's /proc: pid numbers there are the
// host's, so it must not kill by them, and the host route below takes over.
const HOST_PROC = 77;
// Under the container's own /proc (its init is /proc/1), kill every process whose command line carries the marker,
// this shell excepted; no procps needed, the images differ in what they ship.
const KILL_IN_CONTAINER = `
if [ "$(readlink /proc/self/ns/pid)" != "$(readlink /proc/1/ns/pid)" ]; then exit ${HOST_PROC}; fi
found=0
for dir in /proc/[0-9]*; do
    pid=\${dir#/proc/}
    [ "$pid" = "$$" ] && continue
    if tr '\\0' ' ' < "$dir/cmdline" 2>/dev/null | grep -q -- "${HELPER_MARKER}"; then
        kill -9 "$pid" && found=1
    fi
done
[ "$found" = 1 ]
`;

test.describe.configure({ mode: "serial" });

/** Runs a command inside the harness container, through the engine and container run.mts exported. */
function containerExec(args: string[]): ReturnType<typeof spawnSync> {
    const engine = process.env.HARNESS_ENGINE ?? "";
    const container = process.env.HARNESS_CONTAINER ?? "";

    return spawnSync(engine, ["exec", container, ...args], { encoding: "utf8" });
}

/** The pid namespace of a host process, null when it vanished; one the host may not read is an error, not a miss. */
function pidNamespace(pid: string): string | null {
    try {
        return readlinkSync(`/proc/${pid}/ns/pid`);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EACCES") {
            throw new Error(`cannot read /proc/${pid}/ns/pid: permission denied`);
        }

        return null;
    }
}

/** The pid a host process has inside its own namespace: the last field of NSpid in its status. */
function namespacedPid(pid: string): string | undefined {
    const nspid = /^NSpid:\s+(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];

    return nspid?.trim().split(/\s+/).at(-1);
}

/**
 * The helper's pid inside the container, read from the host: for a rootless podman that mounts the host's /proc
 * into the container (PODMAN_RUN_ARGS, see run.mts). The container's init names the pid namespace, the helper is
 * the host process in that namespace whose command line carries the marker, and NSpid gives its pid in there.
 */
function helperPidInContainer(): string {
    const engine = process.env.HARNESS_ENGINE ?? "";
    const container = process.env.HARNESS_CONTAINER ?? "";
    const inspect = spawnSync(engine, ["inspect", "-f", "{{.State.Pid}}", container], { encoding: "utf8" });
    if (inspect.status !== 0 || inspect.stdout.trim() === "") {
        throw new Error(`${engine} inspect gave no init pid for ${container}: ${inspect.stderr}`);
    }
    const namespace = readlinkSync(`/proc/${inspect.stdout.trim()}/ns/pid`);
    const listed = spawnSync("pgrep", ["-f", HELPER_MARKER], { encoding: "utf8" });
    if (listed.status !== 0 && listed.status !== 1) {
        throw new Error(`pgrep failed: ${listed.stderr}`);
    }
    const candidates = listed.stdout.split("\n").filter((pid) => pid !== "");

    for (const pid of candidates) {
        if (pidNamespace(pid) !== namespace) {
            continue;
        }
        const inside = namespacedPid(pid);
        if (inside !== undefined) {
            return inside;
        }
    }

    throw new Error(`no helper in the container's pid namespace among ${candidates.join(", ") || "no candidate"}`);
}

/** End the helper the way a crash would: in the container under its own /proc, from the host under the host's. */
function killHelper(): void {
    const inside = containerExec(["sh", "-c", KILL_IN_CONTAINER]);
    if (inside.status === 0) {
        return;
    }
    if (inside.status !== HOST_PROC) {
        throw new Error(`the kill in the container failed: ${inside.stderr}`);
    }

    const killed = containerExec(["kill", "-9", helperPidInContainer()]);
    if (killed.status !== 0) {
        throw new Error(`the kill through the container failed: ${killed.stderr}`);
    }
}

function notices(page: Page, variant: string): Locator {
    return pageFrame(page).locator(`[data-testid="pairing-notice"][data-variant="${variant}"]`);
}

function notice(page: Page, variant: string, text: string): Locator {
    return notices(page, variant).filter({ hasText: text });
}

function progress(page: Page, address: string): Locator {
    return pageFrame(page).locator(`[data-testid="pairing-progress"][data-device="${devicePath(address)}"]`);
}

/** A danger notice stays until closed; closed here, it does not cover the adapter card for the next case. */
async function close(danger: Locator): Promise<void> {
    await danger.getByRole("button", { name: /close/i }).click();
    await expect(danger).toHaveCount(0);
}

/** The browser's own word that the tab went out of sight; cockpit.js turns it into its visibilitychange. */
async function setHidden(page: Page, hidden: boolean): Promise<void> {
    await pageFrame(page)
        .locator("body")
        .evaluate((_body, value) => {
            Object.defineProperty(document, "hidden", { value, configurable: true });
            document.dispatchEvent(new Event("visibilitychange"));
        }, hidden);
}

/** The fake's record of the latest agent answer, as busctl prints the property: `s "<method>:<outcome>"`. */
function lastAgentReply(mock: { property: (path: string, iface: string, name: string) => string }): string {
    return mock.property(MANAGER, BLUEZ_MOCK, "LastAgentReply");
}

test.beforeAll(({ mock }) => {
    // the fake's seeds; the VM lane has the peer alone
    if (lane.real) return;

    for (const device of [PHONE, SPEAKER, TABLET]) {
        mock.call(ROOT, BLUEZ_MOCK, "AddDevice", "sss", ADAPTER, device.address, device.alias);
    }
});

test("the page loads, the helper is ready, and no agent is registered yet", async ({ page, mock }) => {
    skipOnReal("dbusmock's call counts are the fake's");
    await page.goto("/bluetooth");
    // The switch lives in the adapter settings, folded away by default; opened once, the fold stays open.
    await pageFrame(page)
        .getByRole("button", { name: /^Adapter settings/ })
        .click();

    await expect(answerHere(page)).toBeVisible();
    await expect(answerHere(page)).toBeEnabled();
    await expect(answerHere(page)).not.toBeChecked();
    await expectAccessible(page);
    expect(methodCallCount(mock, MANAGER, "RegisterAgent")).toBe(0);
});

test("our Pair registers the agent for its duration, asks to confirm the passkey, and pairs on Confirm", async ({
    page,
    mock,
}) => {
    skipOnReal("armed prompts and dbusmock's call counts are the fake's");
    mock.harness("ArmNextPair", "sss", devicePath(PHONE.address), "RequestConfirmation", "42817");

    await deviceRow(page, PHONE.address).locator('[data-action="pair"]').click();

    const confirm = pairingDialog(page, "confirm");
    await expect(confirm).toBeVisible();
    await expect(confirm.getByTestId("pairing-code")).toContainText("042 817");
    await expect(confirm).toContainText(PHONE.alias);
    await expect(confirm).toContainText(PHONE.address);
    await expect(confirm).toContainText(ADAPTER_ALIAS);
    await expectAccessible(page);
    expect(methodCallCount(mock, MANAGER, "RegisterAgent")).toBe(1);
    expect(methodCallCount(mock, MANAGER, "UnregisterAgent")).toBe(0);
    await confirm.locator('[data-action="confirm"]').click();

    await expect(deviceRow(page, PHONE.address)).toHaveAttribute("data-paired", "true");
    await expect(notice(page, "success", `${PHONE.alias} paired.`)).toBeVisible();
    expect(lastAgentReply(mock)).toBe('s "RequestConfirmation:ok"');
    await expect.poll(() => methodCallCount(mock, MANAGER, "UnregisterAgent")).toBe(1);
    expect(methodCallCount(mock, MANAGER, "RequestDefaultAgent")).toBe(0);
});

test("Reject answers Rejected and the page says the request was rejected", async ({ page, mock }) => {
    skipOnReal("armed prompts are the fake's");
    mock.harness("ArmNextPair", "sss", devicePath(KEYBOARD.address), "RequestConfirmation", "42817");

    await deviceRow(page, KEYBOARD.address).locator('[data-action="pair"]').click();
    await pairingDialog(page, "confirm").locator('[data-action="reject"]').click();

    const rejected = notice(page, "danger", "The pairing request was rejected.");
    await expect(rejected).toBeVisible();
    await expect(deviceRow(page, KEYBOARD.address)).toHaveAttribute("data-paired", "false");
    expect(lastAgentReply(mock)).toBe('s "RequestConfirmation:org.bluez.Error.Rejected"');
    await close(rejected);
});

test("Enter PIN sends the PIN as typed, zeros included", async ({ page, mock }) => {
    skipOnReal("armed prompts are the fake's");
    mock.harness("ArmNextPair", "sss", devicePath(KEYBOARD.address), "RequestPinCode", "");

    await deviceRow(page, KEYBOARD.address).locator('[data-action="pair"]').click();
    const prompt = pairingDialog(page, "request-pin");
    await prompt.locator("#pairing-dialog-input").fill("0042");
    await prompt.locator('[data-action="submit"]').click();

    await expect(deviceRow(page, KEYBOARD.address)).toHaveAttribute("data-paired", "true");
    expect(lastAgentReply(mock)).toBe('s "RequestPinCode:0042"');
});

test("Cancel on our own prompt sends CancelPairing once and ends quietly", async ({ page, mock }) => {
    skipOnReal("armed prompts and dbusmock's call counts are the fake's");
    mock.harness("ArmNextPair", "sss", devicePath(SPEAKER.address), "RequestPasskey", "");

    await deviceRow(page, SPEAKER.address).locator('[data-action="pair"]').click();
    const prompt = pairingDialog(page, "request-passkey");
    await expect(prompt).toBeVisible();
    // the prompt's backdrop covers the row and the toasts; the prompt's own Cancel runs CancelPairing
    await prompt.locator('[data-action="cancel"]').click();

    await expect(anyPairingDialog(page)).toHaveCount(0);
    await expect(notice(page, "info", "Pairing was cancelled.")).toBeVisible();
    // the Pair and the cancel have both settled once the device's progress notice is gone
    await expect(progress(page, SPEAKER.address)).toHaveCount(0);
    await expect(notices(page, "danger")).toHaveCount(0);
    await expect(deviceRow(page, SPEAKER.address)).toHaveAttribute("data-paired", "false");
    expect(methodCallCount(mock, devicePath(SPEAKER.address), "CancelPairing")).toBe(1);
});

test("a stored pin behaviour asks for the PIN on every Pair, and pairs on 0000 only", async ({ page, mock }) => {
    skipOnReal("SetPairingBehaviour is the fake's");
    mock.harness("SetPairingBehaviour", "os", devicePath(TABLET.address), "pin");

    await deviceRow(page, TABLET.address).locator('[data-action="pair"]').click();
    const prompt = pairingDialog(page, "request-pin");
    await prompt.locator("#pairing-dialog-input").fill("1234");
    await prompt.locator('[data-action="submit"]').click();
    await close(notice(page, "danger", "The devices could not verify each other."));
    await expect(deviceRow(page, TABLET.address)).toHaveAttribute("data-paired", "false");

    await deviceRow(page, TABLET.address).locator('[data-action="pair"]').click();
    await pairingDialog(page, "request-pin").locator("#pairing-dialog-input").fill("0000");
    await pairingDialog(page, "request-pin").locator('[data-action="submit"]').click();
    await expect(deviceRow(page, TABLET.address)).toHaveAttribute("data-paired", "true");
    expect(lastAgentReply(mock)).toBe('s "RequestPinCode:0000"');
    mock.harness("SetPairingBehaviour", "os", devicePath(TABLET.address), "just-works");
});

test("a failed pairing shows why and leaves the device unpaired", async ({ page, mock }) => {
    skipOnReal("FailNextPair is the fake's");
    mock.harness("FailNextPair", "ss", devicePath(SPEAKER.address), "org.bluez.Error.AuthenticationFailed");

    await deviceRow(page, SPEAKER.address).locator('[data-action="pair"]').click();

    const failure = notice(page, "danger", "The devices could not verify each other.");
    await expect(failure).toBeVisible();
    await expect(deviceRow(page, SPEAKER.address)).toHaveAttribute("data-paired", "false");
    await close(failure);
});

test("once the device is paired, the prompt and the toast only wait for the finish, with nothing to cancel", async ({
    page,
    mock,
}) => {
    skipOnReal("armed prompts, MarkPaired and FinishPair are the fake's");
    mock.harness("ArmNextPair", "sss", devicePath(SPEAKER.address), "DisplayPasskey", "123456");

    await deviceRow(page, SPEAKER.address).locator('[data-action="pair"]').click();
    const prompt = pairingDialog(page, "display-passkey");
    await expect(prompt.getByTestId("pairing-code")).toContainText("123 456");
    await expect(prompt.locator('[data-action="cancel-pairing"]')).toBeEnabled();
    await expect(progress(page, SPEAKER.address)).toHaveAttribute("data-phase", "pairing");
    const speaker = deviceRow(page, SPEAKER.address);
    await expect(speaker.getByTestId("device-status")).toContainText("Pairing...");
    await expect(speaker.locator('[data-action="cancel-pairing"]')).toHaveCount(1);

    mock.harness("MarkPaired", "s", devicePath(SPEAKER.address));

    await expect(prompt).toHaveAttribute("data-finishing", "true");
    await expect(prompt.getByTestId("pairing-finishing")).toBeVisible();
    await expect(prompt.locator('[data-action="cancel-pairing"]')).toBeDisabled();
    await expect(progress(page, SPEAKER.address)).toHaveAttribute("data-phase", "finishing");
    await expect(progress(page, SPEAKER.address).locator('[data-action="cancel-pairing"]')).toHaveCount(0);
    await expect(speaker.getByTestId("device-status")).toContainText("Paired. Finishing...");
    await expect(speaker.locator('[data-action="cancel-pairing"]')).toHaveCount(0);
    // the row's main action is Details, nothing to cancel; the kebab menu stays
    await expect(speaker.locator('button[data-action]:not([data-action="menu"])')).toHaveCount(1);
    await expect(speaker.locator('button[data-action="details"]')).toHaveCount(1);
    await expect(speaker.locator('[data-action="menu"]')).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(prompt).toBeVisible();

    mock.harness("FinishPair", "s", devicePath(SPEAKER.address));

    await expect(anyPairingDialog(page)).toHaveCount(0);
    await expect(notice(page, "success", `${SPEAKER.alias} paired.`)).toBeVisible();
    await expect(deviceRow(page, SPEAKER.address)).toHaveAttribute("data-paired", "true");
    expect(methodCallCount(mock, devicePath(SPEAKER.address), "CancelPairing")).toBe(1);
});

test("Answer pairing requests here registers the agent as default, and an incoming request then prompts", async ({
    page,
    mock,
}) => {
    skipOnReal("SimulateRequestAuthorization and dbusmock's call counts are the fake's");
    const registrations = methodCallCount(mock, MANAGER, "RegisterAgent");

    // a controlled switch: checked while the claim is on its way, enabled again once the helper answers, so click
    // and wait rather than check()
    await toggleOf(answerHere(page)).click();
    await expect(answerHere(page)).toBeChecked();
    await expect(answerHere(page)).toBeEnabled();
    expect(methodCallCount(mock, MANAGER, "RegisterAgent")).toBe(registrations + 1);
    expect(methodCallCount(mock, MANAGER, "RequestDefaultAgent")).toBe(1);

    mock.harness("SimulateRequestAuthorization", "s", devicePath(HEADSET.address));

    const prompt = pairingDialog(page, "authorize");
    await expect(prompt).toContainText(`Allow pairing with ${HEADSET.alias}?`);
    await prompt.locator('[data-action="confirm"]').click();
    await expect.poll(() => lastAgentReply(mock)).toBe('s "RequestAuthorization:ok"');
});

test("a display passkey updates in the same prompt, and Cancel from bluetoothd ends it with a word", async ({
    page,
    mock,
}) => {
    skipOnReal("SimulateDisplayPasskey is the fake's");
    mock.harness("SimulateDisplayPasskey", "suq", devicePath(HEADSET.address), "123456", "0");

    const prompt = pairingDialog(page, "display-passkey");
    await expect(prompt.getByTestId("pairing-code")).toContainText("123 456");
    await expect(prompt.getByTestId("pairing-entered")).toHaveText("0 of 6 digits entered");
    const opened = await prompt.elementHandle();
    mock.harness("SimulateDisplayPasskey", "suq", devicePath(HEADSET.address), "123456", "3");
    await expect(prompt.getByTestId("pairing-entered")).toHaveText("3 of 6 digits entered");
    expect(await prompt.evaluate((node, first) => node === first, opened)).toBe(true);

    mock.harness("SimulateCancel", "s", devicePath(HEADSET.address));

    await expect(anyPairingDialog(page)).toHaveCount(0);
    await expect(notice(page, "info", "Request ended")).toBeVisible();
});

// The body once put the sentence 0 px above "Device address" with the identity rows 16 px apart; it is one stack now,
// every gap the rows' own.
test("a prompt's sentence sits one row gap above its identity rows", async ({ page, mock }) => {
    skipOnReal("SimulateRequestConfirmation is the fake's");
    mock.harness("SimulateRequestConfirmation", "su", devicePath(HEADSET.address), "42817");

    const prompt = pairingDialog(page, "confirm");
    await expect(prompt.getByTestId("pairing-code")).toContainText("042 817");
    const gaps = await prompt.evaluate((node) => {
        const sentence = node.querySelector("#pairing-dialog-body > p");
        const list = node.querySelector(".pf-v6-c-description-list");
        const firstRow = list?.querySelector(".pf-v6-c-description-list__group") ?? null;
        const edge = (element: Element | null, side: "top" | "bottom"): number =>
            element?.getBoundingClientRect()[side] ?? Number.NaN;

        return {
            sentenceToRows: edge(firstRow, "top") - edge(sentence, "bottom"),
            rowGap: Number.parseFloat(list === null ? "" : getComputedStyle(list).rowGap),
        };
    });
    expect(gaps.rowGap).toBeGreaterThan(0);
    expect(Math.abs(gaps.sentenceToRows - gaps.rowGap)).toBeLessThanOrEqual(2);

    mock.harness("SimulateCancel", "s", devicePath(HEADSET.address));
    await expect(anyPairingDialog(page)).toHaveCount(0);
});

test("turning the switch off unregisters the agent, which has nothing else to do", async ({ page, mock }) => {
    skipOnReal("dbusmock's call counts are the fake's");
    const registrations = methodCallCount(mock, MANAGER, "RegisterAgent");
    const removals = methodCallCount(mock, MANAGER, "UnregisterAgent");

    await toggleOf(answerHere(page)).click();

    await expect(answerHere(page)).not.toBeChecked();
    await expect(answerHere(page)).toBeEnabled();
    expect(methodCallCount(mock, MANAGER, "UnregisterAgent")).toBe(removals + 1);
    expect(methodCallCount(mock, MANAGER, "RegisterAgent")).toBe(registrations);
    expect(methodCallCount(mock, MANAGER, "RequestDefaultAgent")).toBe(1);
});

test("hiding the page gives the opt-in up; showing it again does not take it back", async ({ page, mock }) => {
    skipOnReal("dbusmock's call counts are the fake's");
    await toggleOf(answerHere(page)).click();
    await expect(answerHere(page)).toBeChecked();
    await expect(answerHere(page)).toBeEnabled();
    const removals = methodCallCount(mock, MANAGER, "UnregisterAgent");

    await setHidden(page, true);

    await expect(answerHere(page)).not.toBeChecked();
    await expect.poll(() => methodCallCount(mock, MANAGER, "UnregisterAgent")).toBe(removals + 1);

    await setHidden(page, false);
    await expect(answerHere(page)).toBeEnabled();
    await expect(answerHere(page)).not.toBeChecked();
    expect(methodCallCount(mock, MANAGER, "RequestDefaultAgent")).toBe(2);
});

test("a release from bluetoothd turns the switch off with a word, and it can be turned on again", async ({
    page,
    mock,
}) => {
    skipOnReal("SimulateRelease is the fake's");
    await toggleOf(answerHere(page)).click();
    await expect(answerHere(page)).toBeChecked();
    await expect(answerHere(page)).toBeEnabled();

    mock.harness("SimulateRelease", "");

    await expect(answerHere(page)).not.toBeChecked();
    await expect(notice(page, "warning", "This session no longer answers pairing requests.")).toBeVisible();
    await expect(answerHere(page)).toBeEnabled();

    await toggleOf(answerHere(page)).click();
    await expect(answerHere(page)).toBeChecked();
    await expect(answerHere(page)).toBeEnabled();
    expect(methodCallCount(mock, MANAGER, "RequestDefaultAgent")).toBe(4);
});

test("a helper that dies leaves the page in the failed state; the retry starts fresh, opt-in off", async ({ page }) => {
    skipOnReal("the helper is killed in the harness container");
    killHelper();

    await expect(pageFrame(page).getByTestId("pairing-failed")).toBeVisible();
    await expect(answerHere(page)).toBeDisabled();
    await pageFrame(page).getByTestId("pairing-retry").click();

    await expect(pageFrame(page).getByTestId("pairing-failed")).toHaveCount(0);
    await expect(answerHere(page)).toBeEnabled();
    await expect(answerHere(page)).not.toBeChecked();
});

// The VM lane's peer: the second btvirt controller, with bluez-simple-agent answering yes to everything. The page's
// agent is KeyboardDisplay, so a DisplayYesNo peer brings the confirm prompt and a NoInputNoOutput peer no prompt at
// all; test.nix runs this spec once per kind, on fresh controllers each. Forget stops the scan if it is still on.
/** The peer, which the VM lane alone has; the groups below skip on the container lane before any test reads it. */
function thePeer(): Peer {
    if (!lane.real) throw new Error("the peer exists on the VM lane alone");

    return lane.peer;
}

/** Arms a sensor in the page frame: every pairing prompt mounted from now on counts, however short its life. */
async function armPromptSensor(page: Page): Promise<void> {
    await pageFrame(page)
        .locator("body")
        .evaluate((body, prompt) => {
            const sensing = window as Window & { promptsSeen?: number; promptSensor?: MutationObserver };
            const isPrompt = (node: Node): boolean =>
                node instanceof Element && (node.matches(prompt) || node.querySelector(prompt) !== null);
            let seen = 0;
            sensing.promptSensor?.disconnect();
            sensing.promptsSeen = seen;
            sensing.promptSensor = new MutationObserver((records) => {
                for (const node of records.flatMap((record) => [...record.addedNodes])) {
                    if (!isPrompt(node)) continue;
                    seen += 1;
                    sensing.promptsSeen = seen;
                }
            });
            sensing.promptSensor.observe(body, { childList: true, subtree: true });
        }, PROMPT);
}

/** How many prompts the sensor saw since it was armed; the sensor stops here. */
async function promptsSeen(page: Page): Promise<number> {
    return pageFrame(page)
        .locator("body")
        .evaluate(() => {
            const sensing = window as Window & { promptsSeen?: number; promptSensor?: MutationObserver };
            sensing.promptSensor?.disconnect();
            if (sensing.promptsSeen === undefined) throw new Error("the prompt sensor was never armed");

            return sensing.promptsSeen;
        });
}

test.describe("with the peer", () => {
    test.skip(!lane.real, NEEDS_PEER);
    test.setTimeout(PEER_TEST_TIMEOUT);

    test.beforeAll(async ({ sharedPage }) => {
        await sharedPage.goto("/bluetooth");
    });

    test("a scan finds the peer", async ({ page }) => {
        const bar = pageFrame(page).getByTestId("scan-bar");
        await bar.locator('[data-action="scan"]').click();
        await expect(bar).toHaveAttribute("data-status", "scanning");

        await expect(deviceRow(page, thePeer().address)).toBeVisible({ timeout: 60_000 });
    });

    test("a DisplayYesNo peer asks to confirm the passkey, and Confirm pairs", async ({ page, bluez }) => {
        const peer = thePeer();
        test.skip(peer.capability !== "DisplayYesNo", "needs a peer whose agent confirms a passkey");
        const device = deviceRow(page, peer.address);
        const name = (await device.getByTestId("device-name").textContent()) ?? "";
        await armPromptSensor(page);

        await device.locator('[data-action="pair"]').click();
        const confirm = pairingDialog(page, "confirm");
        await expect(confirm).toBeVisible({ timeout: 60_000 });
        await expect(confirm.getByTestId("pairing-code")).toContainText(/\d{3} \d{3}/);
        await confirm.locator('[data-action="confirm"]').click();

        await expect(device).toHaveAttribute("data-paired", "true", { timeout: 60_000 });
        await expect(notice(page, "success", `${name} paired.`)).toBeVisible();
        expect(bluez.property(devicePath(peer.address), DEVICE_IFACE, "Paired")).toBe("b true");
        // the sensor the no-prompt test trusts saw this prompt
        expect(await promptsSeen(page)).toBeGreaterThan(0);
    });

    test("a NoInputNoOutput peer pairs with no prompt at all", async ({ page, bluez }) => {
        const peer = thePeer();
        test.skip(peer.capability !== "NoInputNoOutput", "needs a peer whose agent can answer nothing");
        const device = deviceRow(page, peer.address);
        const name = (await device.getByTestId("device-name").textContent()) ?? "";
        await armPromptSensor(page);

        await device.locator('[data-action="pair"]').click();

        await expect(device).toHaveAttribute("data-paired", "true", { timeout: 60_000 });
        await expect(notice(page, "success", `${name} paired.`)).toBeVisible();
        expect(await promptsSeen(page), "prompts mounted during the pairing").toBe(0);
        expect(bluez.property(devicePath(peer.address), DEVICE_IFACE, "Paired")).toBe("b true");
    });
});

test.describe("with the paired peer", () => {
    test.skip(!lane.real, NEEDS_PEER);
    test.setTimeout(PEER_TEST_TIMEOUT);

    test("Trust through the menu is written to the paired peer", async ({ page, bluez }) => {
        const device = deviceRow(page, thePeer().address);

        await device.locator('[data-action="menu"]').click();
        await pageFrame(page).locator('[data-action="trust"]').click();

        await expect(device).toHaveAttribute("data-trusted", "true");
        expect(bluez.property(devicePath(thePeer().address), DEVICE_IFACE, "Trusted")).toBe("b true");
    });

    test("Connect to a peer with the input profile ends connected, with no alert", async ({ page, bluez }) => {
        const device = deviceRow(page, thePeer().address);
        const uuids = v.parse(v.array(v.string()), bluez.value(devicePath(thePeer().address), DEVICE_IFACE, "UUIDs"));
        test.skip(!uuids.includes(HID_UUID), `the peer offers no profile this system connects to: ${uuids.join(", ")}`);

        await device.locator('[data-action="connect"]').click();

        await expect(device).toHaveAttribute("data-connected", "true", { timeout: 60_000 });
        // Connected comes with the link; the reply, and any error in it, comes when the row's next action is offered
        await expect(device.locator('[data-action="disconnect"]')).toBeEnabled({ timeout: 60_000 });
        await expect(pageFrame(page).getByTestId("action-alert")).toHaveCount(0);
    });

    test("Forget removes the peer, from the list and from bluetoothd", async ({ page, bluez }) => {
        const frame = pageFrame(page);
        const device = deviceRow(page, thePeer().address);
        const bar = frame.getByTestId("scan-bar");
        // a scan still on would find the forgotten peer again at once
        if ((await bar.getAttribute("data-status")) === "scanning")
            await bar.locator('[data-action="stop-scan"]').click();
        await expect(bar).toHaveAttribute("data-status", "idle");

        await device.locator('[data-action="menu"]').click();
        await frame.locator('[data-action="forget"]').click();
        await frame.getByTestId("confirm-dialog").locator('[data-action="confirm"]').click();

        await expect(device).toHaveCount(0);
        const paths = Object.keys(bluez.inventory());
        expect(paths).toContain(ADAPTER_PATH);
        expect(paths).not.toContain(devicePath(thePeer().address));
    });
});

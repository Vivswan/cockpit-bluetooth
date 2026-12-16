// Pairing through the page: the helper's agent answers the fake bluetoothd's prompts, and the page shows them.
// cockpit-ws --local-session serves one browser session per container, so these cases share one page in order.
// What they share: the adapter settings fold, opened in the first case; the devices each case pairs or leaves
// unpaired for a later one; the switch state the opt-in cases set. Each case arms the fake it needs first.
// Seeds: test/fake-bluez/00_adapter.py (hci0 "Test box", Example Keyboard 00:11:22:33:44:01, Example Headset
// 00:11:22:33:44:02); the phone, speaker and tablet come from AddDevice in beforeAll.

import { spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { expect, expectAccessible, pageFrame, real, test, toggleOf } from "./fixtures";

const ROOT = "/";
const MANAGER = "/org/bluez";
const BLUEZ_MOCK = "org.bluez.Mock";
const DBUS_MOCK = "org.freedesktop.DBus.Mock";
const ADAPTER = "hci0";
const ADAPTER_ALIAS = "Test box";
const KEYBOARD = { address: "00:11:22:33:44:01", alias: "Example Keyboard" };
const HEADSET = { address: "00:11:22:33:44:02", alias: "Example Headset" };
const PHONE = { address: "00:11:22:33:44:03", alias: "Example Phone" };
const SPEAKER = { address: "00:11:22:33:44:04", alias: "Example Speaker" };
const TABLET = { address: "00:11:22:33:44:05", alias: "Example Tablet" };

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
test.skip(real, "drives the fake BlueZ: armed prompts, dbusmock's call counts and the helper killed in its container");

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

function devicePath(address: string): string {
    return `/org/bluez/${ADAPTER}/dev_${address.replaceAll(":", "_")}`;
}

function row(page: Page, address: string): Locator {
    return pageFrame(page).locator(`[data-testid="device-row"][data-address="${address}"]`);
}

function dialog(page: Page, kind: string): Locator {
    return pageFrame(page).locator(`[data-testid="pairing-dialog"][data-kind="${kind}"]`);
}

function anyDialog(page: Page): Locator {
    return pageFrame(page).locator('[data-testid="pairing-dialog"]');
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

function answerHere(page: Page): Locator {
    return pageFrame(page).getByTestId("answer-here");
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

/** How many times the fake saw a method on an object; busctl prints `a(tav) <count> ...`. */
function calls(mock: { call: (...args: string[]) => string }, path: string, method: string): number {
    const [, count] = mock.call(path, DBUS_MOCK, "GetMethodCalls", "s", method).split(" ");

    return Number(count);
}

test.beforeAll(({ mock }) => {
    for (const device of [PHONE, SPEAKER, TABLET]) {
        mock.call(ROOT, BLUEZ_MOCK, "AddDevice", "sss", ADAPTER, device.address, device.alias);
    }
});

test("the page loads, the helper is ready, and no agent is registered yet", async ({ page, mock }) => {
    await page.goto("/bluetooth");
    // The switch lives in the adapter settings, folded away by default; opened once, the fold stays open.
    await pageFrame(page)
        .getByRole("button", { name: /^Adapter settings/ })
        .click();

    await expect(answerHere(page)).toBeVisible();
    await expect(answerHere(page)).toBeEnabled();
    await expect(answerHere(page)).not.toBeChecked();
    await expectAccessible(page);
    expect(calls(mock, MANAGER, "RegisterAgent")).toBe(0);
});

test("our Pair registers the agent for its duration, asks to confirm the passkey, and pairs on Confirm", async ({
    page,
    mock,
}) => {
    mock.harness("ArmNextPair", "sss", devicePath(PHONE.address), "RequestConfirmation", "42817");

    await row(page, PHONE.address).locator('[data-action="pair"]').click();

    const confirm = dialog(page, "confirm");
    await expect(confirm).toBeVisible();
    await expect(confirm.getByTestId("pairing-code")).toContainText("042 817");
    await expect(confirm).toContainText(PHONE.alias);
    await expect(confirm).toContainText(PHONE.address);
    await expect(confirm).toContainText(ADAPTER_ALIAS);
    await expectAccessible(page);
    expect(calls(mock, MANAGER, "RegisterAgent")).toBe(1);
    expect(calls(mock, MANAGER, "UnregisterAgent")).toBe(0);
    await confirm.locator('[data-action="confirm"]').click();

    await expect(row(page, PHONE.address)).toHaveAttribute("data-paired", "true");
    await expect(notice(page, "success", `${PHONE.alias} paired.`)).toBeVisible();
    expect(lastAgentReply(mock)).toBe('s "RequestConfirmation:ok"');
    await expect.poll(() => calls(mock, MANAGER, "UnregisterAgent")).toBe(1);
    expect(calls(mock, MANAGER, "RequestDefaultAgent")).toBe(0);
});

test("Reject answers Rejected and the page says the request was rejected", async ({ page, mock }) => {
    mock.harness("ArmNextPair", "sss", devicePath(KEYBOARD.address), "RequestConfirmation", "42817");

    await row(page, KEYBOARD.address).locator('[data-action="pair"]').click();
    await dialog(page, "confirm").locator('[data-action="reject"]').click();

    const rejected = notice(page, "danger", "The pairing request was rejected.");
    await expect(rejected).toBeVisible();
    await expect(row(page, KEYBOARD.address)).toHaveAttribute("data-paired", "false");
    expect(lastAgentReply(mock)).toBe('s "RequestConfirmation:org.bluez.Error.Rejected"');
    await close(rejected);
});

test("Enter PIN sends the PIN as typed, zeros included", async ({ page, mock }) => {
    mock.harness("ArmNextPair", "sss", devicePath(KEYBOARD.address), "RequestPinCode", "");

    await row(page, KEYBOARD.address).locator('[data-action="pair"]').click();
    const prompt = dialog(page, "request-pin");
    await prompt.locator("#pairing-dialog-input").fill("0042");
    await prompt.locator('[data-action="submit"]').click();

    await expect(row(page, KEYBOARD.address)).toHaveAttribute("data-paired", "true");
    expect(lastAgentReply(mock)).toBe('s "RequestPinCode:0042"');
});

test("Cancel on our own prompt sends CancelPairing once and ends quietly", async ({ page, mock }) => {
    mock.harness("ArmNextPair", "sss", devicePath(SPEAKER.address), "RequestPasskey", "");

    await row(page, SPEAKER.address).locator('[data-action="pair"]').click();
    const prompt = dialog(page, "request-passkey");
    await expect(prompt).toBeVisible();
    // the prompt's backdrop covers the row and the toasts; the prompt's own Cancel runs CancelPairing
    await prompt.locator('[data-action="cancel"]').click();

    await expect(anyDialog(page)).toHaveCount(0);
    await expect(notice(page, "info", "Pairing was cancelled.")).toBeVisible();
    // the Pair and the cancel have both settled once the device's progress notice is gone
    await expect(progress(page, SPEAKER.address)).toHaveCount(0);
    await expect(notices(page, "danger")).toHaveCount(0);
    await expect(row(page, SPEAKER.address)).toHaveAttribute("data-paired", "false");
    expect(calls(mock, devicePath(SPEAKER.address), "CancelPairing")).toBe(1);
});

test("a stored pin behaviour asks for the PIN on every Pair, and pairs on 0000 only", async ({ page, mock }) => {
    mock.harness("SetPairingBehaviour", "os", devicePath(TABLET.address), "pin");

    await row(page, TABLET.address).locator('[data-action="pair"]').click();
    const prompt = dialog(page, "request-pin");
    await prompt.locator("#pairing-dialog-input").fill("1234");
    await prompt.locator('[data-action="submit"]').click();
    await close(notice(page, "danger", "The devices could not verify each other."));
    await expect(row(page, TABLET.address)).toHaveAttribute("data-paired", "false");

    await row(page, TABLET.address).locator('[data-action="pair"]').click();
    await dialog(page, "request-pin").locator("#pairing-dialog-input").fill("0000");
    await dialog(page, "request-pin").locator('[data-action="submit"]').click();
    await expect(row(page, TABLET.address)).toHaveAttribute("data-paired", "true");
    expect(lastAgentReply(mock)).toBe('s "RequestPinCode:0000"');
    mock.harness("SetPairingBehaviour", "os", devicePath(TABLET.address), "just-works");
});

test("a failed pairing shows why and leaves the device unpaired", async ({ page, mock }) => {
    mock.harness("FailNextPair", "ss", devicePath(SPEAKER.address), "org.bluez.Error.AuthenticationFailed");

    await row(page, SPEAKER.address).locator('[data-action="pair"]').click();

    const failure = notice(page, "danger", "The devices could not verify each other.");
    await expect(failure).toBeVisible();
    await expect(row(page, SPEAKER.address)).toHaveAttribute("data-paired", "false");
    await close(failure);
});

test("once the device is paired, the prompt and the toast only wait for the finish, with nothing to cancel", async ({
    page,
    mock,
}) => {
    mock.harness("ArmNextPair", "sss", devicePath(SPEAKER.address), "DisplayPasskey", "123456");

    await row(page, SPEAKER.address).locator('[data-action="pair"]').click();
    const prompt = dialog(page, "display-passkey");
    await expect(prompt.getByTestId("pairing-code")).toContainText("123 456");
    await expect(prompt.locator('[data-action="cancel-pairing"]')).toBeEnabled();
    await expect(progress(page, SPEAKER.address)).toHaveAttribute("data-phase", "pairing");
    const speaker = row(page, SPEAKER.address);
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

    await expect(anyDialog(page)).toHaveCount(0);
    await expect(notice(page, "success", `${SPEAKER.alias} paired.`)).toBeVisible();
    await expect(row(page, SPEAKER.address)).toHaveAttribute("data-paired", "true");
    expect(calls(mock, devicePath(SPEAKER.address), "CancelPairing")).toBe(1);
});

test("Answer pairing requests here registers the agent as default, and an incoming request then prompts", async ({
    page,
    mock,
}) => {
    const registrations = calls(mock, MANAGER, "RegisterAgent");

    // a controlled switch: checked while the claim is on its way, enabled again once the helper answers, so click
    // and wait rather than check()
    await toggleOf(answerHere(page)).click();
    await expect(answerHere(page)).toBeChecked();
    await expect(answerHere(page)).toBeEnabled();
    expect(calls(mock, MANAGER, "RegisterAgent")).toBe(registrations + 1);
    expect(calls(mock, MANAGER, "RequestDefaultAgent")).toBe(1);

    mock.harness("SimulateRequestAuthorization", "s", devicePath(HEADSET.address));

    const prompt = dialog(page, "authorize");
    await expect(prompt).toContainText(`Allow pairing with ${HEADSET.alias}?`);
    await prompt.locator('[data-action="confirm"]').click();
    await expect.poll(() => lastAgentReply(mock)).toBe('s "RequestAuthorization:ok"');
});

test("a display passkey updates in the same prompt, and Cancel from bluetoothd ends it with a word", async ({
    page,
    mock,
}) => {
    mock.harness("SimulateDisplayPasskey", "suq", devicePath(HEADSET.address), "123456", "0");

    const prompt = dialog(page, "display-passkey");
    await expect(prompt.getByTestId("pairing-code")).toContainText("123 456");
    await expect(prompt.getByTestId("pairing-entered")).toHaveText("0 of 6 digits entered");
    const opened = await prompt.elementHandle();
    mock.harness("SimulateDisplayPasskey", "suq", devicePath(HEADSET.address), "123456", "3");
    await expect(prompt.getByTestId("pairing-entered")).toHaveText("3 of 6 digits entered");
    expect(await prompt.evaluate((node, first) => node === first, opened)).toBe(true);

    mock.harness("SimulateCancel", "s", devicePath(HEADSET.address));

    await expect(anyDialog(page)).toHaveCount(0);
    await expect(notice(page, "info", "Request ended")).toBeVisible();
});

test("turning the switch off unregisters the agent, which has nothing else to do", async ({ page, mock }) => {
    const registrations = calls(mock, MANAGER, "RegisterAgent");
    const removals = calls(mock, MANAGER, "UnregisterAgent");

    await toggleOf(answerHere(page)).click();

    await expect(answerHere(page)).not.toBeChecked();
    await expect(answerHere(page)).toBeEnabled();
    expect(calls(mock, MANAGER, "UnregisterAgent")).toBe(removals + 1);
    expect(calls(mock, MANAGER, "RegisterAgent")).toBe(registrations);
    expect(calls(mock, MANAGER, "RequestDefaultAgent")).toBe(1);
});

test("hiding the page gives the opt-in up; showing it again does not take it back", async ({ page, mock }) => {
    await toggleOf(answerHere(page)).click();
    await expect(answerHere(page)).toBeChecked();
    await expect(answerHere(page)).toBeEnabled();
    const removals = calls(mock, MANAGER, "UnregisterAgent");

    await setHidden(page, true);

    await expect(answerHere(page)).not.toBeChecked();
    await expect.poll(() => calls(mock, MANAGER, "UnregisterAgent")).toBe(removals + 1);

    await setHidden(page, false);
    await expect(answerHere(page)).toBeEnabled();
    await expect(answerHere(page)).not.toBeChecked();
    expect(calls(mock, MANAGER, "RequestDefaultAgent")).toBe(2);
});

test("a release from bluetoothd turns the switch off with a word, and it can be turned on again", async ({
    page,
    mock,
}) => {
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
    expect(calls(mock, MANAGER, "RequestDefaultAgent")).toBe(4);
});

test("a helper that dies leaves the page in the failed state; the retry starts fresh, opt-in off", async ({ page }) => {
    killHelper();

    await expect(pageFrame(page).getByTestId("pairing-failed")).toBeVisible();
    await expect(answerHere(page)).toBeDisabled();
    await pageFrame(page).getByTestId("pairing-retry").click();

    await expect(pageFrame(page).getByTestId("pairing-failed")).toHaveCount(0);
    await expect(answerHere(page)).toBeEnabled();
    await expect(answerHere(page)).not.toBeChecked();
});

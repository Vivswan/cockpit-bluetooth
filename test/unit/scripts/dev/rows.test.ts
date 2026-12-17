/// <reference types="bun" />
// The panel's rows bound to a document (bun's happy-dom, test/unit/dom.ts), which no pure decision shows: a slider
// sends its row on release and not on a drag; a redraw keeps every live control's identity, so a drag and a press
// (mousedown, blur, mouseup, click) survive a state refresh landing between their events; a row for each device
// repeats under every device with its own path; a row's picks go by name with the device picked in the header;
// a held row is disabled with its reason beside it, which leaves with the reason.
import { expect, test } from "bun:test";

import type { Control } from "../../../../scripts/dev/fake";
import type { PanelState } from "../../../../scripts/dev/panel";
import { type Panel, type Press, drawRows } from "../../../../scripts/dev/rows";
import { inputKey } from "../../../../scripts/dev/view";

const KEYBOARD = { path: "/org/bluez/hci0/dev_00_11_22_33_44_01", alias: "Example Keyboard" };
const HEADSET = { path: "/org/bluez/hci0/dev_00_11_22_33_44_02", alias: "Example Headset" };
const MOUSE = { path: "/org/bluez/hci0/dev_00_11_22_33_44_03", alias: "Example Mouse" };
const RUN = { bus: "org.bluez", path: "/org/bluez", iface: "org.bluez.Mock", method: "X", signature: "", args: [] } as const;
const BATTERY: Control = { id: "set-battery", group: "Devices", label: "Battery %", device: "each", inputs: { value: { kind: "range", min: 0, max: 100, start: 100 } }, run: RUN };
const REMOVE_BATTERY: Control = { id: "remove-battery", group: "Devices", label: "Remove the battery", device: "each", run: RUN };
const FAULT: Control = {
    id: "fail-device",
    group: "Faults",
    label: "Fail the device's next",
    device: "picked",
    inputs: { operation: { kind: "select", options: ["Connect", "Disconnect"] }, error: { kind: "select", options: ["org.bluez.Error.Failed", "org.bluez.Error.Busy"] } },
    run: RUN,
};
const INCOMING: Control = { id: "incoming-pin", group: "Incoming requests", label: "Enter a PIN", device: "picked", run: RUN };
const HELD = { ...INCOMING, disabled: "needs org.bluez.Mock.SimulateRequestPinCode on /org/bluez of org.bluez: not in this tree's fake" };

function stateWith(rows: Control[], devices = [KEYBOARD, HEADSET]): PanelState {
    return { cockpitPort: 9690, login: "demo / secret", phase: "running", user: "root", rows, devices, defaultAgent: { kind: "none" } };
}

/** A panel over the view's state, nothing set yet: every press and every value set land in the lists; `at` redraws the container for a state. */
function panelOver(picked = KEYBOARD.path): { panel: Panel; presses: Press[]; inputs: Map<string, string>; container: HTMLElement; at: (state: PanelState) => void } {
    const presses: Press[] = [];
    const inputs = new Map<string, string>();
    const view = { state: undefined as PanelState | undefined, pending: undefined, ending: false, inputs };
    const panel: Panel = {
        view,
        picked: () => picked,
        setInput: (key, value) => void inputs.set(key, value),
        press: (press) => void presses.push(press),
    };
    const container = document.createElement("div");
    document.body.append(container);
    const at = (state: PanelState): void => {
        view.state = state;
        drawRows(container, state, panel);
    };

    return { panel, presses, inputs, container, at };
}

/** The container's section of the group, by its heading. */
function section(container: HTMLElement, group: string): HTMLElement {
    const found = [...container.querySelectorAll("section")].find((element) => element.querySelector("h2")?.textContent === group);
    if (found === undefined) throw new Error(`no section ${group}`);

    return found;
}

/** Sets a control's value the way a user does: the value, then the input event the browser fires for it. */
function set(control: HTMLInputElement | HTMLSelectElement, value: string): void {
    control.value = value;
    control.dispatchEvent(new Event("input"));
}

test("a slider sends its row on release with the device under it; a drag only moves the value shown and kept; its label names the row and the device", () => {
    const { presses, inputs, container, at } = panelOver();
    at(stateWith([BATTERY]));
    const [keyboard, headset] = [...section(container, "Devices").querySelectorAll<HTMLInputElement>("input[type=range]")];
    if (keyboard === undefined || headset === undefined) throw new Error("one slider per device");

    set(keyboard, "42");
    expect([presses, inputs.get(inputKey(BATTERY, "value", KEYBOARD.path)), keyboard.closest("form")?.querySelector("output")?.textContent]).toEqual([[], "42", "42"]);

    keyboard.dispatchEvent(new Event("change"));
    set(headset, "7");
    headset.dispatchEvent(new Event("change"));
    expect(presses).toEqual([
        { row: BATTERY, fill: { device: KEYBOARD.path, values: { value: "42" } } },
        { row: BATTERY, fill: { device: HEADSET.path, values: { value: "7" } } },
    ]);
    expect(headset.closest("label")?.firstChild?.textContent).toBe("Battery %, Example Headset ");
    container.remove();
});

test("a refresh whose keys are unchanged keeps the whole subtree, element by element; a device that arrives adds its block and leaves the rest in place; nothing is sent", () => {
    const { presses, container, at } = panelOver();
    // a held row among them, so the note child is part of the subtree compared
    const rows = [BATTERY, REMOVE_BATTERY, FAULT, HELD];
    at(stateWith(rows));
    const before = [...container.querySelectorAll("*")];

    at(stateWith(rows));
    const same = [...container.querySelectorAll("*")];
    expect([same.length, same.every((element, index) => element === before[index])]).toEqual([before.length, true]);

    at(stateWith(rows, [KEYBOARD, HEADSET, MOUSE]));
    const grown = [...container.querySelectorAll("*")];
    const blocks = [...section(container, "Devices").querySelectorAll(".device")];
    const arrived = blocks[2];
    expect([before.every((element) => grown.includes(element)), blocks.length, presses]).toEqual([true, 3, []]);
    expect([arrived?.querySelectorAll("input[type=range]").length, [...(arrived?.querySelectorAll("button") ?? [])].map((button) => button.textContent)]).toEqual([1, ["Remove the battery"]]);
    container.remove();
});

// a focused control is the user's: a refresh with another stored value leaves it; an unfocused one takes the stored value
test.each<[string, "range" | "select", string, string]>([
    ["a slider", "range", "37", "81"],
    ["a pick", "select", "Disconnect", "Connect"],
])("%s keeps its own value across a refresh while focused, and takes the stored value when not", (_name, kind, own, stored) => {
    const { inputs, container, at } = panelOver();
    const state = stateWith([BATTERY, FAULT], [KEYBOARD, HEADSET]);
    at(state);
    const controls = [...container.querySelectorAll<HTMLInputElement | HTMLSelectElement>(kind === "range" ? "input[type=range]" : "select[name=operation]")];
    const focused = controls[0];
    const unfocused = kind === "range" ? controls[1] : [...container.querySelectorAll<HTMLSelectElement>("select[name=error]")][0];
    if (focused === undefined || unfocused === undefined) throw new Error("two controls");
    focused.focus();
    focused.value = own;
    // the view holds other values for both: a refresh is what brings them to an unfocused control
    const keyOf = (control: Element): string => (kind === "range" ? inputKey(BATTERY, "value", control === controls[0] ? KEYBOARD.path : HEADSET.path) : inputKey(FAULT, control === focused ? "operation" : "error"));
    inputs.set(keyOf(focused), stored);
    inputs.set(keyOf(unfocused), kind === "range" ? stored : "org.bluez.Error.Busy");

    at(state);

    expect([document.activeElement === focused, focused.value, unfocused.value]).toEqual([true, own, kind === "range" ? stored : "org.bluez.Error.Busy"]);
    focused.blur();
    container.remove();
});

// a mousedown on the button blurs the pick; a refresh in between must not replace the button, or the click never comes
test("a press survives a refresh between its mousedown and its click: the pick's value reaches the press through the same button", () => {
    const { presses, container, at } = panelOver(HEADSET.path);
    const state = stateWith([FAULT]);
    at(state);
    const faults = section(container, "Faults");
    const [operation] = [...faults.querySelectorAll("select")];
    const button = faults.querySelector("button");
    if (operation === undefined || button === null) throw new Error("a pick and a button");

    set(operation, "Disconnect");
    button.dispatchEvent(new Event("mousedown"));
    operation.dispatchEvent(new Event("blur"));
    at(stateWith([FAULT]));
    // the button the pointer went down on is still in the document, in the section as drawn now
    expect([button.isConnected, section(container, "Faults").querySelector("button") === button]).toEqual([true, true]);
    button.dispatchEvent(new Event("mouseup"));
    button.click();

    expect(presses).toEqual([{ row: FAULT, fill: { device: HEADSET.path, values: { operation: "Disconnect", error: "org.bluez.Error.Failed" } } }]);
    container.remove();
});

test("the rows for each device sit under every device by name, a button row pressing that device's path; with no device, one note and no block", () => {
    const { presses, container, at } = panelOver();
    at(stateWith([BATTERY, REMOVE_BATTERY]));
    const blocks = [...section(container, "Devices").querySelectorAll(".device")];
    expect(blocks.map((block) => block.querySelector("strong")?.textContent)).toEqual([
        "Example Keyboard (dev_00_11_22_33_44_01)",
        "Example Headset (dev_00_11_22_33_44_02)",
    ]);
    // the slider row has no button of its own: the one button is the removal's
    const buttons = blocks[1]?.querySelectorAll("button") ?? [];
    expect([...buttons].map((button) => button.textContent)).toEqual(["Remove the battery"]);
    buttons[0]?.click();
    expect(presses).toEqual([{ row: REMOVE_BATTERY, fill: { device: HEADSET.path } }]);

    at(stateWith([BATTERY], []));
    const devices = section(container, "Devices");
    expect([devices.querySelectorAll(".device").length, devices.querySelector("small")?.textContent?.startsWith("no device")]).toEqual([0, true]);
    container.remove();
});

test("a row's picks go by name with the device picked in the header, each pick labelled by its name; a held row is disabled with its reason, which leaves with it", () => {
    const { presses, container, at } = panelOver(HEADSET.path);
    at(stateWith([FAULT, HELD]));
    const faults = section(container, "Faults");
    const [operation, error] = [...faults.querySelectorAll("select")];
    if (operation === undefined || error === undefined) throw new Error("two picks");
    expect([operation.closest("label")?.firstChild?.textContent, error.closest("label")?.firstChild?.textContent]).toEqual(["operation ", "error "]);

    set(operation, "Disconnect");
    set(error, "org.bluez.Error.Busy");
    faults.querySelector("button")?.click();
    expect(presses).toEqual([{ row: FAULT, fill: { device: HEADSET.path, values: { operation: "Disconnect", error: "org.bluez.Error.Busy" } } }]);

    const incoming = section(container, "Incoming requests");
    const button = incoming.querySelector("button");
    expect([button?.disabled, incoming.querySelector(".row small")?.textContent]).toEqual([true, HELD.disabled]);

    at(stateWith([FAULT, INCOMING]));
    expect([incoming.querySelector("button") === button, button?.disabled, incoming.querySelector(".row small")]).toEqual([true, false, null]);
    container.remove();
});

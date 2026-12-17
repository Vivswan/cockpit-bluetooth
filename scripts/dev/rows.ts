// The control panel's rows as DOM, reconciled by key: a redraw brings the elements it has up to date (text, disabled,
// a value) and creates or removes one only when its key enters or leaves the state. A control under the pointer or
// the focus is never replaced mid-gesture: a press is a mousedown, a blur, a mouseup and a click, a drag is many input
// events, and a state refresh may land between any two. Each row is a form with named, labelled controls read through
// form.elements at press time; a slider sends its row when released (the change event), a button when clicked; a row
// for each device repeats under every device the fake has. rows.test.ts binds a document to it.
import { type Fill, GROUPS, type Input } from "./controls";
import type { Control, DefaultAgent, Device } from "./fake";
import type { PanelState } from "./panel";
import { type View, blockerOf, deviceName, inputKey, inputValueOf } from "./view";

const INCOMING_GROUP = "Incoming requests";
const NO_DEVICE = "no device: the sliders appear with the first";

/** One press as the rows hand it to the panel: the row and what fills its placeholders. */
export interface Press {
    readonly row: Control;
    readonly fill: Fill;
}

/** What the rows draw on: the view (blockers, the values set), the device picked in the header, and the panel's two reactions. */
export interface Panel {
    readonly view: View;
    readonly picked: () => string;
    readonly setInput: (key: string, value: string) => void;
    readonly press: (press: Press) => void;
}

/** What one child of an element is to be: its key among its siblings, how to make it once, and how to bring one that exists up to date. */
interface Child {
    readonly key: string;
    readonly create: () => HTMLElement;
    readonly update: (element: HTMLElement) => void;
}

/** The row, the device and the panel a form's listeners act for: the latest draw's, since the listeners are attached once. */
interface Live {
    readonly row: Control;
    readonly device: Device | undefined;
    readonly panel: Panel;
}

const live = new WeakMap<HTMLFormElement, Live>();

/**
 * Brings `parent`'s element children to `children`, by key: a child whose key is there is kept and updated, a new key
 * is created, a key that left is removed, and the order follows the list. An element moves only when its place
 * changed, so a redraw of the same rows leaves every element where it is.
 */
function reconcile(parent: Element, children: readonly Child[]): void {
    const present = new Map<string, HTMLElement>();
    for (const child of parent.children) {
        if (child instanceof HTMLElement && child.dataset.key !== undefined) {
            present.set(child.dataset.key, child);
        }
    }

    const next = children.map((child) => {
        const kept = present.get(child.key);
        present.delete(child.key);
        const element = kept ?? child.create();
        element.dataset.key = child.key;
        child.update(element);
        return element;
    });
    for (const gone of present.values()) {
        gone.remove();
    }

    next.forEach((element, at) => {
        if (parent.children[at] !== element) {
            parent.insertBefore(element, parent.children[at] ?? null);
        }
    });
}

/** A child that is one element of text, created once and kept current. */
function text(key: string, tag: string, content: string, className = ""): Child {
    return {
        key,
        create: () => {
            const element = document.createElement(tag);
            element.className = className;
            return element;
        },
        update: (element) => {
            element.textContent = content;
        },
    };
}

/** A row's inputs by name, as the table declares them. */
function inputsOf(row: Control): [string, Input][] {
    return Object.entries(row.inputs ?? {});
}

/** Whether the row is sent by its slider's release: every input a slider, and at least one; such a row has no button. */
function sendsOnRelease(row: Control): boolean {
    const inputs = inputsOf(row);

    return inputs.length > 0 && inputs.every(([, input]) => input.kind === "range");
}

/** What a press of `row` sends: the device it acts on, if any, and the values of its inputs by name. */
function fillOf(row: Control, device: string | undefined, values: Readonly<Record<string, string>>): Fill {
    const fill: { device?: string; values?: Record<string, string> } = {};
    if (row.device !== undefined && device !== undefined) {
        fill.device = device;
    }

    if (inputsOf(row).length > 0) {
        fill.values = { ...values };
    }

    return fill;
}

/** The incoming requests go to the fake's default agent: what the panel says about it beside those rows. */
function agentLine(agent: DefaultAgent): string {
    switch (agent.kind) {
        case "unavailable":
            return "the fake's default agent could not be read: no container runs, org.bluez is off the bus, or the fake lacks the property";
        case "none":
            return "no default agent: the page's Answer pairing requests here is off, so a request fails with AgentNotAvailable";
        case "agent":
            return `default agent ${agent.path}: the page's Answer pairing requests here is on, or a Pair of its own is in flight`;
    }
}

/** The values a row's form holds now, by input name. */
function valuesOf(form: HTMLFormElement, row: Control): Record<string, string> {
    const values: Record<string, string> = {};
    for (const [name] of inputsOf(row)) {
        const control = form.elements.namedItem(name);
        if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement) {
            values[name] = control.value;
        }
    }

    return values;
}

/**
 * The row, the device and the panel a form was last drawn for.
 *
 * @throws {Error} a form the renderer did not draw
 */
function liveOf(form: HTMLFormElement): Live {
    const found = live.get(form);
    if (found === undefined) {
        throw new Error("a row form the renderer did not draw");
    }

    return found;
}

/** The form's press: the device it acts on (its own, or the header's pick), and the values its controls hold now. */
function pressOf(form: HTMLFormElement): void {
    const { row, device, panel } = liveOf(form);
    const picked = device?.path ?? (row.device === "picked" ? panel.picked() : undefined);
    panel.press({ row, fill: fillOf(row, picked, valuesOf(form, row)) });
}

/** The key a form's input keeps its value under in the view, for the row and device the form is drawn for now. */
function keyOf(form: HTMLFormElement, name: string): string {
    const { row, device } = liveOf(form);

    return inputKey(row, name, device?.path);
}

/** One option of a pick, its text its value (document.createElement, since a test's document has no Option constructor). */
function optionElement(option: string): HTMLOptionElement {
    const element = document.createElement("option");
    element.textContent = option;
    element.value = option;

    return element;
}

/** A pick, made once: a change of its value is remembered in the view. */
function selectElement(form: HTMLFormElement, name: string, input: Input & { kind: "select" }): HTMLSelectElement {
    const select = document.createElement("select");
    select.name = name;
    select.replaceChildren(...input.options.map(optionElement));
    select.addEventListener("input", () => liveOf(form).panel.setInput(keyOf(form, name), select.value));

    return select;
}

/** A slider, made once: a drag moves the value shown beside it and remembers it in the view, a release presses the row. */
function rangeElement(form: HTMLFormElement, name: string, input: Input & { kind: "range" }): HTMLInputElement {
    const range = document.createElement("input");
    range.type = "range";
    range.name = name;
    range.min = String(input.min);
    range.max = String(input.max);
    range.addEventListener("input", () => {
        liveOf(form).panel.setInput(keyOf(form, name), range.value);
        const shown = form.querySelector(`output[data-key="output:${name}"]`);
        if (shown !== null) {
            shown.textContent = range.value;
        }
    });
    range.addEventListener("change", () => pressOf(form));

    return range;
}

/** A control's label, made once around it: its text names the control, the first child so an update can set it. */
function labelled(control: HTMLElement): HTMLLabelElement {
    const label = document.createElement("label");
    label.append(document.createTextNode(""), control);

    return label;
}

/** The children of a row's form: its button (unless its slider sends it), a labelled control and a slider's value per input, and the reason it is held. */
function formChildren(form: HTMLFormElement, row: Control, device: Device | undefined, panel: Panel): Child[] {
    const reason = blockerOf(panel.view, row);
    const held = reason !== undefined;
    const children: Child[] = [];
    if (!sendsOnRelease(row)) {
        children.push({
            key: "button",
            create: () => {
                const button = document.createElement("button");
                button.type = "button";
                button.addEventListener("click", () => pressOf(form));
                return button;
            },
            update: (button) => {
                button.textContent = row.label;
                (button as HTMLButtonElement).disabled = held;
            },
        });
    }

    for (const [name, input] of inputsOf(row)) {
        const value = inputValueOf(panel.view, row, name, device?.path) ?? "";
        const caption = input.kind === "select" ? name : `${row.label}${device === undefined ? "" : `, ${device.alias}`}`;
        children.push({
            key: `input:${name}`,
            create: () => labelled(input.kind === "select" ? selectElement(form, name, input) : rangeElement(form, name, input)),
            update: (label) => {
                if (label.firstChild !== null) {
                    label.firstChild.textContent = `${caption} `;
                }
                const control = label.querySelector("input, select") as HTMLInputElement | HTMLSelectElement;
                control.disabled = held;
                // the value under the pointer or the focus is the user's; any other control shows the view's
                if (document.activeElement !== control) {
                    control.value = value;
                }
            },
        });
        if (input.kind === "range") {
            children.push(text(`output:${name}`, "output", value));
        }
    }

    if (reason !== undefined) {
        children.push(text("note", "small", reason));
    }

    return children;
}

/** A row's form among its siblings, drawn for a device or standing alone; its listeners act for the latest draw. */
function formChild(row: Control, device: Device | undefined, panel: Panel): Child {
    return {
        key: `row:${row.id}`,
        create: () => {
            const form = document.createElement("form");
            form.className = "row";
            form.addEventListener("submit", (event) => event.preventDefault());
            return form;
        },
        update: (element) => {
            const form = element as HTMLFormElement;
            live.set(form, { row, device, panel });
            reconcile(form, formChildren(form, row, device, panel));
        },
    };
}

/** A device's block: its name, then the rows that repeat under every device. */
function deviceChild(device: Device, each: readonly Control[], panel: Panel): Child {
    return {
        key: `device:${device.path}`,
        create: () => {
            const block = document.createElement("div");
            block.className = "device";
            return block;
        },
        update: (block) => reconcile(block, [text("name", "strong", deviceName(device)), ...each.map((row) => formChild(row, device, panel))]),
    };
}

/** A group's section: its heading, the agent line for the incoming requests, its standing rows, then a block per device (or the note while there is none). */
function sectionChildren(group: string, state: PanelState, panel: Panel): Child[] {
    const rows = state.rows.filter((row) => row.group === group);
    const each = rows.filter((row) => row.device === "each");
    const children: Child[] = [text("heading", "h2", group)];
    if (group === INCOMING_GROUP) {
        children.push(text("agent", "small", agentLine(state.defaultAgent), "agent"));
    }

    children.push(...rows.filter((row) => row.device !== "each").map((row) => formChild(row, undefined, panel)));
    if (each.length > 0 && state.devices.length === 0) {
        children.push(text("no-device", "small", NO_DEVICE));
    }

    if (each.length > 0) {
        children.push(...state.devices.map((device) => deviceChild(device, each, panel)));
    }

    return children;
}

/** Draws the state into `container`: every group a section, reconciled by key down to each control. */
export function drawRows(container: HTMLElement, state: PanelState, panel: Panel): void {
    reconcile(
        container,
        GROUPS.map((group) => ({
            key: `section:${group}`,
            create: () => document.createElement("section"),
            update: (section) => reconcile(section, sectionChildren(group, state, panel)),
        })),
    );
}

// The control panel's one table: every control `bun run dev` shows is a row here, and a new control is one row.
// A row runs one busctl call against the fake's control interface inside the container, or one host action
// actions.ts implements. A row whose fake method the running tree lacks renders disabled, with the method named.
//
// Placeholders in a call's arguments, filled when the row is pressed:
//   $device $adapter $hci $address   the device the row acts on: its path, its adapter's path and name, its address
//   $<name>                          the row's own input of that name: a slider or a pick list, never typed text;
//                                    a device-derived name is never an input (the route refuses a value so named)

import { basename, dirname } from "cockpit-path";

import { UUID_AUDIO_SOURCE } from "../../src/bluez/decode/uuids";
import { BLUEZ_ERROR_SUFFIXES } from "../../src/bluez/types";
import type { Phase } from "./container";
import type { SessionUser } from "../../test/harness/container/session-user";

/** The panel's groups, in the order it shows them. */
export const GROUPS = ["Page states", "Devices", "Scan", "Pairing", "Incoming requests", "Adapter", "Host", "Faults", "Session"] as const;

// owned by the fake BlueZ until a row releases it
const BLUEZ = "org.bluez";

// the name dbusmock's stock systemd template owns, with test/fake-systemd loaded into it
const SYSTEMD = "org.freedesktop.systemd1";

// dbusmock's control interface on every mocked object
const MOCK = "org.freedesktop.DBus.Mock";

// the bluez5 template's helper interface, which test/fake-bluez extends
const BLUEZ_MOCK = "org.bluez.Mock";

// hci0's path, where a placeholder path's fake methods are probed
const ADAPTER = "/org/bluez/hci0";

/** The start-up adapter's name, the one adapter with a switch in the harness sysfs tree (test/harness/container/sysfs.ts). */
export const HCI0 = "hci0";

/** The second adapter the Adapter group adds, with no switch; with hci0 re-added, the world the advertised calls are written for. */
const HCI1 = "hci1";

// the fake bluetooth.service's object (test/fake-systemd/00_bluetooth_unit.py)
const UNIT = "/org/freedesktop/systemd1/unit/bluetooth_service";

// a fault row's error message: shown behind "Show details", and mapped for Failed to its unknown-reason sentence
const FAULT_MESSAGE = "Simulated by the dev panel";

// what a fault row makes the fake raise: the names errors.ts maps, not what bluetoothd would pick for the call
const BLUEZ_ERRORS: readonly string[] = BLUEZ_ERROR_SUFFIXES.map((suffix) => `org.bluez.Error.${suffix}`);

// the page's device operations as FailNext names them; "Set <property>" is a Properties.Set (10_devices.py's writable set)
const DEVICE_OPERATIONS = ["Connect", "Disconnect", "ConnectProfile", "DisconnectProfile", "Set Alias", "Set Trusted", "Set Blocked", "Set WakeAllowed"] as const;

// the page's adapter operations, named the same way
const ADAPTER_OPERATIONS = ["StartDiscovery", "StopDiscovery", "RemoveDevice", "Set Alias", "Set Powered", "Set Discoverable", "Set DiscoverableTimeout", "Set Pairable", "Set PairableTimeout"] as const;

type Group = (typeof GROUPS)[number];

/** One busctl call: `busctl --system call <bus> <path> <iface> <method> <signature> <args...>` inside the container. */
export interface BusctlCall {
    readonly bus: string;
    readonly path: string;
    readonly iface: string;
    readonly method: string;
    readonly signature: string;
    readonly args: readonly string[];
}

/** A host action actions.ts implements; each names the busctl calls it makes (`callsOf`), so it is gated like a call row; the ones that move the world are steps (`stepsOf`). */
type Action =
    | { readonly action: "remove-devices" }
    | { readonly action: "reset-world" }
    | { readonly action: "rfkill"; readonly soft: boolean; readonly hard: boolean }
    | { readonly action: "power-on" }
    | { readonly action: "remove-adapters" }
    | { readonly action: "stop-container" }
    | { readonly action: "restart-session"; readonly user: SessionUser }
    | { readonly action: "page-state"; readonly state: PageState };

/** The page states a row puts the world into, each named by the title the page then shows; ready is the baseline alone. */
type PageState = "service-stopped" | "not-installed" | "radio-off" | "ready";

/** The actions that move the world through steps (`stepsOf`); the removals and the session's have code of their own in actions.ts. */
type StepAction = Extract<Action, { readonly action: "reset-world" | "page-state" | "rfkill" | "power-on" }>;

/** Two of BlueZ's PowerState values (src/bluez/types.ts): the ones a switch leaves an adapter in. */
export type Power = "on" | "off-blocked";

/** One step of a world-moving action, as `stepsOf` composes it and actions.ts runs it: a busctl call, or a move of the host's own that no single call makes. */
export type Step =
    | { readonly step: "call"; readonly call: BusctlCall }
    // org.bluez's activation file in place and the bus reloaded, or the file aside: the name activatable or not, read back from the bus
    | { readonly step: "activation"; readonly installed: boolean }
    // org.bluez back on the bus when a row released it
    | { readonly step: "claim-name" }
    // the switch's two bits, written before the power change that follows, as rfkill precedes bluetoothd's
    | { readonly step: "switch"; readonly soft: boolean; readonly hard: boolean }
    // the start-up adapter added back when the world lost it
    | { readonly step: "adapter-present" }
    // every adapter's power, hci0's and any added since
    | { readonly step: "power-all"; readonly power: Power }
    // the world's scripts again, after a Reset
    | { readonly step: "rebuild-world" };

/** A row's own input: a slider, which sends the row when released (such a row has no button), or a pick the row's button sends. */
export type Input =
    | { readonly kind: "range"; readonly min: number; readonly max: number; readonly start: number }
    | { readonly kind: "select"; readonly options: readonly string[] };

/** One row. `device`: `picked` acts on the device picked in the header, `each` repeats under every device the fake has. `inputs`: by placeholder name; an input's kind, options and bounds are fixed for the session (the panel reuses its element by key). */
export interface Row {
    readonly id: string;
    readonly group: Group;
    readonly label: string;
    readonly run: BusctlCall | Action;
    readonly device?: "picked" | "each";
    readonly inputs?: Readonly<Record<string, Input>>;
}

/** What fills a row's placeholders when it is pressed: the device it acts on, and its inputs' values by name. */
export interface Fill {
    readonly device?: string;
    readonly values?: Readonly<Record<string, string>>;
}

/** The fake's method a row needs, as introspection shows it: a bus, an object path, and `iface.method`. */
export interface Need {
    readonly bus: string;
    readonly path: string;
    readonly member: string;
}

function mock(path: string, method: string, signature: string, ...args: string[]): BusctlCall {
    return { bus: BLUEZ, path, iface: MOCK, method, signature, args };
}

function bluezMock(path: string, method: string, signature: string, ...args: string[]): BusctlCall {
    return { bus: BLUEZ, path, iface: BLUEZ_MOCK, method, signature, args };
}

/** The fake's SetAdapterProperty: an Adapter1 property changes from outside the page, with what bluetoothd changes alongside it (10_devices.py's follow). */
function adapterProperty(name: string, type: string, value: string): BusctlCall {
    return bluezMock("/org/bluez", "SetAdapterProperty", "ssv", "hci0", name, type, value);
}

/** The fake unit's properties, through dbusmock's UpdateProperties on the unit object, as its script documents. */
function unitProperties(properties: Readonly<Record<string, string>>): BusctlCall {
    const entries = Object.entries(properties);
    const args = ["org.freedesktop.systemd1.Unit", String(entries.length), ...entries.flatMap(([name, value]) => [name, "s", value])];

    return { bus: SYSTEMD, path: UNIT, iface: MOCK, method: "UpdateProperties", signature: "sa{sv}", args };
}

/** The operations the page states, the switch rows and the reset compose (`stepsOf`) and actions.ts runs, each defined once. */
export const WORLD = {
    /** the start-up adapter, as test/fake-bluez/00_adapter.py adds it, for a world that lost every adapter */
    addHci0: bluezMock("/", "AddAdapter", "ss", HCI0, "Test box"),
    /** a unit with a file, running */
    unitRunning: unitProperties({ LoadState: "loaded", ActiveState: "active" }),
    /** a unit with a file, stopped: how 00_bluetooth_unit.py loads it */
    unitStopped: unitProperties({ LoadState: "loaded", ActiveState: "inactive" }),
    /** a unit with no file, as LoadUnit answers for it */
    unitMissing: unitProperties({ LoadState: "not-found", ActiveState: "inactive" }),
    /** the fake's ReleaseName: org.bluez leaves the bus, as a stopped bluetoothd's does */
    releaseName: { bus: BLUEZ, path: "/", iface: BLUEZ_MOCK, method: "ReleaseName", signature: "", args: [] } as BusctlCall,
    resetMock: mock("/", "Reset", ""),
    /** An adapter's power as bluetoothd reports it. The page's Unblock clears hci0's soft bit alone, so hci0's block is its switch's to tell, and the other adapters carry PowerState beside Powered. */
    power: (adapter: string, power: Power): readonly BusctlCall[] => {
        const powered = bluezMock("/org/bluez", "SetAdapterProperty", "ssv", adapter, "Powered", "b", String(power === "on"));
        if (adapter === HCI0) {
            return [powered];
        }

        return [powered, bluezMock("/org/bluez", "SetAdapterProperty", "ssv", adapter, "PowerState", "s", power)];
    },
} as const;

const callStep = (call: BusctlCall): Step => ({ step: "call", call });

/** The world every page state and the reset start from, whatever row came before; devices and discovery are outside it. */
const BASELINE: readonly Step[] = [
    { step: "activation", installed: true },
    { step: "claim-name" },
    // unblocked before any adapter is powered, so none is announced powered behind a blocked switch
    { step: "switch", soft: false, hard: false },
    { step: "adapter-present" },
    callStep(WORLD.unitRunning),
    { step: "power-all", power: "on" },
];

/** A page state's own steps after the baseline; ready adds none. Radio switched off is type-wide, as `rfkill block bluetooth` is: the switch soft-blocked, every adapter off-blocked. */
function stepsOfState(state: PageState): readonly Step[] {
    switch (state) {
        case "service-stopped":
            return [callStep(WORLD.unitStopped), callStep(WORLD.releaseName)];
        case "not-installed":
            return [callStep(WORLD.unitMissing), callStep(WORLD.releaseName), { step: "activation", installed: false }];
        case "radio-off":
            return [{ step: "switch", soft: true, hard: false }, { step: "power-all", power: "off-blocked" }];
        case "ready":
            return [];
    }
}

/** The steps of a world-moving action, in the order actions.ts runs them. */
export function stepsOf(action: StepAction): readonly Step[] {
    switch (action.action) {
        case "reset-world":
            // the start-up world again: the BlueZ mock reset, the unit as its script loads it, the scripts re-run. Not a
            // dbusmock Reset of the systemd mock: it drops the stock template's GetUnit while the unit object comes back,
            // so world.sh's unit script (which adds LoadUnit, Subscribe and Unsubscribe) cannot load again
            return [...BASELINE, callStep(WORLD.resetMock), callStep(WORLD.unitStopped), { step: "rebuild-world" }];
        case "page-state":
            return [...BASELINE, ...stepsOfState(action.state)];
        case "rfkill":
            // the real order: rfkill writes the switch, the kernel takes the adapter down, then bluetoothd flips Powered
            return [{ step: "switch", soft: action.soft, hard: action.hard }, ...WORLD.power(HCI0, action.soft || action.hard ? "off-blocked" : "on").map(callStep)];
        case "power-on":
            return WORLD.power(HCI0, "on").map(callStep);
    }
}

/**
 * The calls a step makes in the world with hci1 present and hci0 to be re-added, for the gate and the signature check
 * (both power encodings reach it); a run on that world makes exactly these, in this order, the adapters as the
 * inventory lists them (actions.test.ts).
 */
function callsOfStep(step: Step): readonly BusctlCall[] {
    switch (step.step) {
        case "call":
            return [step.call];
        case "adapter-present":
            return [WORLD.addHci0];
        case "power-all":
            return [...WORLD.power(HCI0, step.power), ...WORLD.power(HCI1, step.power)];
        default:
            return [];
    }
}

/** dbusmock's UpdateProperties: the property changes and PropertiesChanged goes out, as bluetoothd would send it. */
function setProperty(path: string, iface: string, name: string, type: string, value: string): BusctlCall {
    return mock(path, "UpdateProperties", "sa{sv}", iface, "1", name, type, value);
}

/** The fake's FailNext on the device or its adapter: the next `$operation` fails once with `$error`. */
function failNext(path: "$device" | "$adapter"): BusctlCall {
    return bluezMock("/org/bluez", "FailNext", "ssss", path, "$operation", "$error", FAULT_MESSAGE);
}

/** An incoming Agent1 request kind, as the fake simulates it against the default agent, on the device picked. */
function incoming(method: string, signature: string, ...args: string[]): BusctlCall {
    return bluezMock("/org/bluez", `Simulate${method}`, `s${signature}`, "$device", ...args);
}

/** The pick over the names the page maps. */
const ERROR_PICK: Input = { kind: "select", options: BLUEZ_ERRORS };

/** RemoveDevice on the device's own adapter (a device of hci1 is hci1's to remove), for the Remove row and the Empty list action alike. */
const REMOVE_DEVICE: BusctlCall = { bus: BLUEZ, path: "$adapter", iface: "org.bluez.Adapter1", method: "RemoveDevice", signature: "o", args: ["$device"] };

/** The busctl calls an action makes: its steps' (`stepsOf`), or the removal it repeats over the inventory; the session's make none. */
function callsOfAction(action: Action): readonly BusctlCall[] {
    switch (action.action) {
        case "remove-devices":
            return [REMOVE_DEVICE];
        case "remove-adapters":
            return [bluezMock("/", "RemoveAdapterWithDevices", "s", "$value")];
        case "stop-container":
        case "restart-session":
            return [];
        default:
            return stepsOf(action).flatMap(callsOfStep);
    }
}

export const CONTROLS: readonly Row[] = [
    {
        id: "no-adapter",
        group: "Page states",
        label: "No adapter: every adapter and its devices go",
        run: { action: "remove-adapters" },
    },
    { id: "empty-list", group: "Page states", label: "Empty list: every device goes", run: { action: "remove-devices" } },
    {
        id: "devices-present",
        group: "Page states",
        label: "Devices present: reset the world to the start-up set",
        run: { action: "reset-world" },
    },
    { id: "service-stopped", group: "Page states", label: "Service stopped: org.bluez leaves the bus, the unit stays installed", run: { action: "page-state", state: "service-stopped" } },
    { id: "not-installed", group: "Page states", label: "Not installed: no unit, org.bluez neither owned nor activatable", run: { action: "page-state", state: "not-installed" } },
    { id: "radio-off", group: "Page states", label: "Radio switched off: rfkill soft block, every adapter powered off", run: { action: "page-state", state: "radio-off" } },
    { id: "ready-again", group: "Page states", label: "Ready again: installed, org.bluez back, the unit running, radio on", run: { action: "page-state", state: "ready" } },
    {
        id: "add-mouse",
        group: "Devices",
        label: "Add Example Mouse (00:11:22:33:44:03)",
        run: bluezMock("/", "AddDevice", "sss", "hci0", "00:11:22:33:44:03", "Example Mouse"),
    },
    {
        id: "add-speaker",
        group: "Devices",
        label: "Add Example Speaker (00:11:22:33:44:04)",
        run: bluezMock("/", "AddDevice", "sss", "hci0", "00:11:22:33:44:04", "Example Speaker"),
    },
    {
        id: "add-fixture-set",
        group: "Devices",
        label: "Add the fixture set: speaker, LE keyboard, phone, watch, unknown",
        run: bluezMock("/org/bluez", "AddFixtureSet", "s", "hci0"),
    },
    {
        id: "remove-device",
        group: "Devices",
        label: "Remove",
        device: "picked",
        run: REMOVE_DEVICE,
    },
    {
        id: "expire-device",
        group: "Devices",
        label: "Expire, as bluetoothd forgets a temporary device",
        device: "picked",
        run: bluezMock("/org/bluez", "ExpireDevice", "s", "$device"),
    },
    { id: "pair-device", group: "Devices", label: "Mark paired", device: "picked", run: bluezMock("/", "PairDevice", "ss", "$hci", "$address") },
    {
        id: "connect-device",
        group: "Devices",
        label: "Mark connected",
        device: "picked",
        run: bluezMock("/", "ConnectDevice", "ss", "$hci", "$address"),
    },
    {
        id: "disconnect-device",
        group: "Devices",
        label: "Mark disconnected",
        device: "picked",
        run: bluezMock("/", "DisconnectDevice", "ss", "$hci", "$address"),
    },
    { id: "block-device", group: "Devices", label: "Mark blocked", device: "picked", run: bluezMock("/", "BlockDevice", "ss", "$hci", "$address") },
    {
        id: "unblock-device",
        group: "Devices",
        label: "Mark unblocked",
        device: "picked",
        run: setProperty("$device", "org.bluez.Device1", "Blocked", "b", "false"),
    },
    {
        id: "set-battery",
        group: "Devices",
        label: "Battery %",
        device: "each",
        inputs: { value: { kind: "range", min: 0, max: 100, start: 100 } },
        run: bluezMock("/org/bluez", "AddBattery", "sys", "$device", "$value", ""),
    },
    { id: "remove-battery", group: "Devices", label: "Remove the battery", device: "each", run: bluezMock("/org/bluez", "RemoveBattery", "s", "$device") },
    {
        id: "set-rssi",
        group: "Devices",
        label: "Signal dBm; the Signal column shows during the page's own scan only",
        device: "each",
        inputs: { value: { kind: "range", min: -100, max: 0, start: -60 } },
        run: bluezMock("/org/bluez", "SetRSSI", "sn", "$device", "$value"),
    },
    { id: "clear-rssi", group: "Devices", label: "Clear the signal", device: "each", run: bluezMock("/org/bluez", "ClearRSSI", "s", "$device") },
    { id: "discovering-on", group: "Scan", label: "Discovering: on", run: adapterProperty("Discovering", "b", "true") },
    { id: "discovering-off", group: "Scan", label: "Discovering: off", run: adapterProperty("Discovering", "b", "false") },
    {
        id: "nearby-appears",
        group: "Scan",
        label: "A nearby speaker appears with an RSSI",
        run: bluezMock("/org/bluez", "AddDeviceFull", "sssa{sv}", "hci0", "00:11:22:33:44:06", "Nearby speaker", "1", "RSSI", "n", "-60"),
    },
    {
        id: "arm-pin",
        group: "Pairing",
        label: "Next pair asks for a PIN; 0000 pairs",
        device: "picked",
        run: bluezMock("/org/bluez", "ArmNextPair", "sss", "$device", "RequestPinCode", "0000"),
    },
    {
        id: "arm-confirm",
        group: "Pairing",
        label: "Next pair asks to confirm 000000",
        device: "picked",
        run: bluezMock("/org/bluez", "ArmNextPair", "sss", "$device", "RequestConfirmation", "000000"),
    },
    { id: "incoming-pin", group: "Incoming requests", label: "Enter a PIN", device: "picked", run: incoming("RequestPinCode", "") },
    { id: "incoming-display-pin", group: "Incoming requests", label: "Display the PIN 001234", device: "picked", run: incoming("DisplayPinCode", "s", "001234") },
    { id: "incoming-passkey", group: "Incoming requests", label: "Enter a passkey", device: "picked", run: incoming("RequestPasskey", "") },
    { id: "incoming-display-passkey", group: "Incoming requests", label: "Display the passkey 123456", device: "picked", run: incoming("DisplayPasskey", "uq", "123456", "0") },
    { id: "incoming-confirm", group: "Incoming requests", label: "Confirm 000000", device: "picked", run: incoming("RequestConfirmation", "u", "0") },
    { id: "incoming-authorize", group: "Incoming requests", label: "Allow pairing", device: "picked", run: incoming("RequestAuthorization", "") },
    { id: "incoming-authorize-service", group: "Incoming requests", label: "Allow the audio source service", device: "picked", run: incoming("AuthorizeService", "s", UUID_AUDIO_SOURCE) },
    { id: "cancel-prompt", group: "Incoming requests", label: "Cancel the open prompt", device: "picked", run: bluezMock("/org/bluez", "SimulateCancel", "s", "$device") },
    { id: "release-agent", group: "Incoming requests", label: "bluetoothd releases the agent", run: bluezMock("/org/bluez", "SimulateRelease", "") },
    { id: "power-off", group: "Adapter", label: "hci0: power off", run: adapterProperty("Powered", "b", "false") },
    { id: "power-on", group: "Adapter", label: "hci0: power on", run: { action: "power-on" } },
    { id: "discoverable-on", group: "Adapter", label: "hci0: discoverable", run: adapterProperty("Discoverable", "b", "true") },
    { id: "discoverable-off", group: "Adapter", label: "hci0: not discoverable", run: adapterProperty("Discoverable", "b", "false") },
    { id: "add-hci1", group: "Adapter", label: "Add a second adapter, hci1", run: bluezMock("/", "AddAdapter", "ss", HCI1, "Second box") },
    { id: "remove-hci1", group: "Adapter", label: "Remove hci1 and its devices", run: bluezMock("/", "RemoveAdapterWithDevices", "s", "hci1") },
    { id: "unit-stop", group: "Host", label: "bluetooth.service stopped", run: unitProperties({ ActiveState: "inactive" }) },
    { id: "unit-start", group: "Host", label: "bluetooth.service running", run: unitProperties({ ActiveState: "active" }) },
    { id: "release-name", group: "Host", label: "bluetoothd gone: org.bluez leaves the bus", run: WORLD.releaseName },
    { id: "rfkill-soft-block", group: "Host", label: "rfkill: soft block hci0 (powered off)", run: { action: "rfkill", soft: true, hard: false } },
    { id: "rfkill-hard-block", group: "Host", label: "rfkill: hard block hci0 (powered off)", run: { action: "rfkill", soft: false, hard: true } },
    { id: "rfkill-unblock", group: "Host", label: "rfkill: unblock hci0 (powered on)", run: { action: "rfkill", soft: false, hard: false } },
    {
        id: "fail-device",
        group: "Faults",
        label: "Fail the device's next",
        device: "picked",
        inputs: { operation: { kind: "select", options: DEVICE_OPERATIONS }, error: ERROR_PICK },
        run: failNext("$device"),
    },
    {
        id: "fail-adapter",
        group: "Faults",
        label: "Fail its adapter's next",
        device: "picked",
        inputs: { operation: { kind: "select", options: ADAPTER_OPERATIONS }, error: ERROR_PICK },
        run: failNext("$adapter"),
    },
    {
        id: "fail-pair",
        group: "Faults",
        label: "Fail the next Pair with",
        device: "picked",
        inputs: { error: ERROR_PICK },
        run: bluezMock("/org/bluez", "FailNextPair", "ss", "$device", "$error"),
    },
    { id: "stop-container", group: "Session", label: "Stop the container", run: { action: "stop-container" } },
    { id: "restart-as-limited", group: "Session", label: "Restart as limited: no administrative access", run: { action: "restart-session", user: "limited" } },
    { id: "restart-as-root", group: "Session", label: "Restart as administrator", run: { action: "restart-session", user: "root" } },
];

/** A row whose button runs a host action (actions.ts) rather than one busctl call; its calls derive from the action. */
export type ActionRow = Row & { readonly run: Action };

/** The one reading of a row's `run`: a host action, else the busctl call itself. */
export function isAction(run: Row["run"]): run is Action {
    return "action" in run;
}

/**
 * Why a session row (the stop, a restart) cannot be pressed while the container is not running: the one table the
 * route answers 409 from and the panel disables from. A restart once the container is absent; a stop or restart to
 * try the engine again once it is retryable; nothing else until the container runs.
 */
export function sessionBlocker(phase: Phase, retryable: boolean, action: "stop-container" | "restart-session"): string | undefined {
    if (retryable) {
        return undefined;
    }

    if (phase === "absent" && action === "restart-session") {
        return undefined;
    }

    return `the container is ${phase}`;
}

/** The busctl calls behind a row: the call itself, or the ones its action makes. */
export function callsOf(row: Row): readonly BusctlCall[] {
    if (isAction(row.run)) {
        return callsOfAction(row.run);
    }

    return [row.run];
}

/** The fake methods a row needs on the bus; a placeholder path is probed on hci0, where the method is declared. */
export function needsOf(row: Row): Need[] {
    return callsOf(row).map((call) => ({
        bus: call.bus,
        path: call.path.replace("$adapter", ADAPTER).replace("$device", ADAPTER),
        member: `${call.iface}.${call.method}`,
    }));
}

/**
 * A busctl call with its placeholders filled from the device the row acts on and its inputs' values.
 *
 * @throws {Error} a placeholder the fill does not cover
 */
export function fillCall(call: BusctlCall, fill: Fill): BusctlCall {
    const values = new Map<string, string>();
    if (fill.device !== undefined) {
        const [adapter, device] = splitDevicePath(fill.device);
        values.set("$device", fill.device);
        values.set("$adapter", adapter);
        values.set("$hci", basename(adapter));
        values.set("$address", device.slice("dev_".length).replaceAll("_", ":"));
    }
    for (const [name, value] of Object.entries(fill.values ?? {})) {
        values.set(`$${name}`, value);
    }

    const substitute = (text: string): string => {
        if (!text.startsWith("$")) {
            return text;
        }

        const value = values.get(text);
        if (value === undefined) {
            throw new Error(`${text} has no value: pick a device first`);
        }

        return value;
    };

    return { ...call, path: substitute(call.path), args: call.args.map(substitute) };
}

/** A device path is `<adapter path>/dev_<address with underscores>`, BlueZ's scheme that the bluez5 template follows. */
function splitDevicePath(path: string): [adapter: string, device: string] {
    const device = basename(path);
    if (!device.startsWith("dev_")) {
        throw new Error(`${path} is not a device path`);
    }

    return [dirname(path), device];
}

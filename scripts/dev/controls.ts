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

const BLUEZ = "org.bluez";
const SYSTEMD = "org.freedesktop.systemd1";
const MOCK = "org.freedesktop.DBus.Mock";
const BLUEZ_MOCK = "org.bluez.Mock";
const ADAPTER = "/org/bluez/hci0";
const UNIT = "/org/freedesktop/systemd1/unit/bluetooth_service";
// the unit's state at start-up, as test/fake-systemd/00_bluetooth_unit.py loads it; a reset puts it back
const UNIT_AT_START = "inactive";
// the message a fault row's error carries; the page shows it behind "Show details", and for Failed maps it (to its unknown-reason sentence)
const FAULT_MESSAGE = "Simulated by the dev panel";
// The names the page maps (src/bluez/types.ts is the one list, errors.ts the mapping): what a fault row makes the
// fake raise, simulated, not what bluetoothd would pick for the call.
const BLUEZ_ERRORS: readonly string[] = BLUEZ_ERROR_SUFFIXES.map((suffix) => `org.bluez.Error.${suffix}`);
// The operations the page runs on a device and on an adapter, as the fake's FailNext names them: a Device1 or
// Adapter1 method, or "Set <property>" for a Properties.Set (10_devices.py's writable set).
const DEVICE_OPERATIONS = ["Connect", "Disconnect", "ConnectProfile", "DisconnectProfile", "Set Alias", "Set Trusted", "Set Blocked", "Set WakeAllowed"] as const;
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

/** A host action actions.ts implements; each names the busctl calls it makes (`callsOf`), so it is gated like a call row. */
type Action =
    | { readonly action: "remove-devices" }
    | { readonly action: "reset-world" }
    | { readonly action: "rfkill"; readonly soft: boolean; readonly hard: boolean }
    | { readonly action: "power-on" }
    | { readonly action: "remove-adapters" }
    | { readonly action: "stop-container" }
    | { readonly action: "restart-session"; readonly user: SessionUser };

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

/** The fake unit's ActiveState, through dbusmock's UpdateProperties on the unit object, as its script documents. */
function unitState(state: string): BusctlCall {
    return { bus: SYSTEMD, path: UNIT, iface: MOCK, method: "UpdateProperties", signature: "sa{sv}", args: ["org.freedesktop.systemd1.Unit", "1", "ActiveState", "s", state] };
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

/** The busctl calls an action makes: a reset resets the BlueZ mock and puts the unit back to its start-up state (actions.ts says why not a Reset); a switch flip powers the adapter as bluetoothd would report it. */
function callsOfAction(action: Action): readonly BusctlCall[] {
    switch (action.action) {
        case "remove-devices":
            return [REMOVE_DEVICE];
        case "reset-world":
            return [mock("/", "Reset", ""), unitState(UNIT_AT_START)];
        case "rfkill":
            return [adapterProperty("Powered", "b", action.soft || action.hard ? "false" : "true")];
        case "power-on":
            return [adapterProperty("Powered", "b", "true")];
        case "remove-adapters":
            return [bluezMock("/", "RemoveAdapterWithDevices", "s", "$value")];
        case "stop-container":
        case "restart-session":
            return [];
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
    { id: "add-hci1", group: "Adapter", label: "Add a second adapter, hci1", run: bluezMock("/", "AddAdapter", "ss", "hci1", "Second box") },
    { id: "remove-hci1", group: "Adapter", label: "Remove hci1 and its devices", run: bluezMock("/", "RemoveAdapterWithDevices", "s", "hci1") },
    { id: "unit-stop", group: "Host", label: "bluetooth.service stopped", run: unitState("inactive") },
    { id: "unit-start", group: "Host", label: "bluetooth.service running", run: unitState("active") },
    { id: "release-name", group: "Host", label: "bluetoothd gone: org.bluez leaves the bus", run: bluezMock("/", "ReleaseName", "") },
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

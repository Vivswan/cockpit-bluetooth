// The control panel's one table: every button `bun run dev` shows is a row here, and a new control is one row.
// A row runs one busctl call against the fake's control interface inside the container, or one host action
// actions.ts implements. A row whose fake method the running tree lacks renders disabled, with the method named.
//
// Placeholders in a call's arguments, filled when the button is pressed:
//   $device $adapter $hci $address   the device picked in the panel: its path, its adapter's path and name, its address
//   $value                           the row's own input: a slider or a pick list, never typed text

import { basename, dirname } from "cockpit-path";

import type { Phase } from "./container";
import type { SessionUser } from "../../test/harness/container/session-user";

/** The panel's groups, in the order it shows them. */
export const GROUPS = ["Page states", "Devices", "Scan", "Pairing", "Adapter", "Host", "Faults", "Session"] as const;

const BLUEZ = "org.bluez";
const SYSTEMD = "org.freedesktop.systemd1";
const MOCK = "org.freedesktop.DBus.Mock";
const BLUEZ_MOCK = "org.bluez.Mock";
const ADAPTER = "/org/bluez/hci0";
const UNIT = "/org/freedesktop/systemd1/unit/bluetooth_service";
// the unit's state at start-up, as test/fake-systemd/00_bluetooth_unit.py loads it; a reset puts it back
const UNIT_AT_START = "inactive";
// What a fault row makes the fake raise: error names from BlueZ's doc/org.bluez.Device.rst and doc/org.bluez.Adapter.rst
// (NotPermitted from doc/org.bluez.GattCharacteristic.rst), simulated, not what a real bluetoothd would pick for the call.
const BLUEZ_ERRORS = [
    "org.bluez.Error.Failed",
    "org.bluez.Error.NotReady",
    "org.bluez.Error.InProgress",
    "org.bluez.Error.AlreadyConnected",
    "org.bluez.Error.NotAvailable",
    "org.bluez.Error.NotPermitted",
    "org.bluez.Error.NotSupported",
    "org.bluez.Error.AuthenticationFailed",
    "org.bluez.Error.AuthenticationCanceled",
    "org.bluez.Error.AuthenticationRejected",
    "org.bluez.Error.AuthenticationTimeout",
    "org.bluez.Error.ConnectionAttemptFailed",
    "org.bluez.Error.InvalidArguments",
] as const;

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

/** The value a row sends beside the device: a slider over a range, or one of a list; `$value` stands for it. */
type Input =
    | { readonly kind: "range"; readonly min: number; readonly max: number }
    | { readonly kind: "select"; readonly options: readonly string[] };

/** One button: `device` marks a row that acts on the device picked in the panel, `input` gives it a value of its own. */
export interface Row {
    readonly id: string;
    readonly group: Group;
    readonly label: string;
    readonly run: BusctlCall | Action;
    readonly device?: true;
    readonly input?: Input;
}

/** What fills a row's placeholders when its button is pressed. */
export interface Fill {
    readonly device?: string;
    readonly value?: string;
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
        device: true,
        run: REMOVE_DEVICE,
    },
    {
        id: "expire-device",
        group: "Devices",
        label: "Expire, as bluetoothd forgets a temporary device",
        device: true,
        run: bluezMock("/org/bluez", "ExpireDevice", "s", "$device"),
    },
    { id: "pair-device", group: "Devices", label: "Mark paired", device: true, run: bluezMock("/", "PairDevice", "ss", "$hci", "$address") },
    {
        id: "connect-device",
        group: "Devices",
        label: "Mark connected",
        device: true,
        run: bluezMock("/", "ConnectDevice", "ss", "$hci", "$address"),
    },
    {
        id: "disconnect-device",
        group: "Devices",
        label: "Mark disconnected",
        device: true,
        run: bluezMock("/", "DisconnectDevice", "ss", "$hci", "$address"),
    },
    { id: "block-device", group: "Devices", label: "Mark blocked", device: true, run: bluezMock("/", "BlockDevice", "ss", "$hci", "$address") },
    {
        id: "unblock-device",
        group: "Devices",
        label: "Mark unblocked",
        device: true,
        run: setProperty("$device", "org.bluez.Device1", "Blocked", "b", "false"),
    },
    {
        id: "set-rssi",
        group: "Devices",
        label: "RSSI (dBm)",
        device: true,
        input: { kind: "range", min: -100, max: 0 },
        run: bluezMock("/org/bluez", "SetRSSI", "sn", "$device", "$value"),
    },
    {
        id: "set-battery",
        group: "Devices",
        label: "Battery (%)",
        device: true,
        input: { kind: "range", min: 0, max: 100 },
        run: bluezMock("/org/bluez", "AddBattery", "sys", "$device", "$value", ""),
    },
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
        label: "Next pair asks for a PIN; any PIN pairs",
        device: true,
        run: bluezMock("/org/bluez", "ArmNextPair", "sss", "$device", "RequestPinCode", "0000"),
    },
    {
        id: "arm-confirm",
        group: "Pairing",
        label: "Next pair asks to confirm 000000",
        device: true,
        run: bluezMock("/org/bluez", "ArmNextPair", "sss", "$device", "RequestConfirmation", "000000"),
    },
    {
        id: "incoming-confirm",
        group: "Pairing",
        label: "Incoming request: confirm 000000",
        device: true,
        run: bluezMock("/org/bluez", "SimulateRequestConfirmation", "su", "$device", "0"),
    },
    {
        id: "incoming-pin",
        group: "Pairing",
        label: "Incoming request: enter a PIN",
        device: true,
        run: bluezMock("/org/bluez", "SimulateRequestPinCode", "s", "$device"),
    },
    { id: "cancel-prompt", group: "Pairing", label: "Cancel the open prompt", device: true, run: bluezMock("/org/bluez", "SimulateCancel", "s", "$device") },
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
        id: "fail-connect",
        group: "Faults",
        label: "Fail the next Connect with",
        device: true,
        input: { kind: "select", options: BLUEZ_ERRORS },
        run: bluezMock("/org/bluez", "FailNext", "ssss", "$device", "Connect", "$value", "Simulated by the dev panel"),
    },
    {
        id: "fail-pair",
        group: "Faults",
        label: "Fail the next Pair with",
        device: true,
        input: { kind: "select", options: BLUEZ_ERRORS },
        run: bluezMock("/org/bluez", "FailNextPair", "ss", "$device", "$value"),
    },
    {
        id: "fail-discovery",
        group: "Faults",
        label: "Fail the next StartDiscovery on hci0 with",
        input: { kind: "select", options: BLUEZ_ERRORS },
        run: bluezMock("/org/bluez", "FailNext", "ssss", ADAPTER, "StartDiscovery", "$value", "Simulated by the dev panel"),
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
 * A busctl call with its placeholders filled from the panel's device pick and the row's input.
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
    if (fill.value !== undefined) {
        values.set("$value", fill.value);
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

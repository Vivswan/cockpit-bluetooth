/// <reference types="bun" />
// The two busctl output shapes the panel reads, which nothing in the repository enforces: the introspect table's
// columns, and --json=short's GetManagedObjects (the devices, and the fake's own DefaultAgent on /org/bluez); and
// the reason text a row shows for a method the fake lacks.
import { expect, test } from "bun:test";

import { type BusctlCall, CONTROLS, type Row } from "../../../../scripts/dev/controls";
import { type Exec, busctlArgv, commandName, controlsOffered, defaultAgentIn, devicesIn, inventory, membersOf, offeredMethods } from "../../../../scripts/dev/fake";
import type { Outcome } from "../../../../scripts/dev/util";

const INTROSPECT_TABLE = `NAME                                TYPE      SIGNATURE RESULT/VALUE FLAGS
org.freedesktop.DBus.Introspectable interface -         -            -
.Introspect                         method    -         s            -
org.freedesktop.DBus.Mock           interface -         -            -
.AddMethod                          method    sssss     -            -
.Reset                              method    -         -            -
org.bluez.Adapter1                  interface -         -            -
.RemoveDevice                       method    o         -            -
.Powered                            property  b         true         emits-change writable
`;
const MANAGED_OBJECTS = JSON.stringify({
    type: "a{oa{sa{sv}}}",
    data: [
        {
            "/org/bluez": { "org.bluez.AgentManager1": {}, "org.bluez.Mock": { DefaultAgent: { type: "s", data: "/org/cockpit/bluetooth/agent12" } } },
            "/org/bluez/hci0": { "org.bluez.Adapter1": { Alias: { type: "s", data: "Test box" }, Powered: { type: "b", data: true } } },
            "/org/bluez/hci0/dev_00_11_22_33_44_02": { "org.bluez.Device1": { Alias: { type: "s", data: "Example Headset" } } },
            "/org/bluez/hci0/dev_00_11_22_33_44_01": { "org.bluez.Device1": { Alias: { type: "s", data: "Example Keyboard" } } },
        },
    ],
});

function row(id: string): Row {
    const found = CONTROLS.find((control) => control.id === id);
    if (found === undefined) {
        throw new Error(`no row ${id}`);
    }

    return found;
}

const OWNERS = JSON.stringify([{ name: "org.bluez" }, { name: "org.freedesktop.DBus" }]);
const ENGINE_FAILURE: Outcome = { status: 125, stdout: "", stderr: "Error: no container with name or ID found" };

function ok(stdout: string): Outcome {
    return { status: 0, stdout, stderr: "" };
}

/** An exec that answers busctl's verbs from a table and fails any other command the engine's way. */
function busctlAnswering(byVerb: Readonly<Record<string, Outcome>>): Exec {
    return async (argv) => {
        const verb = argv.find((word) => ["list", "introspect", "call"].includes(word)) ?? "";

        return byVerb[verb] ?? ENGINE_FAILURE;
    };
}

test("busctl's introspect table yields iface.method for the method rows under each interface row", () => {
    expect(membersOf(INTROSPECT_TABLE)).toEqual(
        new Set([
            "org.freedesktop.DBus.Introspectable.Introspect",
            "org.freedesktop.DBus.Mock.AddMethod",
            "org.freedesktop.DBus.Mock.Reset",
            "org.bluez.Adapter1.RemoveDevice",
        ]),
    );
});

test("a row is disabled by the first method the fake lacks, named with its object; a served row stays as it is", () => {
    const offers = new Map([
        ["org.bluez /", new Set(["org.bluez.Mock.AddDevice"])],
        ["org.bluez /org/bluez", new Set<string>()],
    ]);

    expect(controlsOffered([row("add-mouse"), row("expire-device")], offers)).toEqual([
        row("add-mouse"),
        { ...row("expire-device"), disabled: "needs org.bluez.Mock.ExpireDevice on /org/bluez of org.bluez: not in this tree's fake" },
    ]);
});

test("a call without arguments passes busctl no signature, and `--` keeps a negative RSSI an argument", () => {
    const reset = { bus: "org.bluez", path: "/", iface: "org.freedesktop.DBus.Mock", method: "Reset", signature: "", args: [] };
    const device = "/org/bluez/hci0/dev_00_11_22_33_44_01";

    expect(busctlArgv(reset, {})).toEqual(["busctl", "--system", "--", "call", "org.bluez", "/", "org.freedesktop.DBus.Mock", "Reset"]);
    expect(busctlArgv(row("set-rssi").run as BusctlCall, { device, values: { value: "-60" } })).toEqual([
        "busctl",
        "--system",
        "--",
        "call",
        "org.bluez",
        "/org/bluez",
        "org.bluez.Mock",
        "SetRSSI",
        "sn",
        device,
        "-60",
    ]);
});

test("an object of a bus name nobody owns offers nothing; an owned name's introspection failure, or the listing's, propagates", async () => {
    const rows = [row("add-mouse"), row("unit-stop")];

    const offers = await offeredMethods(busctlAnswering({ list: ok(OWNERS), introspect: ok(INTROSPECT_TABLE) }), rows);
    expect(offers).toEqual(
        new Map([
            ["org.bluez /", membersOf(INTROSPECT_TABLE)],
            ["org.freedesktop.systemd1 /org/freedesktop/systemd1/unit/bluetooth_service", new Set()],
        ]),
    );
    await expect(offeredMethods(busctlAnswering({ list: ok(OWNERS), introspect: ENGINE_FAILURE }), rows)).rejects.toThrow("no container");
    await expect(offeredMethods(busctlAnswering({}), rows)).rejects.toThrow("busctl list failed");
});

test("--json's GetManagedObjects, variants as {type, data}, yields the Device1 objects in path order and the fake's default agent; no org.bluez, no inventory; a failure propagates", async () => {
    const objects = await inventory(busctlAnswering({ list: ok(OWNERS), call: ok(MANAGED_OBJECTS) }));
    expect([devicesIn(objects ?? {}), defaultAgentIn(objects)]).toEqual([
        [
            { path: "/org/bluez/hci0/dev_00_11_22_33_44_01", alias: "Example Keyboard" },
            { path: "/org/bluez/hci0/dev_00_11_22_33_44_02", alias: "Example Headset" },
        ],
        { kind: "agent", path: "/org/cockpit/bluetooth/agent12" },
    ]);
    // the empty string the fake publishes while no agent is registered is none; a property that is not there is a read that failed, never a confirmed none; no inventory (org.bluez off the bus) reads the same
    expect(defaultAgentIn({ "/org/bluez": { "org.bluez.Mock": { DefaultAgent: { type: "s", data: "" } } } })).toEqual({ kind: "none" });
    expect(defaultAgentIn({ "/org/bluez": { "org.bluez.AgentManager1": {} } })).toEqual({ kind: "unavailable" });
    const released = await inventory(busctlAnswering({ list: ok(JSON.stringify([{ name: "org.freedesktop.DBus" }])) }));
    expect([released, defaultAgentIn(released)]).toEqual([undefined, { kind: "unavailable" }]);
    await expect(inventory(busctlAnswering({ list: ok(OWNERS), call: ENGINE_FAILURE }))).rejects.toThrow("GetManagedObjects failed");
    await expect(inventory(busctlAnswering({}))).rejects.toThrow("busctl list failed");
});

// The name the session's ledger shows for a command still running at shutdown: what it does, not where it starts.
test.each([
    [["busctl", "--system", "--", "call", "org.bluez", "/org/bluez", "org.bluez.Mock", "AddDevice", "sss", "hci0", "00:11:22:33:44:03", "Mouse"], "call org.bluez.Mock.AddDevice"],
    [["busctl", "--system", "--", "emit", "/", "org.bluez.Mock", "ClaimName"], "emit org.bluez.Mock.ClaimName"],
])("%j is named %s", (argv, name) => {
    expect(commandName(argv)).toBe(name);
});

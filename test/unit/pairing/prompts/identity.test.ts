// Cockpit's D-Bus client hands GetAll properties back as variants, {t, v} per value: a reader that takes the raw
// value shows the object path instead of the alias.

import { describe, expect, test } from "bun:test";
import { type DBusCall, readIdentity, variantValue } from "../../../../src/pairing/prompts/identity";

const DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_03";
const ADAPTER = "/org/bluez/hci0";

function boxed(properties: Record<string, [string, unknown]>): Record<string, { t: string; v: unknown }> {
    return Object.fromEntries(Object.entries(properties).map(([name, [t, v]]) => [name, { t, v }]));
}

describe("readIdentity", () => {
    test("unboxes the device's and the adapter's variants", async () => {
        const replies = new Map<string, Record<string, unknown>>([
            [
                DEVICE,
                boxed({ Alias: ["s", "Test phone"], Address: ["s", "00:11:22:33:44:03"], Adapter: ["o", ADAPTER] }),
            ],
            [ADAPTER, boxed({ Alias: ["s", "Workshop computer"], Address: ["s", "00:11:22:00:00:01"] })],
        ]);
        const calls: string[] = [];
        const call: DBusCall = async (path, iface, method, args) => {
            calls.push(`${path} ${iface}.${method}(${args.join(",")})`);
            return [replies.get(path)];
        };

        await expect(readIdentity(call, DEVICE)).resolves.toEqual({
            alias: "Test phone",
            address: "00:11:22:33:44:03",
            adapterAlias: "Workshop computer",
            adapterAddress: "00:11:22:00:00:01",
        });
        expect(calls).toEqual([
            `${DEVICE} org.freedesktop.DBus.Properties.GetAll(org.bluez.Device1)`,
            `${ADAPTER} org.freedesktop.DBus.Properties.GetAll(org.bluez.Adapter1)`,
        ]);
    });

    test("falls back to the address, then the path, and to the path alone when the read fails", async () => {
        const unnamed: DBusCall = async (path) => [
            path === DEVICE ? boxed({ Address: ["s", "00:11:22:33:44:03"] }) : {},
        ];
        const failing: DBusCall = async () => {
            throw new Error("org.freedesktop.DBus.Error.UnknownObject");
        };

        await expect(readIdentity(unnamed, DEVICE)).resolves.toEqual({
            alias: "00:11:22:33:44:03",
            address: "00:11:22:33:44:03",
            adapterAlias: "",
            adapterAddress: "",
        });
        await expect(readIdentity(failing, DEVICE)).resolves.toEqual({
            alias: DEVICE,
            address: "",
            adapterAlias: "",
            adapterAddress: "",
        });
    });

    test("a device BlueZ named by its dashed address is called by the address with colons, as its row is", async () => {
        const dashed: DBusCall = async (path) => [
            path === DEVICE ? boxed({ Alias: ["s", "00-11-22-33-44-03"], Address: ["s", "00:11:22:33:44:03"] }) : {},
        ];

        await expect(readIdentity(dashed, DEVICE)).resolves.toEqual({
            alias: "00:11:22:33:44:03",
            address: "00:11:22:33:44:03",
            adapterAlias: "",
            adapterAddress: "",
        });
    });

    test("a GetAll that answers with no properties at all names the device by its path, nothing else", async () => {
        const empty: DBusCall = async () => [{}];

        await expect(readIdentity(empty, DEVICE)).resolves.toEqual({
            alias: DEVICE,
            address: "",
            adapterAlias: "",
            adapterAddress: "",
        });
    });
});

test("variantValue leaves a bare value alone and unboxes {t, v}", () => {
    expect(variantValue("plain")).toBe("plain");
    expect(variantValue({ t: "s", v: "boxed" })).toBe("boxed");
    expect(variantValue({ Alias: { t: "s", v: "x" } })).toEqual({ Alias: { t: "s", v: "x" } });
});

/// <reference types="bun" />
// What would drift silently under the table: busctl's argument encoding, which no type checks (a signature and its
// argv agree only by count and nesting), the placeholders each column promises, and a group left without a row.
import { describe, expect, test } from "bun:test";

import { type BusctlCall, callsOf, CONTROLS, fillCall, GROUPS, isAction } from "../../../../scripts/dev/controls";

// BASIC holds D-Bus's basic type codes: busctl takes each as one argument.

const BASIC = new Set("ybnqiuxtdsogh");
const DEVICE_TOKENS = new Set(["$device", "$adapter", "$hci", "$address"]);
const DEVICE = "/org/bluez/hci0/dev_AA_BB_CC_DD_EE_01";

/** The index after a `{key value}` entry at `signature[i]`: a basic key, one value, and it is an array's element. */
function dictEntryEnd(signature: string, i: number, asArrayElement: boolean): number {
    if (!asArrayElement || !BASIC.has(signature[i + 1] ?? "")) {
        throw new Error(`${signature}: a dict entry is an array's element with a basic key`);
    }

    const end = typeEnd(signature, i + 2);
    if (signature[end] !== "}") {
        throw new Error(`${signature}: a dict entry holds one key and one value`);
    }

    return end + 1;
}

/** The index after a `(` types `)` struct at `signature[i]`, which holds at least one type. */
function structEnd(signature: string, i: number): number {
    let j = i + 1;
    while (signature[j] !== ")") {
        j = typeEnd(signature, j);
    }

    if (j === i + 1) {
        throw new Error(`${signature}: an empty struct`);
    }

    return j + 1;
}

/**
 * The index after the one complete type at `signature[i]`, per the D-Bus specification's type grammar: a basic
 * code, `v`, `a` then a type, `(` types `)`, and `{` a basic key then a value `}` only as an array's element.
 *
 * @throws {Error} no complete type starts there
 */
function typeEnd(signature: string, i: number, asArrayElement = false): number {
    const type = signature[i];
    if (type === undefined) {
        throw new Error(`${signature}: a type is missing at ${i}`);
    }

    if (BASIC.has(type) || type === "v") {
        return i + 1;
    }

    if (type === "a") {
        return typeEnd(signature, i + 1, true);
    }

    if (type === "{") {
        return dictEntryEnd(signature, i, asArrayElement);
    }

    if (type === "(") {
        return structEnd(signature, i);
    }

    throw new Error(`${signature}: no D-Bus type starts with ${type}`);
}

/**
 * The busctl arguments the complete type at `signature[i]` consumes from `args[at]`, per busctl(1): a basic type
 * is one, a variant its signature then its value, an array its length then that many elements, a dict entry or
 * struct its members in order.
 */
function consumed(signature: string, i: number, args: readonly string[], at: number): number {
    const type = signature[i];
    if (type === "v") {
        const inner = args[at] ?? "";
        if (typeEnd(inner, 0) !== inner.length) {
            throw new Error(`${inner} is no single type for a variant`);
        }
        return 1 + consumed(inner, 0, args, at + 1);
    }

    if (type === "a") {
        const count = Number(args[at]);
        if (!Number.isInteger(count) || count < 0) {
            throw new Error(`${args[at]} is no array length`);
        }

        let used = 1;
        for (let n = 0; n < count; n += 1) {
            used += consumed(signature, i + 1, args, at + used);
        }
        return used;
    }

    if (type === "{" || type === "(") {
        let used = 0;
        for (let j = i + 1; signature[j] !== "}" && signature[j] !== ")"; j = typeEnd(signature, j)) {
            used += consumed(signature, j, args, at + used);
        }
        return used;
    }

    return 1;
}

/** The arguments a call's whole signature consumes; equal to its argv length when the call is well-formed. */
function argumentsOf(call: BusctlCall): number {
    let used = 0;
    for (let i = 0; i < call.signature.length; i = typeEnd(call.signature, i)) {
        used += consumed(call.signature, i, call.args, used);
    }

    return used;
}

describe("the busctl encoding walker reads busctl(1)'s rules", () => {
    test.each([
        ["sa{sv}", ["org.bluez.Adapter1", "1", "Powered", "b", "false"]],
        ["sa{sv}", ["org.bluez.Adapter1", "0"]],
        ["sssav", ["org.freedesktop.DBus.ObjectManager", "InterfacesRemoved", "oas", "2", "o", "/org/bluez/hci0", "as", "1", "org.bluez.Adapter1"]],
        ["a(ss)", ["2", "a", "b", "c", "d"]],
    ])("%s consumes all of %j", (signature, args) => {
        expect(argumentsOf({ bus: "", path: "/", iface: "", method: "", signature, args })).toBe(args.length);
    });

    test.each([
        ["sa{sv}", ["org.bluez.Adapter1", "x"], "no array length"],
        ["as", ["-1"], "no array length"],
        ["sz", ["a", "b"], "no D-Bus type"],
        ["v", ["z", "1"], "no D-Bus type"],
        ["v", ["ss", "a", "b"], "no single type for a variant"],
        ["v", ["", "x"], "a type is missing"],
        ["{sv}", ["k", "s", "x"], "an array's element"],
        ["a{(s)v}", ["1", "k", "s", "x"], "basic key"],
        ["(s", ["a"], "a type is missing"],
    ])("%s over %j is refused: %s", (signature, args, reason) => {
        expect(() => argumentsOf({ bus: "", path: "/", iface: "", method: "", signature, args })).toThrow(reason);
    });
});

test.each(CONTROLS.filter((row) => callsOf(row).length > 0))("$id: every call's argv matches its busctl signature", (row) => {
    for (const call of callsOf(row)) {
        expect(argumentsOf(call)).toBe(call.args.length);
    }
});

test.each(CONTROLS.flatMap((row) => (isAction(row.run) ? [] : [{ ...row, run: row.run }])))("$id: its placeholders are the ones its columns promise", (row) => {
    const call = row.run;
    const tokens = [call.path, ...call.args].filter((text) => text.startsWith("$"));
    const inputs = Object.keys(row.inputs ?? {}).map((name) => `$${name}`);
    const unknown = tokens.filter((token) => !DEVICE_TOKENS.has(token) && !inputs.includes(token));

    expect(unknown).toEqual([]);
    expect(tokens.some((token) => DEVICE_TOKENS.has(token))).toBe(row.device !== undefined);
    expect(inputs.filter((name) => !tokens.includes(name))).toEqual([]);
});


test("every group of the panel has a row, and every id is unique", () => {
    const empty = GROUPS.filter((group) => !CONTROLS.some((row) => row.group === group));
    const ids = CONTROLS.map((row) => row.id);

    expect(empty).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
});

describe("a device pick fills every device placeholder from BlueZ's path scheme, <adapter>/dev_<address>", () => {
    const call: BusctlCall = {
        bus: "org.bluez",
        path: "$adapter",
        iface: "org.bluez.Mock",
        method: "X",
        signature: "ssss",
        args: ["$device", "$hci", "$address", "$value"],
    };

    test("filled", () => {
        expect(fillCall(call, { device: DEVICE, values: { value: "7" } })).toEqual({
            ...call,
            path: "/org/bluez/hci0",
            args: [DEVICE, "hci0", "AA:BB:CC:DD:EE:01", "7"],
        });
    });

    test("a placeholder without a pick is refused, not sent as text", () => {
        expect(() => fillCall(call, { values: { value: "7" } })).toThrow("pick a device first");
        expect(() => fillCall(call, { device: "/org/bluez/hci0" })).toThrow("not a device path");
    });
});

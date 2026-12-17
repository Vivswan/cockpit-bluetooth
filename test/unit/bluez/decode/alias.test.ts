// What drifts silently: BlueZ's Alias getter falls back to Name and then to the address with dashes, so an
// unnamed discovery reads "00-11-22-33-44-05"; the decoder must read that as no name, which the list hides by default.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { deviceName, shownName } from "../../../../src/bluez/decode/alias";
import { fuzz } from "../../fuzz";

const property = fuzz(import.meta.path);
// BlueZ prints an address as six uppercase hex octets joined by colons.
const address = fc.stringMatching(/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/);

function dashed(colonAddress: string): string {
    return colonAddress.replaceAll(":", "-");
}

// BlueZ never offers an empty alias: SetAlias("") clears it and the getter falls back to Name, then to the address.
// A name is any D-Bus string, so the aliases are Unicode graphemes, not ASCII alone.
const alias = fc.oneof(fc.string({ unit: "grapheme", minLength: 1 }), address.map(dashed));

describe("deviceName", () => {
    test("the dashed-address fallback is no name", () => {
        expect(deviceName({ Alias: "00-11-22-33-44-05", Address: "00:11:22:33:44:05" })).toBeNull();
    });

    test("an alias that merely looks like another address is a name", () => {
        expect(deviceName({ Alias: "00-11-22-33-44-99", Address: "00:11:22:33:44:05" })).toBe("00-11-22-33-44-99");
    });
});

describe("shownName", () => {
    test.each([
        ["a named device reads by its alias", "Test phone", "00:11:22:33:44:03", "Test phone"],
        ["the dashed fallback reads as the address with colons", "00-11-22-33-44-05", "00:11:22:33:44:05", "00:11:22:33:44:05"],
        ["a read with no alias at all reads as the address too", "", "00:11:22:33:44:05", "00:11:22:33:44:05"],
    ])("%s", (_name, alias, address, shown) => {
        expect(shownName({ Alias: alias, Address: address })).toBe(shown);
    });
});

property(
    "only the dashed form of the device address itself is no name: any other alias, its colon form and another address in dashed form included, is one",
    fc.tuple(address, alias).filter(([own, other]) => other !== dashed(own)),
    ([own, other]) => {
        expect(deviceName({ Alias: dashed(own), Address: own })).toBeNull();
        expect(deviceName({ Alias: own, Address: own })).toBe(own);
        expect(deviceName({ Alias: other, Address: own })).toBe(other);
    },
);

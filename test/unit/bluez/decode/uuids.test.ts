// What drifts silently: BlueZ hands UUIDs out as lowercase 128-bit strings while the design's fixtures and the
// pairing helper use the 16-bit form, and only a UUID inside the Bluetooth base range may carry a 16-bit label.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
    UUID_AUDIO_SINK,
    UUID_AUDIO_SOURCE,
    UUID_HID,
    UUID_HID_OVER_GATT,
    normalizeUuid,
    uuidName,
} from "../../../../src/bluez/decode/uuids";
import { fuzz } from "../../fuzz";

const property = fuzz(import.meta.path);
const BASE_UUID_SUFFIX = "-0000-1000-8000-00805f9b34fb";
const HEX = "0123456789abcdef";
// The four 16-bit UUIDs the kind decision reads; each carries a label.
const LABELLED = [UUID_AUDIO_SINK, UUID_AUDIO_SOURCE, UUID_HID, UUID_HID_OVER_GATT];
// A 32-bit number in the spellings BlueZ and the design's fixtures use, the 16-bit forms too when it fits.
const spelledNumber = fc.integer({ min: 0, max: 0xffffffff }).chain((value) => {
    const hex8 = value.toString(16).padStart(8, "0");
    const spellings = [hex8, `0x${hex8}`, `${hex8}${BASE_UUID_SUFFIX}`];
    if (value <= 0xffff) spellings.push(hex8.slice(4), `0x${hex8.slice(4)}`);

    return fc.record({ value: fc.constant(value), spelling: fc.mixedCase(fc.constantFrom(...spellings)) });
});
// Any 8-4-4-4-12 hex grouping, not only the RFC 4122 versions fc.uuid() draws: a vendor UUID passes through as given.
const uuid128 = fc.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
// A character position of a 128-bit UUID outside its 16-bit field (4 to 7) and its dashes.
const outsideShortField = fc
    .integer({ min: 0, max: 35 })
    .filter((i) => (i < 4 || i > 7) && ![8, 13, 18, 23].includes(i));

describe("normalizeUuid", () => {
    test.each([
        ["16-bit", "1812", "00001812-0000-1000-8000-00805f9b34fb"],
        ["16-bit with 0x and capitals", "0x110B", "0000110b-0000-1000-8000-00805f9b34fb"],
        ["32-bit", "0001110b", "0001110b-0000-1000-8000-00805f9b34fb"],
        ["128-bit in capitals", "0000110B-0000-1000-8000-00805F9B34FB", "0000110b-0000-1000-8000-00805f9b34fb"],
        [
            "vendor 128-bit stays as it is",
            "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
            "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
        ],
    ])("%s", (_name, raw, expected) => {
        expect(normalizeUuid(raw)).toBe(expected);
    });

    test.each([
        ["three hex digits", "181"],
        ["a word", "audio-sink"],
        ["braces", "{00001812-0000-1000-8000-00805f9b34fb}"],
    ])("%s is not a UUID", (_name, raw) => {
        expect(normalizeUuid(raw)).toBeNull();
    });
});

describe("uuidName", () => {
    test("a vendor UUID and a 16-bit value outside the Bluetooth base range carry no label", () => {
        expect(uuidName("0000110b-0000-1000-8000-00805f9b34fb")).toBe("Audio Sink");
        expect(uuidName("6e400001-b5a3-f393-e0a9-e50e24dcca9e")).toBeNull();
        expect(uuidName("0000110b-0000-1000-8000-00805f9b34fc")).toBeNull();
    });

    // The SIG's assigned numbers (section 3.3) publish 0x110d as the Advanced Audio Distribution profile, 0x112e as
    // the Phonebook Access Client service class and 0x1130 as the Phonebook Access Profile, which the table shows as
    // Phonebook Access. Nothing in the repository holds the names but the table; a phone's showed as raw numbers.
    test.each([
        ["110d", "Advanced Audio Distribution"],
        ["112e", "Phonebook Access Client"],
        ["1130", "Phonebook Access"],
    ])("0x%s is labelled %s", (number, label) => {
        expect(uuidName(`0000${number}${BASE_UUID_SUFFIX}`)).toBe(label);
    });
});

property(
    "a 16-bit or 32-bit number lands on its base UUID from every spelling: bare, 0x, 128-bit, any case",
    spelledNumber,
    ({ value, spelling }) => {
        expect(normalizeUuid(spelling)).toBe(`${value.toString(16).padStart(8, "0")}${BASE_UUID_SUFFIX}`);
    },
);

property(
    "a bare or 0x-prefixed hex number is a short UUID at exactly 4 or 8 digits",
    fc.tuple(
        fc.mixedCase(fc.string({ unit: fc.constantFrom(...HEX), minLength: 1, maxLength: 36, size: "max" })),
        fc.boolean(),
    ),
    ([digits, prefixed]) => {
        const short = digits.length === 4 || digits.length === 8;

        expect(normalizeUuid(prefixed ? `0x${digits}` : digits) === null).toBe(!short);
    },
);

property("a 128-bit UUID in any case comes back lowercase and otherwise untouched", fc.mixedCase(uuid128), (uuid) => {
    expect(normalizeUuid(uuid)).toBe(uuid.toLowerCase());
});

property(
    "a label belongs to the whole 16-bit base-range UUID: a change anywhere outside the 16-bit field drops it",
    fc.tuple(fc.constantFrom(...LABELLED), outsideShortField, fc.integer({ min: 1, max: 15 })),
    ([uuid, index, shift]) => {
        const digit = HEX[(HEX.indexOf(uuid[index]) + shift) % HEX.length];
        const changed = `${uuid.slice(0, index)}${digit}${uuid.slice(index + 1)}`;

        expect(uuidName(uuid) ?? "").not.toBe("");
        expect(uuidName(changed)).toBeNull();
    },
);

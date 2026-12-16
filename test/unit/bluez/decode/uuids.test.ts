// What drifts silently: BlueZ hands UUIDs out as lowercase 128-bit strings while the design's fixtures and the
// pairing helper use the 16-bit form, and only a UUID inside the Bluetooth base range may carry a 16-bit label.
import { describe, expect, test } from "bun:test";

import { normalizeUuid, uuidName } from "../../../../src/bluez/decode/uuids";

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
});

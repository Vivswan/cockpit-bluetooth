// What drifts silently: the LE Appearance split (category in the upper ten bits, subcategory in the lower six)
// is a Bluetooth SIG fact; a wrong shift reads a watch (0x00C0) as a phone and a keyboard as a mouse.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { type AppearanceCategory, decodeAppearance } from "../../../../src/bluez/decode/appearance";
import { fuzz } from "../../fuzz";

// Assigned Numbers section 2.6.2, hand-picked: the ends of the assigned runs, the gaps, and values with the top bits set.

const property = fuzz(import.meta.path);
const CATEGORIES: readonly (readonly [number, AppearanceCategory | null])[] = [
    [0x000, null],
    [0x001, "phone"],
    [0x003, "watch"],
    [0x00f, "hid"],
    [0x021, "audio-sink"],
    [0x02b, "signage"],
    [0x02c, null],
    [0x031, "pulse-oximeter"],
    [0x037, "spirometer"],
    [0x038, null],
    [0x050, null],
    [0x051, "outdoor-sports-activity"],
    [0x054, "cookware-device"],
    [0x055, null],
    [0x081, null],
    [0x101, null],
    [0x201, null],
    [0x3ff, null],
];

describe("decodeAppearance", () => {
    test.each([
        ["generic watch", 0x00c0, { category: "watch", subcategory: 0 }],
        ["sports watch", 0x00c1, { category: "watch", subcategory: 1 }],
        ["HID keyboard", 0x03c1, { category: "hid", subcategory: 1, hid: "keyboard" }],
        ["HID mouse", 0x03c2, { category: "hid", subcategory: 2, hid: "mouse" }],
        ["HID subcategory the table does not name", 0x03ff, { category: "hid", subcategory: 63, hid: null }],
        ["audio sink", 0x0841, { category: "audio-sink", subcategory: 1 }],
        ["hearing aid", 0x0a40, { category: "hearing-aid", subcategory: 0 }],
        ["industrial tools, assigned in 2024", 0x14c0, { category: "industrial-tools", subcategory: 0 }],
        ["unknown appearance", 0x0000, { category: null, subcategory: 0 }],
        ["category past the table", 0xffff, { category: null, subcategory: 63 }],
    ] as const)("%s", (_name, value, expected) => {
        expect(decodeAppearance(value)).toEqual(expected);
    });
});

property(
    "the category reads the upper ten bits and the subcategory the lower six, each blind to the other",
    fc.tuple(fc.nat(0x3ff), fc.nat(0x3f), fc.nat(0x3f)),
    ([category, subcategory, other]) => {
        const decoded = decodeAppearance((category << 6) | subcategory);

        expect(decoded.subcategory).toBe(subcategory);
        expect(decoded.category).toBe(decodeAppearance((category << 6) | other).category);
    },
);

property(
    "a category decodes to its SIG name, or to null in a gap, from all ten bits and whatever the subcategory",
    fc.tuple(fc.constantFrom(...CATEGORIES), fc.nat(0x3f)),
    ([[category, name], subcategory]) => {
        expect(decodeAppearance((category << 6) | subcategory).category).toBe(name);
    },
);

// What drifts silently: the LE Appearance split (category in the upper ten bits, subcategory in the lower six)
// is a Bluetooth SIG fact; a wrong shift reads a watch (0x00C0) as a phone and a keyboard as a mouse.
import { describe, expect, test } from "bun:test";

import { decodeAppearance } from "../../../../src/bluez/decode/appearance";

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

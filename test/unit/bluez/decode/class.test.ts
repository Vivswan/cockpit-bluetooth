// What drifts silently: the Class of Device bit layout is a Bluetooth SIG fact nothing in this repository
// enforces; a shifted mask turns the Kitchen speaker (0x240414) into a video device and hides its Audio badge.
import { describe, expect, test } from "bun:test";

import { decodeClass } from "../../../../src/bluez/decode/class";

describe("decodeClass", () => {
    test.each([
        [
            "loudspeaker with rendering and audio flags",
            0x240414,
            { major: "audio-video", minor: "loudspeaker", services: ["rendering", "audio"] },
        ],
        [
            "keyboard and pointing combo with no subtype",
            0x0005c0,
            { major: "peripheral", keyboard: true, pointing: true, device: null, services: [] },
        ],
        [
            "gamepad with neither keyboard nor pointing flag",
            0x000508,
            { major: "peripheral", keyboard: false, pointing: false, device: "gamepad", services: [] },
        ],
        [
            "smartphone with four service flags",
            0x5a020c,
            {
                major: "phone",
                minor: "smartphone",
                services: ["networking", "capturing", "object-transfer", "telephony"],
            },
        ],
        [
            "laptop with object transfer",
            0x10010c,
            { major: "computer", minor: "laptop", services: ["object-transfer"] },
        ],
        ["wristwatch", 0x000704, { major: "wearable", minor: "wristwatch", services: [] }],
        ["uncategorized major keeps its raw minor", 0x001f04, { major: "uncategorized", minor: 1, services: [] }],
        [
            "hearing aid, a minor the SIG assigned after the spec's first table",
            0x00044c,
            { major: "audio-video", minor: "hearing-aid", services: [] },
        ],
        ["audio-video with a reserved minor", 0x000464, { major: "audio-video", minor: null, services: [] }],
    ] as const)("%s", (_name, cod, expected) => {
        expect(decodeClass(cod)).toEqual(expected);
    });

    test("a format type other than zero decodes to nothing", () => {
        expect(decodeClass(0x240415)).toBeNull();
        expect(decodeClass(0x000002)).toBeNull();
    });
});

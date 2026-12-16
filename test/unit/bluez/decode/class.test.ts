// What drifts silently: the Class of Device bit layout is a Bluetooth SIG fact nothing in this repository
// enforces; a shifted mask turns the Kitchen speaker (0x240414) into a video device and hides its Audio badge.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { type DeviceClass, decodeClass } from "../../../../src/bluez/decode/class";
import { fuzz } from "../../fuzz";

const property = fuzz(import.meta.path);
// Assigned Numbers section 2.8: the SIG names majors 0 to 9 and 31, and the service bits below; bit 15 is reserved.
const NAMED_MAJORS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 31];
const SERVICE_BITS: readonly (readonly [number, ServiceClass])[] = [
    [13, "limited-discoverable"],
    [14, "le-audio"],
    [16, "positioning"],
    [17, "networking"],
    [18, "rendering"],
    [19, "capturing"],
    [20, "object-transfer"],
    [21, "audio"],
    [22, "telephony"],
    [23, "information"],
];
const RESERVED_SERVICE_BIT = 15;

type ServiceClass = DeviceClass["services"][number];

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

property(
    "only a format type other than zero or a major the SIG never assigned, 10 to 30, decodes to null",
    fc.integer({ min: 0, max: 0xffffffff }),
    (cod) => {
        const major = (cod >>> 8) & 0x1f;

        expect(decodeClass(cod) === null).toBe((cod & 0x03) !== 0 || !NAMED_MAJORS.includes(major));
    },
);

property(
    "each service bit adds its SIG name in bit order, the reserved bit 15 adds none, and the major and minor fields stay",
    fc.tuple(fc.constantFrom(...NAMED_MAJORS), fc.nat(63), fc.subarray([...SERVICE_BITS]), fc.boolean()),
    ([major, minor, bits, reserved]) => {
        const base = (major << 8) | (minor << 2);
        const services = bits.reduce((mask, [bit]) => mask | (1 << bit), reserved ? 1 << RESERVED_SERVICE_BIT : 0);
        const decoded = decodeClass(base | services);
        const plain = decodeClass(base);

        if (decoded === null || plain === null) {
            throw new Error(`a named major decoded to null: 0x${(base | services).toString(16)}`);
        }

        expect(decoded.services).toEqual(bits.map(([, service]) => service));
        expect({ ...decoded, services: [] }).toEqual({ ...plain, services: [] });
    },
);

property(
    "a peripheral reads keyboard from bit 6 and pointing from bit 7 of the class, the SIG minor device class flags",
    fc.nat(63),
    (minor) => {
        expect(decodeClass((5 << 8) | (minor << 2))).toMatchObject({
            keyboard: (minor & 0x10) !== 0,
            pointing: (minor & 0x20) !== 0,
        });
    },
);

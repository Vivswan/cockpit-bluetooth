// What drifts silently: the badge order is a design decision no BlueZ property enforces. A phone that also
// offers Audio Source must still read Phone, and a speaker with no UUIDs yet must read Audio from its class alone.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { type DeviceKind, type KindEvidence, deviceKind } from "../../../../src/bluez/decode/kind";
import {
    UUID_AUDIO_SINK,
    UUID_AUDIO_SOURCE,
    UUID_HID,
    UUID_HID_OVER_GATT,
    normalizeUuid,
} from "../../../../src/bluez/decode/uuids";
import { fuzz } from "../../fuzz";

const AUDIO_SINK = "0000110b-0000-1000-8000-00805f9b34fb";
const AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb";
const HID = "00001124-0000-1000-8000-00805f9b34fb";
const HID_OVER_GATT_UPPERCASE = "00001812-0000-1000-8000-00805F9B34FB";

const property = fuzz(import.meta.path);
const IDENTITY_KINDS: ReadonlySet<DeviceKind> = new Set(["phone", "computer", "wearable"]);
const DECIDING_UUIDS: ReadonlySet<string> = new Set([UUID_HID, UUID_HID_OVER_GATT, UUID_AUDIO_SINK, UUID_AUDIO_SOURCE]);
// Hand-picked evidence with the kind each piece names on its own, so a precedence property expects a kind without
// asking deviceKind; null is a piece that names no kind. Classes and appearances are SIG numbers; the icons are the
// names the page's table reads: BlueZ's class_to_icon names, and watch, which the design added for LE watches.
const CLASS_KINDS: readonly (readonly [number, DeviceKind | null])[] = [
    [0x240414, "audio"],
    [0x5a020c, "phone"],
    [0x10010c, "computer"],
    [0x000704, "wearable"],
    [0x0005c0, "input"],
    [0x000508, "input"],
    [0x00050c, "input"],
    [0x000430, null],
    [0x001f04, null],
    [0, null],
];
const ICON_KINDS: readonly (readonly [string, DeviceKind | null])[] = [
    ["audio-headset", "audio"],
    ["audio-card", "audio"],
    ["input-keyboard", "input"],
    ["input-gaming", "input"],
    ["phone", "phone"],
    ["computer", "computer"],
    ["watch", "wearable"],
    ["camera-video", null],
    ["printer", null],
];
const APPEARANCE_KINDS: readonly (readonly [number, DeviceKind | null])[] = [
    [0x00c0, "wearable"],
    [0x01c0, "wearable"],
    [0x03c1, "input"],
    [0x0841, "audio"],
    [0x0040, "phone"],
    [0x0080, "computer"],
    [0x0a40, "audio"],
    [0, null],
];
const NO_EVIDENCE: Piece = { evidence: {}, kind: null };
const classPiece = fc.constantFrom(
    NO_EVIDENCE,
    ...CLASS_KINDS.map(([Class, kind]): Piece => ({ evidence: { Class }, kind })),
);
const iconPiece = fc.constantFrom(
    NO_EVIDENCE,
    ...ICON_KINDS.map(([Icon, kind]): Piece => ({ evidence: { Icon }, kind })),
);
const appearancePiece = fc.constantFrom(
    NO_EVIDENCE,
    ...APPEARANCE_KINDS.map(([Appearance, kind]): Piece => ({ evidence: { Appearance }, kind })),
);
const pieces = fc.tuple(classPiece, iconPiece, appearancePiece);
// Random evidence, for the two rules that hold whatever the class, icon and appearance say.
const anyEvidence = fc.record(
    {
        Class: fc.oneof(fc.constantFrom(...CLASS_KINDS.map(([Class]) => Class)), fc.integer({ min: 0, max: 0xffffff })),
        Icon: fc.oneof(fc.constantFrom(...ICON_KINDS.map(([Icon]) => Icon)), fc.string()),
        Appearance: fc.oneof(fc.constantFrom(...APPEARANCE_KINDS.map(([Appearance]) => Appearance)), fc.nat(0xffff)),
    },
    { requiredKeys: [] },
);
// A UUID that takes no part in the decision: a vendor UUID, or text that is no UUID at all.
const bystander = fc.oneof(fc.uuid(), fc.string()).filter((text) => {
    const uuid = normalizeUuid(text);
    return uuid === null || !DECIDING_UUIDS.has(uuid);
});

type Piece = { readonly evidence: KindEvidence; readonly kind: DeviceKind | null };

/** One UUID in the spellings BlueZ (lowercase 128-bit) and the design's fixtures (16-bit, 0x, capitals) use. */
function spellings(uuid: string): fc.Arbitrary<string> {
    const short = uuid.slice(4, 8);
    return fc.mixedCase(fc.constantFrom(uuid, short, `0x${short}`, `0000${short}`, `0x0000${short}`));
}

/** A UUID list holding one `uuid` at a random place among UUIDs drawn from `pool`. */
function among(uuid: fc.Arbitrary<string>, pool: fc.Arbitrary<string>): fc.Arbitrary<string[]> {
    return fc.tuple(uuid, fc.array(pool), fc.nat()).map(([one, rest, at]) => {
        const index = at % (rest.length + 1);
        return [...rest.slice(0, index), one, ...rest.slice(index)];
    });
}

// The deciding UUIDs in every spelling; declared after `spellings`, which builds them.
const hid = fc.oneof(spellings(UUID_HID), spellings(UUID_HID_OVER_GATT));
const sink = spellings(UUID_AUDIO_SINK);
const source = spellings(UUID_AUDIO_SOURCE);

describe("deviceKind", () => {
    test.each([
        ["speaker with class 0x240414 and no UUIDs", { Class: 0x240414 }, "audio"],
        ["LE keyboard by HID over GATT, UUID in capitals", { UUIDs: [HID_OVER_GATT_UPPERCASE] }, "input"],
        ["classic keyboard by HID beats a computer class", { Class: 0x10010c, UUIDs: [HID] }, "input"],
        ["phone class major 2 that also sends audio", { Class: 0x5a020c, UUIDs: [AUDIO_SOURCE] }, "phone"],
        ["audio source with a watch appearance", { Appearance: 0x00c0, UUIDs: [AUDIO_SOURCE] }, "wearable"],
        ["audio source with no identity evidence", { UUIDs: [AUDIO_SOURCE] }, "audio"],
        ["audio sink beats a phone class", { Class: 0x5a020c, UUIDs: [AUDIO_SINK] }, "audio"],
        ["watch by appearance 0x00C0", { Appearance: 0x00c0 }, "wearable"],
        ["eye glasses appearance", { Appearance: 0x01c0 }, "wearable"],
        ["HID appearance", { Appearance: 0x03c4 }, "input"],
        ["video camera class and its icon are no kind", { Class: 0x000430, Icon: "camera-video" }, "other"],
        ["hearing aid by class alone, a minor the SIG named after the design's list", { Class: 0x20044c }, "audio"],
        ["uncategorized audio-video minor with the audio flag", { Class: 0x200400 }, "audio"],
        ["uncategorized audio-video minor without the audio flag", { Class: 0x000400 }, "other"],
        ["remote control subtype of a peripheral", { Class: 0x00050c }, "input"],
        ["unknown class 0 and no UUIDs", { Class: 0 }, "other"],
    ] as const)("%s", (_name, device, expected) => {
        expect(deviceKind(device)).toBe(expected);
    });
});

property(
    "an HID or HID over GATT UUID in any spelling makes the kind input, whatever the class, icon, appearance and other UUIDs say",
    fc.tuple(anyEvidence, among(hid, fc.oneof(bystander, sink, source))),
    ([evidence, UUIDs]) => {
        expect(deviceKind({ ...evidence, UUIDs })).toBe("input");
    },
);

property(
    "an Audio Sink UUID makes the kind audio when no HID UUID is present, whatever the class, icon, appearance and an Audio Source say",
    fc.tuple(anyEvidence, among(sink, fc.oneof(bystander, source))),
    ([evidence, UUIDs]) => {
        expect(deviceKind({ ...evidence, UUIDs })).toBe("audio");
    },
);

property(
    "an Audio Source UUID yields to the first of class, icon and appearance naming a phone, computer or wearable, else means audio",
    fc.tuple(pieces, among(source, bystander)),
    ([[cls, icon, appearance], UUIDs]) => {
        const identity = [cls.kind, icon.kind, appearance.kind].find(
            (kind) => kind !== null && IDENTITY_KINDS.has(kind),
        );

        expect(deviceKind({ ...cls.evidence, ...icon.evidence, ...appearance.evidence, UUIDs })).toBe(
            identity ?? "audio",
        );
    },
);

property(
    "with no HID or audio UUID, the first of class, icon and appearance that names a kind decides, else other",
    fc.tuple(pieces, fc.record({ UUIDs: fc.array(bystander) }, { requiredKeys: [] })),
    ([[cls, icon, appearance], uuids]) => {
        const named = [cls.kind, icon.kind, appearance.kind].find((kind) => kind !== null);

        expect(deviceKind({ ...cls.evidence, ...icon.evidence, ...appearance.evidence, ...uuids })).toBe(
            named ?? "other",
        );
    },
);

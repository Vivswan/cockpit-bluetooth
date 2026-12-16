// What drifts silently: the badge order is a design decision no BlueZ property enforces. A phone that also
// offers Audio Source must still read Phone, and a speaker with no UUIDs yet must read Audio from its class alone.
import { describe, expect, test } from "bun:test";

import { deviceKind } from "../../../../src/bluez/decode/kind";

const AUDIO_SINK = "0000110b-0000-1000-8000-00805f9b34fb";
const AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb";
const HID = "00001124-0000-1000-8000-00805f9b34fb";
const HID_OVER_GATT_UPPERCASE = "00001812-0000-1000-8000-00805F9B34FB";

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

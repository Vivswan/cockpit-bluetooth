// The kind badge beside a device name, in the design's decision order.
//   HID or HID over GATT UUID  -> input
//   Audio Sink UUID            -> audio
//   Audio Source UUID          -> audio, unless class, icon or appearance names a phone, computer or wearable
//   then Class of Device, then BlueZ's Icon, then LE Appearance, else other

import type { Device1 } from "../types";
import { type AudioVideoMinor, type PeripheralDevice, decodeClass } from "./class";
import { type AppearanceCategory, decodeAppearance } from "./appearance";
import { UUID_AUDIO_SINK, UUID_AUDIO_SOURCE, UUID_HID, UUID_HID_OVER_GATT, normalizeUuid } from "./uuids";

const IDENTITY_KINDS: ReadonlySet<DeviceKind> = new Set(["phone", "computer", "wearable"]);
const AUDIO_MINORS: ReadonlySet<AudioVideoMinor> = new Set([
    "headset",
    "hands-free",
    "microphone",
    "loudspeaker",
    "headphones",
    "portable-audio",
    "car-audio",
    "hifi-audio",
    "video-display-loudspeaker",
    "hearing-aid",
]);
const INPUT_DEVICES: ReadonlySet<PeripheralDevice> = new Set(["joystick", "gamepad", "remote-control"]);
const ICON_KINDS: ReadonlyMap<string, DeviceKind> = new Map([
    ["audio-headset", "audio"],
    ["audio-headphones", "audio"],
    ["audio-card", "audio"],
    ["audio-speakers", "audio"],
    ["input-keyboard", "input"],
    ["input-mouse", "input"],
    ["input-tablet", "input"],
    ["input-gaming", "input"],
    ["phone", "phone"],
    ["computer", "computer"],
    ["watch", "wearable"],
]);
const APPEARANCE_KINDS: ReadonlyMap<AppearanceCategory, DeviceKind> = new Map([
    ["phone", "phone"],
    ["computer", "computer"],
    ["watch", "wearable"],
    ["eye-glasses", "wearable"],
    ["hid", "input"],
    ["audio-sink", "audio"],
    ["audio-source", "audio"],
    ["wearable-audio-device", "audio"],
    ["hearing-aid", "audio"],
]);

export type DeviceKind = "input" | "audio" | "phone" | "computer" | "wearable" | "other";

/** The properties the kind decision reads. */
export type KindEvidence = Pick<Device1, "UUIDs" | "Class" | "Icon" | "Appearance">;

function classKind(cod: number | undefined): DeviceKind | null {
    if (cod === undefined) {
        return null;
    }

    const cls = decodeClass(cod);
    if (cls === null) {
        return null;
    }

    switch (cls.major) {
        case "computer":
            return "computer";
        case "phone":
            return "phone";
        case "wearable":
            return "wearable";
        case "audio-video":
            if (cls.minor === null) return cls.services.includes("audio") ? "audio" : null;
            return AUDIO_MINORS.has(cls.minor) ? "audio" : null;
        case "peripheral": {
            const input = cls.keyboard || cls.pointing || (cls.device !== null && INPUT_DEVICES.has(cls.device));
            return input ? "input" : null;
        }
        default:
            return null;
    }
}

function iconKind(icon: string | undefined): DeviceKind | null {
    if (icon === undefined) {
        return null;
    }

    return ICON_KINDS.get(icon) ?? null;
}

function appearanceKind(appearance: number | undefined): DeviceKind | null {
    if (appearance === undefined) {
        return null;
    }

    const { category } = decodeAppearance(appearance);
    if (category === null) {
        return null;
    }

    return APPEARANCE_KINDS.get(category) ?? null;
}

/** The kind badge for a device, from its UUIDs, class, icon and appearance in the design's order. */
export function deviceKind(device: KindEvidence): DeviceKind {
    const uuids = new Set((device.UUIDs ?? []).map(normalizeUuid));

    if (uuids.has(UUID_HID) || uuids.has(UUID_HID_OVER_GATT)) {
        return "input";
    }

    if (uuids.has(UUID_AUDIO_SINK)) {
        return "audio";
    }

    const evidence = [classKind(device.Class), iconKind(device.Icon), appearanceKind(device.Appearance)];

    if (uuids.has(UUID_AUDIO_SOURCE)) {
        return evidence.find((kind) => kind !== null && IDENTITY_KINDS.has(kind)) ?? "audio";
    }

    return evidence.find((kind) => kind !== null) ?? "other";
}

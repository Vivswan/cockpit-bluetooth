// Class of Device, Bluetooth Assigned Numbers section 2.8, format type 0 only.
//   bits 0..1 format   bits 2..7 minor   bits 8..12 major   bits 13..23 service classes

import { type Named, named } from "./util";

const FORMAT_MASK = 0x03;
const MINOR_SHIFT = 2;
const MINOR_MASK = 0x3f;
const MAJOR_SHIFT = 8;
const MAJOR_MASK = 0x1f;
const PERIPHERAL_FUNCTION_SHIFT = 4;
const PERIPHERAL_DEVICE_MASK = 0x0f;

const MAJORS = named([
    [0, "miscellaneous"],
    [1, "computer"],
    [2, "phone"],
    [3, "lan"],
    [4, "audio-video"],
    [5, "peripheral"],
    [6, "imaging"],
    [7, "wearable"],
    [8, "toy"],
    [9, "health"],
    [31, "uncategorized"],
]);
const SERVICE_BITS = named([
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
]);
const COMPUTER_MINORS = named([
    [1, "desktop"],
    [2, "server"],
    [3, "laptop"],
    [4, "handheld"],
    [5, "palm"],
    [6, "wearable"],
    [7, "tablet"],
]);
const PHONE_MINORS = named([
    [1, "cellular"],
    [2, "cordless"],
    [3, "smartphone"],
    [4, "wired-modem"],
    [5, "isdn"],
]);
const AUDIO_VIDEO_MINORS = named([
    [1, "headset"],
    [2, "hands-free"],
    [4, "microphone"],
    [5, "loudspeaker"],
    [6, "headphones"],
    [7, "portable-audio"],
    [8, "car-audio"],
    [9, "set-top-box"],
    [10, "hifi-audio"],
    [11, "vcr"],
    [12, "video-camera"],
    [13, "camcorder"],
    [14, "video-monitor"],
    [15, "video-display-loudspeaker"],
    [16, "video-conferencing"],
    [18, "gaming-toy"],
    [19, "hearing-aid"],
    [20, "glasses"],
]);
const PERIPHERAL_DEVICES = named([
    [1, "joystick"],
    [2, "gamepad"],
    [3, "remote-control"],
    [4, "sensing"],
    [5, "digitizer-tablet"],
    [6, "card-reader"],
    [7, "digital-pen"],
    [8, "handheld-scanner"],
    [9, "handheld-gesture"],
]);
const WEARABLE_MINORS = named([
    [1, "wristwatch"],
    [2, "pager"],
    [3, "jacket"],
    [4, "helmet"],
    [5, "glasses"],
    [6, "pin"],
]);

type Major = Named<typeof MAJORS>;
type ServiceClass = Named<typeof SERVICE_BITS>;
type ComputerMinor = Named<typeof COMPUTER_MINORS>;
type PhoneMinor = Named<typeof PHONE_MINORS>;
export type AudioVideoMinor = Named<typeof AUDIO_VIDEO_MINORS>;
export type PeripheralDevice = Named<typeof PERIPHERAL_DEVICES>;
type WearableMinor = Named<typeof WEARABLE_MINORS>;

/** Majors whose minor the page never reads by name; the raw six bits stay for the details drawer. */
type OtherMajor = Exclude<Major, "computer" | "phone" | "audio-video" | "peripheral" | "wearable">;

/** A decoded Class of Device; a named minor is null when the table does not name the value. */
export type DeviceClass = { readonly services: readonly ServiceClass[] } & (
    | { readonly major: "computer"; readonly minor: ComputerMinor | null }
    | { readonly major: "phone"; readonly minor: PhoneMinor | null }
    | { readonly major: "audio-video"; readonly minor: AudioVideoMinor | null }
    | {
          readonly major: "peripheral";
          readonly keyboard: boolean;
          readonly pointing: boolean;
          readonly device: PeripheralDevice | null;
      }
    | { readonly major: "wearable"; readonly minor: WearableMinor | null }
    | { readonly major: OtherMajor; readonly minor: number }
);

function serviceClasses(cod: number): ServiceClass[] {
    const services: ServiceClass[] = [];

    for (const [bit, service] of SERVICE_BITS) {
        if (cod & (1 << bit)) services.push(service);
    }

    return services;
}

/**
 * Decode a Class of Device value.
 *
 * @returns the class, or null when the format type is not zero or the major is reserved
 */
export function decodeClass(cod: number): DeviceClass | null {
    if ((cod & FORMAT_MASK) !== 0) {
        return null;
    }

    const major = MAJORS.get((cod >> MAJOR_SHIFT) & MAJOR_MASK);
    if (major === undefined) {
        return null;
    }

    const minor = (cod >> MINOR_SHIFT) & MINOR_MASK;
    const services = serviceClasses(cod);

    switch (major) {
        case "computer":
            return { major, minor: COMPUTER_MINORS.get(minor) ?? null, services };
        case "phone":
            return { major, minor: PHONE_MINORS.get(minor) ?? null, services };
        case "audio-video":
            return { major, minor: AUDIO_VIDEO_MINORS.get(minor) ?? null, services };
        case "peripheral": {
            const functions = minor >> PERIPHERAL_FUNCTION_SHIFT;
            const device = PERIPHERAL_DEVICES.get(minor & PERIPHERAL_DEVICE_MASK) ?? null;
            return { major, keyboard: (functions & 1) !== 0, pointing: (functions & 2) !== 0, device, services };
        }
        case "wearable":
            return { major, minor: WEARABLE_MINORS.get(minor) ?? null, services };
        default:
            return { major, minor, services };
    }
}

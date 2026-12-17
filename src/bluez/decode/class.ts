// Class of Device, Bluetooth Assigned Numbers section 2.8, format type 0 only.
//   bits 0..1 format   bits 2..7 minor   bits 8..12 major   bits 13..23 service classes

import { N_, type Named, named, wordOf } from "./util";

const FORMAT_MASK = 0x03;
const MINOR_SHIFT = 2;
const MINOR_MASK = 0x3f;
const MAJOR_SHIFT = 8;
const MAJOR_MASK = 0x1f;
const PERIPHERAL_FUNCTION_SHIFT = 4;
const PERIPHERAL_DEVICE_MASK = 0x0f;

const MAJORS = named([
    [0, "miscellaneous", N_("Miscellaneous")],
    [1, "computer", N_("Computer")],
    [2, "phone", N_("Phone")],
    [3, "lan", N_("LAN")],
    [4, "audio-video", N_("Audio video")],
    [5, "peripheral", N_("Peripheral")],
    [6, "imaging", N_("Imaging")],
    [7, "wearable", N_("Wearable")],
    [8, "toy", N_("Toy")],
    [9, "health", N_("Health")],
    [31, "uncategorized", N_("Uncategorized")],
]);
const SERVICE_BITS = named([
    [13, "limited-discoverable", N_("limited discoverable")],
    [14, "le-audio", N_("LE audio")],
    [16, "positioning", N_("positioning")],
    [17, "networking", N_("networking")],
    [18, "rendering", N_("rendering")],
    [19, "capturing", N_("capturing")],
    [20, "object-transfer", N_("object transfer")],
    [21, "audio", N_("audio")],
    [22, "telephony", N_("telephony")],
    [23, "information", N_("information")],
]);
const COMPUTER_MINORS = named([
    [1, "desktop", N_("desktop")],
    [2, "server", N_("server")],
    [3, "laptop", N_("laptop")],
    [4, "handheld", N_("handheld")],
    [5, "palm", N_("palm-size PC")],
    [6, "wearable", N_("wearable")],
    [7, "tablet", N_("tablet")],
]);
const PHONE_MINORS = named([
    [1, "cellular", N_("cellular")],
    [2, "cordless", N_("cordless")],
    [3, "smartphone", N_("smartphone")],
    [4, "wired-modem", N_("wired modem")],
    [5, "isdn", N_("ISDN access")],
]);
const AUDIO_VIDEO_MINORS = named([
    [1, "headset", N_("headset")],
    [2, "hands-free", N_("hands-free")],
    [4, "microphone", N_("microphone")],
    [5, "loudspeaker", N_("loudspeaker")],
    [6, "headphones", N_("headphones")],
    [7, "portable-audio", N_("portable audio")],
    [8, "car-audio", N_("car audio")],
    [9, "set-top-box", N_("set-top box")],
    [10, "hifi-audio", N_("HiFi audio")],
    [11, "vcr", N_("VCR")],
    [12, "video-camera", N_("video camera")],
    [13, "camcorder", N_("camcorder")],
    [14, "video-monitor", N_("video monitor")],
    [15, "video-display-loudspeaker", N_("video display and loudspeaker")],
    [16, "video-conferencing", N_("video conferencing")],
    [18, "gaming-toy", N_("gaming or toy")],
    [19, "hearing-aid", N_("hearing aid")],
    [20, "glasses", N_("glasses")],
]);
const PERIPHERAL_DEVICES = named([
    [1, "joystick", N_("joystick")],
    [2, "gamepad", N_("gamepad")],
    [3, "remote-control", N_("remote control")],
    [4, "sensing", N_("sensing device")],
    [5, "digitizer-tablet", N_("digitizer tablet")],
    [6, "card-reader", N_("card reader")],
    [7, "digital-pen", N_("digital pen")],
    [8, "handheld-scanner", N_("handheld scanner")],
    [9, "handheld-gesture", N_("handheld gestural input")],
]);
const WEARABLE_MINORS = named([
    [1, "wristwatch", N_("wristwatch")],
    [2, "pager", N_("pager")],
    [3, "jacket", N_("jacket")],
    [4, "helmet", N_("helmet")],
    [5, "glasses", N_("glasses")],
    [6, "pin", N_("pin")],
]);

type Major = Named<typeof MAJORS>;
type ServiceClass = Named<typeof SERVICE_BITS>;
type ComputerMinor = Named<typeof COMPUTER_MINORS>;
type PhoneMinor = Named<typeof PHONE_MINORS>;
export type AudioVideoMinor = Named<typeof AUDIO_VIDEO_MINORS>;
export type PeripheralDevice = Named<typeof PERIPHERAL_DEVICES>;
type WearableMinor = Named<typeof WEARABLE_MINORS>;
type NamedMinor = ComputerMinor | PhoneMinor | AudioVideoMinor | WearableMinor;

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

/** The word the page shows for a major, translation-marked; a major leads the sentence, so its word starts upper case. */
export const majorWord = wordOf(MAJORS.words);

/** The word for a named minor of a computer, phone, audio-video or wearable class; glasses, named twice, reads the same. */
export const minorWord = wordOf<NamedMinor>(
    new Map([...COMPUTER_MINORS.words, ...PHONE_MINORS.words, ...AUDIO_VIDEO_MINORS.words, ...WEARABLE_MINORS.words]),
);

/** The word for a peripheral's device type. */
export const deviceWord = wordOf(PERIPHERAL_DEVICES.words);

/** The word for a service class bit. */
export const serviceWord = wordOf(SERVICE_BITS.words);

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

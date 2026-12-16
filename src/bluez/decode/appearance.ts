// LE Appearance, Bluetooth Assigned Numbers section 2.6: category in bits 6..15, subcategory in bits 0..5.

import { type Named, named } from "./util";

const CATEGORY_SHIFT = 6;
const SUBCATEGORY_MASK = 0x3f;
const CATEGORIES = named([
    [0x01, "phone"],
    [0x02, "computer"],
    [0x03, "watch"],
    [0x04, "clock"],
    [0x05, "display"],
    [0x06, "remote-control"],
    [0x07, "eye-glasses"],
    [0x08, "tag"],
    [0x09, "keyring"],
    [0x0a, "media-player"],
    [0x0b, "barcode-scanner"],
    [0x0c, "thermometer"],
    [0x0d, "heart-rate-sensor"],
    [0x0e, "blood-pressure"],
    [0x0f, "hid"],
    [0x10, "glucose-meter"],
    [0x11, "running-walking-sensor"],
    [0x12, "cycling"],
    [0x13, "control-device"],
    [0x14, "network-device"],
    [0x15, "sensor"],
    [0x16, "light-fixture"],
    [0x17, "fan"],
    [0x18, "hvac"],
    [0x19, "air-conditioning"],
    [0x1a, "humidifier"],
    [0x1b, "heating"],
    [0x1c, "access-control"],
    [0x1d, "motorized-device"],
    [0x1e, "power-device"],
    [0x1f, "light-source"],
    [0x20, "window-covering"],
    [0x21, "audio-sink"],
    [0x22, "audio-source"],
    [0x23, "motorized-vehicle"],
    [0x24, "domestic-appliance"],
    [0x25, "wearable-audio-device"],
    [0x26, "aircraft"],
    [0x27, "av-equipment"],
    [0x28, "display-equipment"],
    [0x29, "hearing-aid"],
    [0x2a, "gaming"],
    [0x2b, "signage"],
    [0x31, "pulse-oximeter"],
    [0x32, "weight-scale"],
    [0x33, "personal-mobility-device"],
    [0x34, "continuous-glucose-monitor"],
    [0x35, "insulin-pump"],
    [0x36, "medication-delivery"],
    [0x37, "spirometer"],
    [0x51, "outdoor-sports-activity"],
    [0x52, "industrial-measurement-device"],
    [0x53, "industrial-tools"],
    [0x54, "cookware-device"],
]);
const HID_SUBCATEGORIES = named([
    [1, "keyboard"],
    [2, "mouse"],
    [3, "joystick"],
    [4, "gamepad"],
    [5, "digitizer-tablet"],
    [6, "card-reader"],
    [7, "digital-pen"],
    [8, "barcode-scanner"],
    [9, "touchpad"],
    [10, "presentation-remote"],
]);

export type AppearanceCategory = Named<typeof CATEGORIES>;
type HidSubcategory = Named<typeof HID_SUBCATEGORIES>;

/** A decoded appearance; only the HID category carries a named subcategory. */
export type Appearance =
    | { readonly category: "hid"; readonly subcategory: number; readonly hid: HidSubcategory | null }
    | { readonly category: Exclude<AppearanceCategory, "hid"> | null; readonly subcategory: number };

/** Decode a 16-bit LE Appearance value. */
export function decodeAppearance(value: number): Appearance {
    const category = CATEGORIES.get(value >> CATEGORY_SHIFT) ?? null;
    const subcategory = value & SUBCATEGORY_MASK;

    if (category === "hid") {
        return { category, subcategory, hid: HID_SUBCATEGORIES.get(subcategory) ?? null };
    }

    return { category, subcategory };
}

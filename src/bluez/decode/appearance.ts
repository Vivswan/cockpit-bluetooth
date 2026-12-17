// LE Appearance, Bluetooth Assigned Numbers section 2.6: category in bits 6..15, subcategory in bits 0..5.

import { N_, type Named, named, wordOf } from "./util";

const CATEGORY_SHIFT = 6;
const SUBCATEGORY_MASK = 0x3f;
const CATEGORIES = named([
    [0x01, "phone", N_("Phone")],
    [0x02, "computer", N_("Computer")],
    [0x03, "watch", N_("Watch")],
    [0x04, "clock", N_("Clock")],
    [0x05, "display", N_("Display")],
    [0x06, "remote-control", N_("Remote control")],
    [0x07, "eye-glasses", N_("Eye glasses")],
    [0x08, "tag", N_("Tag")],
    [0x09, "keyring", N_("Keyring")],
    [0x0a, "media-player", N_("Media player")],
    [0x0b, "barcode-scanner", N_("Barcode scanner")],
    [0x0c, "thermometer", N_("Thermometer")],
    [0x0d, "heart-rate-sensor", N_("Heart rate sensor")],
    [0x0e, "blood-pressure", N_("Blood pressure")],
    [0x0f, "hid", N_("HID")],
    [0x10, "glucose-meter", N_("Glucose meter")],
    [0x11, "running-walking-sensor", N_("Running or walking sensor")],
    [0x12, "cycling", N_("Cycling")],
    [0x13, "control-device", N_("Control device")],
    [0x14, "network-device", N_("Network device")],
    [0x15, "sensor", N_("Sensor")],
    [0x16, "light-fixture", N_("Light fixture")],
    [0x17, "fan", N_("Fan")],
    [0x18, "hvac", N_("HVAC")],
    [0x19, "air-conditioning", N_("Air conditioning")],
    [0x1a, "humidifier", N_("Humidifier")],
    [0x1b, "heating", N_("Heating")],
    [0x1c, "access-control", N_("Access control")],
    [0x1d, "motorized-device", N_("Motorized device")],
    [0x1e, "power-device", N_("Power device")],
    [0x1f, "light-source", N_("Light source")],
    [0x20, "window-covering", N_("Window covering")],
    [0x21, "audio-sink", N_("Audio sink")],
    [0x22, "audio-source", N_("Audio source")],
    [0x23, "motorized-vehicle", N_("Motorized vehicle")],
    [0x24, "domestic-appliance", N_("Domestic appliance")],
    [0x25, "wearable-audio-device", N_("Wearable audio device")],
    [0x26, "aircraft", N_("Aircraft")],
    [0x27, "av-equipment", N_("AV equipment")],
    [0x28, "display-equipment", N_("Display equipment")],
    [0x29, "hearing-aid", N_("Hearing aid")],
    [0x2a, "gaming", N_("Gaming")],
    [0x2b, "signage", N_("Signage")],
    [0x31, "pulse-oximeter", N_("Pulse oximeter")],
    [0x32, "weight-scale", N_("Weight scale")],
    [0x33, "personal-mobility-device", N_("Personal mobility device")],
    [0x34, "continuous-glucose-monitor", N_("Continuous glucose monitor")],
    [0x35, "insulin-pump", N_("Insulin pump")],
    [0x36, "medication-delivery", N_("Medication delivery")],
    [0x37, "spirometer", N_("Spirometer")],
    [0x51, "outdoor-sports-activity", N_("Outdoor sports activity")],
    [0x52, "industrial-measurement-device", N_("Industrial measurement device")],
    [0x53, "industrial-tools", N_("Industrial tools")],
    [0x54, "cookware-device", N_("Cookware device")],
]);
const HID_SUBCATEGORIES = named([
    [1, "keyboard", N_("keyboard")],
    [2, "mouse", N_("mouse")],
    [3, "joystick", N_("joystick")],
    [4, "gamepad", N_("gamepad")],
    [5, "digitizer-tablet", N_("digitizer tablet")],
    [6, "card-reader", N_("card reader")],
    [7, "digital-pen", N_("digital pen")],
    [8, "barcode-scanner", N_("barcode scanner")],
    [9, "touchpad", N_("touchpad")],
    [10, "presentation-remote", N_("presentation remote")],
]);

export type AppearanceCategory = Named<typeof CATEGORIES>;
type HidSubcategory = Named<typeof HID_SUBCATEGORIES>;

/** A decoded appearance; only the HID category carries a named subcategory. */
export type Appearance =
    | { readonly category: "hid"; readonly subcategory: number; readonly hid: HidSubcategory | null }
    | { readonly category: Exclude<AppearanceCategory, "hid"> | null; readonly subcategory: number };

/** The word the page shows for a category, translation-marked; a category leads the sentence, so its word starts upper case. */
export const categoryWord = wordOf(CATEGORIES.words);

/** The word for a HID subcategory. */
export const hidWord = wordOf(HID_SUBCATEGORIES.words);

/** Decode a 16-bit LE Appearance value. */
export function decodeAppearance(value: number): Appearance {
    const category = CATEGORIES.get(value >> CATEGORY_SHIFT) ?? null;
    const subcategory = value & SUBCATEGORY_MASK;

    if (category === "hid") {
        return { category, subcategory, hid: HID_SUBCATEGORIES.get(subcategory) ?? null };
    }

    return { category, subcategory };
}

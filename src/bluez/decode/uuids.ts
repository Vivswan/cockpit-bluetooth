// Service UUIDs as the page shows them: normalised to lowercase 128-bit, with a label for the 16-bit numbers a
// Bluetooth page meets most, shown verbatim otherwise. The labels follow the SIG's names where those read as words.

// Marks a label for the translation catalog; the page translates it where it shows it (cockpit.gettext).
const N_ = (text: string): string => text;

const BASE_UUID_SUFFIX = "-0000-1000-8000-00805f9b34fb";
const SHORT_UUID = /^(?:0x)?([0-9a-f]{4}|[0-9a-f]{8})$/;
const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LABELS: ReadonlyMap<string, string> = new Map([
    ["1101", N_("Serial Port")],
    ["1105", N_("OBEX Object Push")],
    ["1106", N_("OBEX File Transfer")],
    ["1108", N_("Headset")],
    ["110a", N_("Audio Source")],
    ["110b", N_("Audio Sink")],
    ["110c", N_("A/V Remote Control Target")],
    ["110d", N_("Advanced Audio Distribution")],
    ["110e", N_("A/V Remote Control")],
    ["110f", N_("A/V Remote Control Controller")],
    ["1112", N_("Headset Audio Gateway")],
    ["111e", N_("Hands-Free")],
    ["111f", N_("Hands-Free Audio Gateway")],
    ["1124", N_("Human Interface Device")],
    ["112e", N_("Phonebook Access Client")],
    ["1130", N_("Phonebook Access")],
    ["1131", N_("Headset HS")],
    ["1200", N_("PnP Information")],
    ["1800", N_("Generic Access")],
    ["1801", N_("Generic Attribute")],
    ["180a", N_("Device Information")],
    ["180d", N_("Heart Rate")],
    ["180f", N_("Battery")],
    ["1812", N_("HID over GATT")],
    ["1844", N_("Volume Control")],
    ["1850", N_("Published Audio Capabilities")],
]);

export const UUID_AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb";
export const UUID_AUDIO_SINK = "0000110b-0000-1000-8000-00805f9b34fb";
export const UUID_HID = "00001124-0000-1000-8000-00805f9b34fb";
export const UUID_HID_OVER_GATT = "00001812-0000-1000-8000-00805f9b34fb";

/**
 * Normalise a UUID to lowercase 128-bit form.
 *
 * @param raw - a 16-bit ("1812", "0x1812"), 32-bit or 128-bit UUID in any case
 * @returns the lowercase 128-bit form, or null when the text is not a UUID
 */
export function normalizeUuid(raw: string): string | null {
    const text = raw.toLowerCase();

    if (FULL_UUID.test(text)) {
        return text;
    }

    const short = SHORT_UUID.exec(text)?.[1];
    if (short === undefined) {
        return null;
    }

    return `${short.padStart(8, "0")}${BASE_UUID_SUFFIX}`;
}

/**
 * The label the page shows for a 16-bit UUID it knows.
 *
 * @param uuid - a normalised 128-bit UUID
 * @returns the label, or null when the UUID is not a 16-bit number the table names
 */
export function uuidName(uuid: string): string | null {
    if (!uuid.startsWith("0000") || !uuid.endsWith(BASE_UUID_SUFFIX)) {
        return null;
    }

    return LABELS.get(uuid.slice(4, 8)) ?? null;
}

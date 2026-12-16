// Service UUIDs as the page shows them: normalised to lowercase 128-bit, with a label for the 16-bit numbers a
// Bluetooth page meets most, shown verbatim otherwise. The labels follow the SIG's names where those read as words.

const BASE_UUID_SUFFIX = "-0000-1000-8000-00805f9b34fb";
const SHORT_UUID = /^(?:0x)?([0-9a-f]{4}|[0-9a-f]{8})$/;
const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LABELS: ReadonlyMap<string, string> = new Map([
    ["1101", "Serial Port"],
    ["1105", "OBEX Object Push"],
    ["1106", "OBEX File Transfer"],
    ["1108", "Headset"],
    ["110a", "Audio Source"],
    ["110b", "Audio Sink"],
    ["110c", "A/V Remote Control Target"],
    ["110e", "A/V Remote Control"],
    ["110f", "A/V Remote Control Controller"],
    ["1112", "Headset Audio Gateway"],
    ["111e", "Hands-Free"],
    ["111f", "Hands-Free Audio Gateway"],
    ["1124", "Human Interface Device"],
    ["1131", "Headset HS"],
    ["1200", "PnP Information"],
    ["1800", "Generic Access"],
    ["1801", "Generic Attribute"],
    ["180a", "Device Information"],
    ["180d", "Heart Rate"],
    ["180f", "Battery"],
    ["1812", "HID over GATT"],
    ["1844", "Volume Control"],
    ["1850", "Published Audio Capabilities"],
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

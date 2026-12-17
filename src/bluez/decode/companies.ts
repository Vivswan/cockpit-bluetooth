// Bluetooth SIG company identifiers as the details drawer names them: a short hand-picked list of audio and input
// makers, and of radio makers whose id a device's Device ID record may carry instead. The numbers are the SIG's
// assigned numbers (company identifiers); the names are the brands, not the registered company names.

const COMPANIES: ReadonlyMap<number, string> = new Map([
    [0x0002, "Intel"],
    [0x0006, "Microsoft"],
    [0x000a, "Qualcomm"],
    [0x000d, "Texas Instruments"],
    [0x000f, "Broadcom"],
    [0x004c, "Apple"],
    [0x0055, "Plantronics"],
    [0x0057, "Harman"],
    [0x0059, "Nordic Semiconductor"],
    [0x005d, "Realtek"],
    [0x0075, "Samsung"],
    [0x0076, "Creative"],
    [0x0087, "Garmin"],
    [0x009e, "Bose"],
    [0x00cc, "Beats"],
    [0x00e0, "Google"],
    [0x0103, "Bang & Olufsen"],
    [0x0111, "SteelSeries"],
    [0x012d, "Sony"],
    [0x0171, "Amazon"],
    [0x01da, "Logitech"],
    [0x027d, "Huawei"],
    [0x02c5, "Lenovo"],
    [0x038f, "Xiaomi"],
    [0x041e, "Dell"],
    [0x0494, "Sennheiser"],
    [0x0553, "Nintendo"],
    [0x055d, "Valve"],
    [0x05a7, "Sonos"],
    [0x0618, "Audio-Technica"],
    [0x065a, "Marshall"],
    [0x0687, "Cherry"],
    [0x068e, "Razer"],
    [0x072f, "OnePlus"],
    [0x07c9, "Skullcandy"],
    [0x07e0, "Edifier"],
    [0x0a82, "Corsair"],
    [0x0cc2, "Anker"],
]);

/** The brand behind a Bluetooth SIG company identifier, or null for one the table does not name. */
export function companyName(id: number): string | null {
    return COMPANIES.get(id) ?? null;
}

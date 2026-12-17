// What the details drawer shows about one device, computed from its Device1 and Battery1 records, and what a
// profile call's failure means for that one service: pure, so both are unit-tested here and drawer.tsx only renders.
// The decoders carry the words the page shows for their names; the rows translate them beside the terms and kind labels.

import cockpit from "cockpit";

import { categoryWord, decodeAppearance, hidWord } from "../../bluez/decode/appearance";
import { type DeviceClass, decodeClass, deviceWord, majorWord, minorWord, serviceWord } from "../../bluez/decode/class";
import { companyName } from "../../bluez/decode/companies";
import { type DeviceKind, deviceKind } from "../../bluez/decode/kind";
import { N_ } from "../../bluez/decode/util";
import { normalizeUuid, uuidName } from "../../bluez/decode/uuids";
import { describeError, type ErrorDescription, errorFields } from "../../bluez/errors";
import type { Battery1, Device1 } from "../../bluez/types";

const _ = cockpit.gettext;

// A Linux modalias for a Bluetooth or USB device: the bus, then vendor, product and device version in hex.
const MODALIAS = /^(bluetooth|usb):v([0-9a-f]{4})p([0-9a-f]{4})d([0-9a-f]{4})$/i;
// A UUID in the Bluetooth base range; the first group is its 16-bit or 32-bit number.
const BASE_RANGE_UUID = /^([0-9a-f]{8})-0000-1000-8000-00805f9b34fb$/;
// The 16-bit numbers of the services BlueZ connects one at a time through Device1.ConnectProfile: its own profiles
// with a connect handler (5.87: profiles/audio/a2dp.c and avrcp.c, profiles/input/device.c, profiles/network/manager.c)
// and HFP and HSP, which PipeWire or oFono register as external profiles. A GATT service, HID over GATT included,
// has no connection of its own (src/device.c, find_connectable_service).
const CONNECTABLE_NUMBERS: ReadonlySet<string> = new Set([
    "110a", // Audio Source, A2DP
    "110b", // Audio Sink, A2DP
    "110c", // A/V Remote Control Target
    "110e", // A/V Remote Control
    "1108", // Headset, HSP
    "1112", // Headset Audio Gateway, HSP
    "111e", // Hands-Free, HFP
    "111f", // Hands-Free Audio Gateway, HFP
    "1124", // Human Interface Device
    "1115", // PAN User
    "1116", // Network Access Point
    "1117", // Group Ad-hoc Network
]);
// An LE advertising report carries 127 for "RSSI not available" (Core spec, LE Advertising Report event); the kernel
// and bluetoothd pass it through, so it is no reading.
const RSSI_UNAVAILABLE = 127;
const ADDRESS_TYPE_LABELS: Readonly<Record<Device1["AddressType"], string>> = {
    public: N_("Public"),
    random: N_("Random"),
};
const KIND_LABELS: Readonly<Record<DeviceKind, string>> = {
    input: N_("Input device"),
    audio: N_("Audio"),
    phone: N_("Phone"),
    computer: N_("Computer"),
    wearable: N_("Wearable"),
    other: N_("Other"),
};

type UnavailableReply = readonly [name: string, message: string | null];

// What bluetoothd answers, per method, when nothing on this system serves that one service: the name, and the
// message where the version spells it there (null matches the name alone). Read in 5.50, 5.72, 5.87 and master's
// src/device.c; a new version is a row.
const PROFILE_UNAVAILABLE_REPLIES: Readonly<Record<ProfileMethod, readonly UnavailableReply[]>> = {
    ConnectProfile: [
        // 5.87 src/device.c connect_profile: btd_error_profile_unavailable, which src/error.c spells under BREDR alone
        ["org.bluez.Error.BREDR.ProfileUnavailable", null],
        // 5.72 src/device.c connect_profile: NotAvailable, or Failed from the connect callback, with ERR_BREDR_CONN_PROFILE_UNAVAILABLE
        ["org.bluez.Error.NotAvailable", "br-connection-profile-unavailable"],
        ["org.bluez.Error.Failed", "br-connection-profile-unavailable"],
        // 5.50 src/device.c connect_profile: btd_error_not_available (src/error.c)
        ["org.bluez.Error.NotAvailable", "Operation currently not available"],
        // the LE spellings none of those versions emits; accepted so an LE-side ProfileUnavailable reads the same the day it comes
        ["org.bluez.Error.LE.ProfileUnavailable", null],
        ["org.bluez.Error.Failed", "le-connection-profile-unavailable"],
    ],
    DisconnectProfile: [
        // the four versions above, src/device.c disconnect_profile: no service carries the UUID
        ["org.bluez.Error.InvalidArguments", null],
        // the four versions above, src/device.c disconnect_profile: the service answered -ENOTSUP
        ["org.bluez.Error.NotSupported", null],
    ],
};

// BlueZ 5.50 answers DisconnectProfile on a profile already down with Failed and strerror(EALREADY) (src/service.c).
const ALREADY_DOWN_MESSAGE = "Operation already in progress";

/** One term and its value in the details list. */
export interface DetailRow {
    readonly term: string;
    readonly value: string;
    /** The value is an identifier, set in the monospace the device list uses for an address. */
    readonly monospace?: true;
}

/** One service UUID of the device; `name` is the SIG label or the number, null for an unnamed vendor UUID. */
export interface Service {
    readonly uuid: string;
    readonly name: string | null;
}

export type ProfileMethod = "ConnectProfile" | "DisconnectProfile";

/**
 * What a profile call's failure means for the one service it named.
 *   already-down  DisconnectProfile on a profile that is down: success, as newer BlueZ answers it
 *   unavailable   nothing on this system serves the service; `answer` is the plain sentence for the user
 */
export type ProfileOutcome =
    | { readonly kind: "already-down" }
    | { readonly kind: "unavailable"; readonly answer: ErrorDescription };

function classValue(cls: DeviceClass): string {
    const parts = [_(majorWord(cls.major))];

    if (cls.major === "peripheral") {
        if (cls.keyboard) parts.push(_("keyboard"));
        if (cls.pointing) parts.push(_("pointing"));
        if (cls.device !== null) parts.push(_(deviceWord(cls.device)));
    } else if (typeof cls.minor === "string") {
        parts.push(_(minorWord(cls.minor)));
    } else if (typeof cls.minor === "number" && cls.minor !== 0) {
        parts.push(cockpit.format(_("minor $0"), cls.minor));
    }

    const services = cls.services.map((service) => _(serviceWord(service))).join(", ");

    return services === "" ? parts.join(", ") : `${parts.join(", ")} (${services})`;
}

/** The appearance's category, with the HID subcategory when the table names it; null for an unknown category. */
function appearanceValue(value: number): string | null {
    const appearance = decodeAppearance(value);

    if (appearance.category === null) {
        return null;
    }

    if (appearance.category === "hid" && appearance.hid !== null) {
        return `${_(categoryWord(appearance.category))}, ${_(hidWord(appearance.hid))}`;
    }

    return _(categoryWord(appearance.category));
}

/**
 * The vendor and product IDs of a modalias, lsusb style, with the namespace the vendor id belongs to: the USB vendor
 * ids, or the Bluetooth SIG's company identifiers, led by the brand when the page knows the id; null for another shape.
 */
function vendorValue(modalias: string): string | null {
    const match = MODALIAS.exec(modalias);
    if (match === null) {
        return null;
    }

    const [, bus, vendor, product] = match;
    const ids = `${vendor.toLowerCase()}:${product.toLowerCase()}`;
    if (bus.toLowerCase() === "usb") {
        return `${ids} (${_("USB")})`;
    }

    const brand = companyName(Number.parseInt(vendor, 16));
    return brand === null ? `${ids} (${_("Bluetooth SIG")})` : `${brand} (${ids}, ${_("Bluetooth SIG")})`;
}

function batteryValue(battery: Battery1 | undefined): string | null {
    if (battery?.Percentage === undefined) {
        return null;
    }

    const level = `${battery.Percentage}%`;

    return battery.Source === undefined ? level : `${level} (${battery.Source})`;
}

/** The 16-bit or 32-bit number of a UUID in the Bluetooth base range, as hex without leading zero padding. */
function baseRangeNumber(uuid: string): string | null {
    const number = BASE_RANGE_UUID.exec(uuid)?.[1];

    return number === undefined ? null : number.replace(/^0000/, "");
}

/** The name the page shows for a service: its label translated here, at render, else its Bluetooth base-range number, else null. */
function serviceName(uuid: string): string | null {
    const label = uuidName(uuid);
    if (label !== null) {
        return _(label);
    }

    const number = baseRangeNumber(uuid);

    return number === null ? null : `0x${number}`;
}

/**
 * The identity rows of the details list, in display order. A row for an optional property appears only while
 * BlueZ sends the property; class and appearance also need a value the decoders name.
 *
 * @param battery - the device's Battery1 record, when BlueZ exposes one
 */
export function detailRows(device: Device1, battery: Battery1 | undefined): readonly DetailRow[] {
    const cls = device.Class === undefined ? null : decodeClass(device.Class);
    const optional: readonly (readonly [term: string, value: string | null])[] = [
        [_("Class"), cls === null || device.Class === 0 ? null : classValue(cls)],
        [_("Appearance"), device.Appearance === undefined ? null : appearanceValue(device.Appearance)],
        [_("Vendor and product"), device.Modalias === undefined ? null : vendorValue(device.Modalias)],
        [_("Battery"), batteryValue(battery)],
        [
            _("Signal strength"),
            device.RSSI === undefined || device.RSSI === RSSI_UNAVAILABLE ? null : `${device.RSSI} dBm`,
        ],
        [_("Transmit power"), device.TxPower === undefined ? null : `${device.TxPower} dBm`],
    ];
    const rows: DetailRow[] = [
        { term: _("Address"), value: device.Address, monospace: true },
        { term: _("Address type"), value: _(ADDRESS_TYPE_LABELS[device.AddressType]) },
        { term: _("Type"), value: _(KIND_LABELS[deviceKind(device)]) },
    ];

    for (const [term, value] of optional) {
        if (value !== null) rows.push({ term, value });
    }

    return rows;
}

/**
 * Read a ConnectProfile or DisconnectProfile failure for what it says about that one service.
 *
 * @returns the outcome, or null when the failure is about the device or the system and the tiered alert owns it
 */
export function profileOutcome(method: ProfileMethod, ex: unknown): ProfileOutcome | null {
    const { name, message } = errorFields(ex);
    if (name === null) {
        return null;
    }

    if (method === "DisconnectProfile" && name === "org.bluez.Error.Failed" && message === ALREADY_DOWN_MESSAGE) {
        return { kind: "already-down" };
    }

    const replies = PROFILE_UNAVAILABLE_REPLIES[method];
    const unavailable = replies.some(([n, m]) => n === name && (m === null || m === message));
    if (!unavailable) {
        return null;
    }

    // describeError's "no service at all" wording is for Connect on the whole device; one service gets its own sentence.
    const answer = {
        sentence: _("This service is not available on this system."),
        tier: "nothing-to-do",
        detail: describeError(ex).detail,
    } as const;

    return { kind: "unavailable", answer };
}

/** Every service UUID the device advertises, in BlueZ's order, with the name the page shows. */
export function services(device: Pick<Device1, "UUIDs">): readonly Service[] {
    return (device.UUIDs ?? []).map((raw) => {
        const uuid = normalizeUuid(raw) ?? raw;

        return { uuid, name: serviceName(uuid) };
    });
}

/** Of the device's services, those the page offers Connect and Disconnect for: the ones BlueZ drives through ConnectProfile. */
export function profiles(offered: readonly Service[]): readonly Service[] {
    return offered.filter(({ uuid }) => {
        const number = baseRangeNumber(uuid);

        return number !== null && CONNECTABLE_NUMBERS.has(number);
    });
}

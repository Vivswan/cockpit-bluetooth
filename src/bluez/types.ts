// Shapes of the BlueZ D-Bus interfaces the page reads, as Cockpit's dbus-json3 bridge delivers them.
// Optional members exist only on some BlueZ versions or device kinds: PowerState 5.66, Roles 5.55,
// Bonded 5.65, WakeAllowed 5.55 on non-temporary devices, RSSI and TxPower only while discovery runs,
// Battery1.Percentage once the provider reported a reading. Presence, never a version check, says what the host supports.

import type cockpit from "cockpit";

/** A D-Bus object path BlueZ returned, such as /org/bluez/hci0/dev_00_11_22_33_44_01. */
export type ObjectPath = string & { readonly __brand: "ObjectPath" };

type AddressType = "public" | "random";

type PowerState = "on" | "off" | "off-enabling" | "on-disabling" | "off-blocked";

/** The org.bluez.Adapter1 properties. */
export interface Adapter1 {
    readonly Address: string;
    readonly AddressType?: AddressType;
    readonly Name: string;
    readonly Alias: string;
    readonly Class: number;
    readonly Powered: boolean;
    readonly PowerState?: PowerState;
    readonly Discoverable: boolean;
    readonly DiscoverableTimeout: number;
    readonly Pairable: boolean;
    readonly PairableTimeout: number;
    readonly Discovering: boolean;
    readonly UUIDs: readonly string[];
    readonly Modalias?: string;
    readonly Roles?: readonly string[];
    readonly ExperimentalFeatures?: readonly string[];
}

/** The org.bluez.Device1 properties. */
export interface Device1 {
    readonly Address: string;
    readonly AddressType: AddressType;
    readonly Name?: string;
    readonly Icon?: string;
    readonly Class?: number;
    readonly Appearance?: number;
    readonly UUIDs?: readonly string[];
    readonly Paired: boolean;
    readonly Bonded?: boolean;
    readonly Connected: boolean;
    readonly Trusted: boolean;
    readonly Blocked: boolean;
    readonly WakeAllowed?: boolean;
    readonly Alias: string;
    readonly Adapter: ObjectPath;
    readonly LegacyPairing: boolean;
    readonly Modalias?: string;
    readonly RSSI?: number;
    readonly TxPower?: number;
    readonly ManufacturerData?: Readonly<Record<string, cockpit.Variant>>;
    readonly ServiceData?: Readonly<Record<string, cockpit.Variant>>;
    readonly ServicesResolved: boolean;
}

/** The org.bluez.Battery1 properties, a second interface on a device path. */
export interface Battery1 {
    readonly Percentage?: number;
    readonly Source?: string;
}

/** The suffixes BlueZ 5.50 to 5.87 put after org.bluez.Error., as one list: the page maps each (errors.ts), the dev panel's fault rows offer each. */
export const BLUEZ_ERROR_SUFFIXES = [
    "AgentNotAvailable",
    "AlreadyConnected",
    "AlreadyExists",
    "AuthenticationCanceled",
    "AuthenticationFailed",
    "AuthenticationRejected",
    "AuthenticationTimeout",
    "BREDR.ProfileUnavailable",
    "Blocked",
    "Busy",
    "Canceled",
    "ConnectionAttemptFailed",
    "DoesNotExist",
    "Failed",
    "InProgress",
    "InvalidArguments",
    "NoSuchAdapter",
    "NotAuthorized",
    "NotAvailable",
    "NotConnected",
    "NotPermitted",
    "NotReady",
    "NotSupported",
    "Rejected",
    "Unsupported",
] as const;

export type BluezErrorSuffix = (typeof BLUEZ_ERROR_SUFFIXES)[number];

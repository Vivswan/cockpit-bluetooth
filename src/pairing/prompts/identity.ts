// Who a device and its adapter are, read once through org.freedesktop.DBus.Properties.GetAll when a prompt opens.
// A Cockpit D-Bus call keeps variants as {t, v}, so every property is unwrapped here and nowhere else.

import { shownName } from "../../bluez/decode/alias";

const DEVICE_IFACE = "org.bluez.Device1";
const ADAPTER_IFACE = "org.bluez.Adapter1";
const PROPERTIES_IFACE = "org.freedesktop.DBus.Properties";

/** The names a prompt shows, kept fixed while the user decides. */
export interface DeviceIdentity {
    readonly alias: string;
    readonly address: string;
    readonly adapterAlias: string;
    readonly adapterAddress: string;
}

/** A D-Bus method call as cockpit.dbus(...).call offers it: the reply's arguments, variants still boxed. */
export type DBusCall = (path: string, iface: string, method: string, args: readonly unknown[]) => Promise<unknown[]>;

/** The value inside a Cockpit variant ({t, v}); any other value as is. */
export function variantValue(value: unknown): unknown {
    if (typeof value === "object" && value !== null && "t" in value && "v" in value) {
        return (value as { readonly v: unknown }).v;
    }

    return value;
}

function text(properties: Record<string, unknown>, name: string): string {
    const value = variantValue(properties[name]);

    return typeof value === "string" ? value : "";
}

async function getAll(call: DBusCall, path: string, iface: string): Promise<Record<string, unknown>> {
    const [properties] = await call(path, PROPERTIES_IFACE, "GetAll", [iface]);
    const unboxed = variantValue(properties);

    return typeof unboxed === "object" && unboxed !== null ? (unboxed as Record<string, unknown>) : {};
}

/**
 * Read the device's alias and address and its adapter's alias and address.
 *
 * @returns the identity, the alias as the page shows it (a device BlueZ named by its address is called by the
 *   address with colons, as its row is); when the read fails, the object path stands in for the alias and the rest
 *   is empty
 */
export async function readIdentity(call: DBusCall, device: string): Promise<DeviceIdentity> {
    try {
        const deviceProps = await getAll(call, device, DEVICE_IFACE);
        const adapterPath = text(deviceProps, "Adapter");
        const adapterProps = adapterPath === "" ? {} : await getAll(call, adapterPath, ADAPTER_IFACE);
        const address = text(deviceProps, "Address");

        return {
            alias: shownName({ Alias: text(deviceProps, "Alias"), Address: address }) || device,
            address,
            adapterAlias: text(adapterProps, "Alias"),
            adapterAddress: text(adapterProps, "Address"),
        };
    } catch {
        return { alias: device, address: "", adapterAlias: "", adapterAddress: "" };
    }
}

// One system-bus client for org.bluez, shared by every component through useBluez().
// Writes go through org.freedesktop.DBus.Properties.Set, never proxy assignment: the proxies' setters
// swallow failures into console.log, and the page shows every failure at its control.

import cockpit from "cockpit";
import { useSyncExternalStore } from "react";
import { superuser } from "superuser";

import { errorFields } from "./errors";
import type { Adapter1, Battery1, Device1, ObjectPath } from "./types";

// cockpit.d.ts types watch(path) only, and leaves out the per-path proxies a DBusProxies collection carries.
declare module "cockpit" {
    interface DBusClient {
        watch(match: { path_namespace: string }): DeferredPromise<void>;
    }

    interface DBusProxies {
        readonly [path: string]: DBusProxy | undefined;
    }
}

const BUS_NAME = "org.bluez";
const ROOT_PATH = "/org/bluez";
// BlueZ's ObjectManager sits at the root, and the bridge calls GetManagedObjects on the exact namespace it is given.
const OBJECT_MANAGER_PATH = "/";
const PROPERTIES_IFACE = "org.freedesktop.DBus.Properties";
const PROPERTY_WRITE_TIMEOUT_MS = 15000;
const ACCESS_DENIED_NAME = "org.freedesktop.DBus.Error.AccessDenied";
const NO_SERVICE_NAMES: ReadonlySet<string> = new Set([
    "org.freedesktop.DBus.Error.ServiceUnknown",
    "org.freedesktop.DBus.Error.NameHasNoOwner",
]);
const EMPTY_SNAPSHOT: BluezSnapshot = {
    connection: { state: "opening" },
    adapters: new Map(),
    devices: new Map(),
    batteries: new Map(),
};

export const ADAPTER_IFACE = "org.bluez.Adapter1";
/** @public shared with the device views */
export const DEVICE_IFACE = "org.bluez.Device1";
/** @public shared with the device views */
export const BATTERY_IFACE = "org.bluez.Battery1";

let store: Store | null = null;

/**
 * Where the page stands with bluetoothd.
 *   opening   the first read of /org/bluez is in flight
 *   ready     objects stream in from this owner
 *   no-owner  nobody owns org.bluez: the service is stopped, or missing and not activatable
 *   denied    the bus refused the read; administrative access may help
 *   closed    the channel is gone for another reason, `error` says which
 */
export type Connection =
    | { readonly state: "opening" }
    | { readonly state: "ready"; readonly owner: string }
    | { readonly state: "no-owner" }
    | { readonly state: "denied"; readonly error: unknown }
    | { readonly state: "closed"; readonly error: unknown };

/** Everything the page reads from BlueZ, keyed by object path. */
interface BluezSnapshot {
    readonly connection: Connection;
    readonly adapters: ReadonlyMap<ObjectPath, Adapter1>;
    readonly devices: ReadonlyMap<ObjectPath, Device1>;
    readonly batteries: ReadonlyMap<ObjectPath, Battery1>;
}

/** The snapshot plus the three ways to act on it. */
export interface Bluez extends BluezSnapshot {
    /** Write one property through org.freedesktop.DBus.Properties.Set. */
    setProperty(path: ObjectPath, iface: string, name: string, variant: cockpit.Variant): Promise<void>;

    /** Call a method; `timeoutMs` is required because Cockpit never times a call out on its own. */
    call(
        path: ObjectPath,
        iface: string,
        method: string,
        args: readonly unknown[],
        timeoutMs: number,
    ): Promise<unknown[]>;

    /** Close the channel and open a fresh one: after the service starts, on a new owner, or when "Check again" is pressed. */
    reopen(): void;
}

interface Store {
    readonly subscribe: (listener: () => void) => () => void;
    readonly getSnapshot: () => BluezSnapshot;
    readonly setProperty: Bluez["setProperty"];
    readonly call: Bluez["call"];
    readonly reopen: Bluez["reopen"];
}

// Present at runtime on every proxy, absent from cockpit.d.ts.
interface ProxyInternals extends cockpit.DBusProxy {
    readonly path: string;
    readonly data: Readonly<Record<string, unknown>>;
}

function readProxy<T>(
    proxy: cockpit.DBusProxy,
    gone: ReadonlyMap<ObjectPath, ReadonlySet<string>>,
): readonly [ObjectPath, T] {
    // The one place raw proxy data becomes a typed BlueZ record; the bridge already unpacked the variants.
    const { path, data } = proxy as ProxyInternals;
    const record: Record<string, unknown> = { ...data };
    for (const name of gone.get(path as ObjectPath) ?? []) delete record[name];

    return [path as ObjectPath, record as T];
}

function trackInterface<T>(
    client: cockpit.DBusClient,
    iface: string,
    publish: (records: ReadonlyMap<ObjectPath, T>) => void,
): void {
    const proxies = client.proxies(iface, ROOT_PATH, { watch: false });
    const records = new Map<ObjectPath, T>();
    const gone = new Map<ObjectPath, Set<string>>();

    const refresh = (proxy: cockpit.DBusProxy): void => {
        const [path, record] = readProxy<T>(proxy, gone);
        records.set(path, record);
        publish(new Map(records));
    };

    // "added" is always followed by "changed" for the same proxy, so "changed" alone covers both.
    proxies.addEventListener("changed", (_event, proxy) => refresh(proxy));
    proxies.addEventListener("removed", (_event, proxy) => {
        const [path] = readProxy<T>(proxy, gone);
        records.delete(path);
        gone.delete(path);
        publish(new Map(records));
    });

    // BlueZ drops RSSI and TxPower after discovery by invalidating them. The bridge's Get for an absent property fails,
    // so Cockpit's cache keeps the old value; the raw signal says which names to forget until a change brings them back.
    client.subscribe(
        { interface: PROPERTIES_IFACE, member: "PropertiesChanged", path_namespace: ROOT_PATH, arg0: iface },
        (signalPath, _iface, _member, args) => {
            const path = signalPath as ObjectPath;
            const [, changed, invalidated] = args as [string, Record<string, unknown>, string[]];
            const before = gone.get(path);
            const names = new Set(before);
            for (const name of invalidated) names.add(name);
            for (const name of Object.keys(changed)) names.delete(name);

            // Ordinary changes reach the records through the proxy's own "changed" event; this refresh runs on any change
            // to the invalidation set, a name newly absent or one restored.
            if (names.size === (before?.size ?? 0) && [...names].every((name) => before?.has(name))) return;
            if (names.size === 0) {
                gone.delete(path);
            } else {
                gone.set(path, names);
            }

            const proxy = proxies[path];
            if (proxy !== undefined) refresh(proxy);
        },
    );
}

function connectionAfterClose(options: { problem?: string; message?: string }): Connection {
    const problem = options.problem ?? "disconnected";

    if (problem === "not-found") {
        return { state: "no-owner" };
    }

    if (problem === "access-denied") {
        return { state: "denied", error: { ...options, problem } };
    }

    return { state: "closed", error: { ...options, problem } };
}

function connectionAfterFailedRead(ex: unknown): Connection {
    const { name } = errorFields(ex);

    if (name === ACCESS_DENIED_NAME) {
        return { state: "denied", error: ex };
    }

    if (name !== null && NO_SERVICE_NAMES.has(name)) {
        return { state: "no-owner" };
    }

    return { state: "closed", error: ex };
}

function createStore(): Store {
    const listeners = new Set<() => void>();
    let snapshot = EMPTY_SNAPSHOT;
    let generation = 0;
    let client = open();

    function publish(patch: Partial<BluezSnapshot>): void {
        snapshot = { ...snapshot, ...patch };
        for (const listener of listeners) listener();
    }

    function open(): cockpit.DBusClient {
        const mine = ++generation;
        const next = cockpit.dbus(BUS_NAME, { bus: "system", superuser: "try" });
        let owner: string | null = null;
        let read = false;
        const live = (): boolean => mine === generation;

        // After the first read, a new owner means a restarted bluetoothd: the bridge never re-reads its objects, and
        // Cockpit's cache still holds the old daemon's, so only a fresh client sees the new daemon alone.
        next.addEventListener("owner", (_event, name: string | null) => {
            if (!live()) return;
            owner = name;
            if (!read) return;
            if (name === null) {
                publish({
                    connection: { state: "no-owner" },
                    adapters: new Map(),
                    devices: new Map(),
                    batteries: new Map(),
                });
            } else {
                reopen();
            }
        });
        next.addEventListener("close", (_event, options: { problem?: string; message?: string }) => {
            if (live()) publish({ connection: connectionAfterClose(options) });
        });

        trackInterface<Adapter1>(next, ADAPTER_IFACE, (adapters) => {
            if (live()) publish({ adapters });
        });
        trackInterface<Device1>(next, DEVICE_IFACE, (devices) => {
            if (live()) publish({ devices });
        });
        trackInterface<Battery1>(next, BATTERY_IFACE, (batteries) => {
            if (live()) publish({ batteries });
        });

        next.watch({ path_namespace: OBJECT_MANAGER_PATH }).then(
            () => {
                if (!live()) return;
                read = true;
                publish({ connection: owner === null ? { state: "no-owner" } : { state: "ready", owner } });
            },
            (ex: unknown) => {
                // A closed channel rejects the watch too; the close listener above owns that case.
                if (live() && errorFields(ex).problem === null) publish({ connection: connectionAfterFailedRead(ex) });
            },
        );

        return next;
    }

    function reopen(): void {
        const previous = client;
        publish(EMPTY_SNAPSHOT);
        client = open();
        previous.close();
    }

    superuser.addEventListener("reconnect", reopen);

    return {
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getSnapshot: () => snapshot,
        call: (path, iface, method, args, timeoutMs) =>
            client.call(path, iface, method, [...args], { timeout: timeoutMs }),
        setProperty: async (path, iface, name, variant) => {
            await client.call(path, PROPERTIES_IFACE, "Set", [iface, name, variant], {
                timeout: PROPERTY_WRITE_TIMEOUT_MS,
            });
        },
        reopen,
    };
}

/** The shared BlueZ client as React state; the channel opens on the first call. */
export function useBluez(): Bluez {
    store ??= createStore();
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

    return { ...snapshot, setProperty: store.setProperty, call: store.call, reopen: store.reopen };
}

/** The shared BlueZ store for code that lives outside React, such as the scan store; the channel opens on the first call. */
export function bluezStore(): Pick<Store, "subscribe" | "getSnapshot"> {
    store ??= createStore();
    return store;
}

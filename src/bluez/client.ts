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
const BUS_DAEMON_NAME = "org.freedesktop.DBus";
const BUS_DAEMON_PATH = "/org/freedesktop/DBus";
const ROOT_PATH = "/org/bluez";
// BlueZ's ObjectManager sits at the root, and the bridge calls GetManagedObjects on the exact namespace it is given.
const OBJECT_MANAGER_PATH = "/";
const PROPERTIES_IFACE = "org.freedesktop.DBus.Properties";
const PROPERTY_WRITE_TIMEOUT_MS = 15000;
const ACCESS_DENIED_NAME = "org.freedesktop.DBus.Error.AccessDenied";
const NO_OWNER_NAME = "org.freedesktop.DBus.Error.NameHasNoOwner";
// The seed waits this long for the bus daemon; a silent bus is a dead stream, which Check again restarts.
const SEED_TIMEOUT_MS = 30000;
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

/** The connection states a read or a close can end in; the store supplies "opening" and "ready" itself. */
type ReadFailure = Exclude<Connection, { state: "opening" | "ready" }>;

function connectionAfterClose(options: { problem?: string; message?: string }): ReadFailure {
    const problem = options.problem ?? "disconnected";

    if (problem === "not-found") {
        return { state: "no-owner" };
    }

    if (problem === "access-denied") {
        return { state: "denied", error: { ...options, problem } };
    }

    return { state: "closed", error: { ...options, problem } };
}

function connectionAfterFailedRead(ex: unknown): ReadFailure {
    const { name } = errorFields(ex);

    if (name === ACCESS_DENIED_NAME) {
        return { state: "denied", error: ex };
    }

    if (name !== null && NO_SERVICE_NAMES.has(name)) {
        return { state: "no-owner" };
    }

    return { state: "closed", error: ex };
}

/** How a client generation's first read ended: the objects read, or the connection state that stopped it. */
type ClientResult = "read" | ReadFailure;

/** What one client generation needs of the store. */
interface ClientHost {
    /** The next generation number; the earlier generations' callbacks are ignored from then on. */
    readonly nextGeneration: () => number;
    readonly isCurrent: (generation: number) => boolean;
    /** Objects read or changed; published while the generation's daemon owns the name, dropped otherwise. */
    readonly publishData: (patch: Partial<BluezSnapshot>) => void;
    /** The generation's first read ended, or its channel closed. */
    readonly settled: (generation: number, result: ClientResult) => void;
}

/**
 * One client generation: a named channel to org.bluez and its first read. The ownership stream says who owns the
 * name; the channel's own owner events decide nothing here (the bridge still needs them for its cache). Once the
 * channel closed, or its read ended in a connection failure, the generation is retired: every later callback of it is
 * ignored, the proxies' included.
 */
function openClient(host: ClientHost): cockpit.DBusClient {
    const mine = host.nextGeneration();
    const next = cockpit.dbus(BUS_NAME, { bus: "system", superuser: "try" });
    let gone = false;
    const live = (): boolean => host.isCurrent(mine) && !gone;

    next.addEventListener("close", (_event, options: { problem?: string; message?: string }) => {
        if (!live()) return;
        gone = true;
        host.settled(mine, connectionAfterClose(options));
    });

    trackInterface<Adapter1>(next, ADAPTER_IFACE, (adapters) => {
        if (live()) host.publishData({ adapters });
    });
    trackInterface<Device1>(next, DEVICE_IFACE, (devices) => {
        if (live()) host.publishData({ devices });
    });
    trackInterface<Battery1>(next, BATTERY_IFACE, (batteries) => {
        if (live()) host.publishData({ batteries });
    });

    next.watch({ path_namespace: OBJECT_MANAGER_PATH }).then(
        () => {
            if (live()) host.settled(mine, "read");
        },
        (ex: unknown) => {
            // A closed channel rejects the watch too; the close listener above owns that case.
            if (!live() || errorFields(ex).problem !== null) return;
            const failure = connectionAfterFailedRead(ex);
            if (failure.state !== "no-owner") gone = true;
            host.settled(mine, failure);
        },
    );

    return next;
}

/** What the ownership stream tells its store. */
interface OwnershipEvents {
    /** The seed answered: the data client may open under its generation. */
    readonly seeded: () => void;
    /** A signal after the seed moved the owner or the generation. */
    readonly moved: () => void;
    /** The stream is dead, and this is the connection state the page shows for it. */
    readonly failed: (connection: ReadFailure) => void;
}

/**
 * Who owns org.bluez, from one channel to the bus daemon (named for it: the bridge sends a nameless channel's calls
 * nowhere), whose replies and signals arrive in order: GetNameOwner seeds it, every NameOwnerChanged after the reply
 * moves it, `generation` counting the acquisitions. A seed refused, silent past its bound, or a closed channel is a
 * dead stream, which Check again restarts.
 */
class Ownership {
    owner: string | null = null;
    generation = 0;
    state: "seeding" | "seeded" | "failed" | "closed" = "seeding";
    private readonly bus: cockpit.DBusClient;

    constructor(private readonly on: OwnershipEvents) {
        this.bus = cockpit.dbus(BUS_DAEMON_NAME, { bus: "system" });
        this.bus.subscribe(
            { interface: BUS_DAEMON_NAME, member: "NameOwnerChanged", path: BUS_DAEMON_PATH, arg0: BUS_NAME },
            (_path, _iface, _member, args) => {
                if (this.state !== "seeded") return;
                const [, , newOwner] = args as [string, string, string];
                this.owner = newOwner === "" ? null : newOwner;
                if (this.owner !== null) this.generation += 1;
                this.on.moved();
            },
        );
        // The bridge closes a named channel with not-found once its owner tracking ends with no owner (GetNameOwner
        // failed, a denial included, and activation did not help); for the daemon's name that means the stream died,
        // never that BlueZ is unowned, so the close keeps its error.
        this.bus.addEventListener("close", (_event, options: { problem?: string; message?: string }) => {
            if (this.state === "closed") return;
            this.state = "failed";
            const problem = options.problem ?? "disconnected";
            const error = { ...options, problem };
            this.on.failed(problem === "access-denied" ? { state: "denied", error } : { state: "closed", error });
        });
        this.bus
            .call(BUS_DAEMON_PATH, BUS_DAEMON_NAME, "GetNameOwner", [BUS_NAME], { type: "s", timeout: SEED_TIMEOUT_MS })
            .then(
                (reply) => this.seed((reply as [string])[0]),
                (ex: unknown) => {
                    if (this.state !== "seeding") return;
                    if (errorFields(ex).name === NO_OWNER_NAME) {
                        this.seed(null);
                    } else {
                        this.state = "failed";
                        this.on.failed(connectionAfterFailedRead(ex));
                    }
                },
            );
    }

    private seed(owner: string | null): void {
        if (this.state !== "seeding") return;
        this.state = "seeded";
        this.owner = owner;
        this.on.seeded();
    }

    /** Replaced by a fresh stream: nothing of this one is heard again. */
    close(): void {
        this.state = "closed";
        this.bus.close();
    }
}

/** The data client: the ownership generation it was opened under, and how its read ended. */
interface LiveClient {
    readonly ownershipGeneration: number;
    result: ClientResult | null;
}

/**
 * A store of its own, with a client of its own: the page shares one through bluezStore(); a test runs a fresh sequence
 * on one of these.
 */
export function createStore(): Store {
    const listeners = new Set<() => void>();
    let snapshot = EMPTY_SNAPSHOT;
    let generation = 0;
    let ownership = follow();
    let live: LiveClient | null = null;
    let client: cockpit.DBusClient | null = null;
    const host: ClientHost = {
        nextGeneration: () => ++generation,
        isCurrent: (mine) => mine === generation,
        publishData(patch) {
            if (ownership.state === "seeded" && ownership.owner !== null && generationMatches()) publish(patch);
        },
        settled(mine, result) {
            if (mine !== generation || live === null) return;
            live.result = result;
            reconcile();
        },
    };

    function follow(): Ownership {
        return new Ownership({
            seeded: openData,
            moved: reconcile,
            failed: (connection) => publish({ connection }),
        });
    }

    function generationMatches(): boolean {
        return live !== null && live.ownershipGeneration === ownership.generation;
    }

    /** A data client under the stream's current generation; the one before it, if any, is closed. */
    function openData(): void {
        const previous = client;
        publish(EMPTY_SNAPSHOT);
        live = { ownershipGeneration: ownership.generation, result: null };
        client = openClient(host);
        previous?.close();
        reconcile();
    }

    // After every move of the stream and every result of the data client: nobody owns the name, and the page says
    // so, whatever the client read; somebody does under another generation, and a fresh client reads that daemon
    // (the bridge never re-reads a channel's objects, so a restart needs a fresh channel); else the client's result
    // stands, a close for another reason included, until the stream moves again.
    function reconcile(): void {
        if (ownership.state !== "seeded" || live === null) return;
        if (ownership.owner === null) {
            publish({
                connection: { state: "no-owner" },
                adapters: new Map(),
                devices: new Map(),
                batteries: new Map(),
            });
        } else if (!generationMatches()) {
            openData();
        } else if (live.result !== null) {
            publish({ connection: live.result === "read" ? { state: "ready", owner: ownership.owner } : live.result });
        }
    }

    function publish(patch: Partial<BluezSnapshot>): void {
        snapshot = { ...snapshot, ...patch };
        for (const listener of listeners) listener();
    }

    /** Check again, and the superuser reconnect: a fresh stream, then a fresh data client once it answered. */
    function restart(): void {
        ownership.close();
        client?.close();
        client = null;
        live = null;
        publish(EMPTY_SNAPSHOT);
        ownership = follow();
    }

    /** The data client, for a call; none is open before the stream answered or while a restart runs. */
    function data(): cockpit.DBusClient {
        if (client === null) throw new Error("the BlueZ client is not open");
        return client;
    }

    superuser.addEventListener("reconnect", restart);

    return {
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getSnapshot: () => snapshot,
        call: async (path, iface, method, args, timeoutMs) =>
            data().call(path, iface, method, [...args], { timeout: timeoutMs }),
        setProperty: async (path, iface, name, variant) => {
            await data().call(path, PROPERTIES_IFACE, "Set", [iface, name, variant], {
                timeout: PROPERTY_WRITE_TIMEOUT_MS,
            });
        },
        reopen: restart,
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

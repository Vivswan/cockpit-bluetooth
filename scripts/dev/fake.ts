// The fake world inside the container: which of the table's methods the running fake offers, read once at start
// from busctl's introspection of every object the table names, and the calls the live rows make.
import { basename } from "cockpit-path";

import { type Inventory, inventoryOf } from "../../test/harness/busctl";
import { type BusctlCall, type Fill, type Row, fillCall, needsOf } from "./controls";
import { type Outcome, runDetached } from "./util";

const BLUEZ = "org.bluez";
const OBJECT_MANAGER = "org.freedesktop.DBus.ObjectManager";
const DEVICE = "org.bluez.Device1";
const ADAPTER = "org.bluez.Adapter1";
const MANAGER = "/org/bluez";
const BLUEZ_MOCK = "org.bluez.Mock";

/** A row as the panel shows it: the table's row, and why it is disabled when it is. */
export interface Control extends Row {
    readonly disabled?: string;
}

/** A device the fake has now. */
export interface Device {
    readonly path: string;
    readonly alias: string;
}

/** Runs a command inside the harness container, tracked by the session, which ends it at its deadline. */
export type Exec = (argv: readonly string[]) => Promise<Outcome>;

/**
 * The panel's commands inside the session's current container, by the ID `idOf` gives at the press (a press with no
 * container there fails as such). The raw exit status is for the log line.
 */
export function execIn(engine: string, idOf: () => string | undefined): (argv: readonly string[], signal: AbortSignal) => Promise<Outcome> {
    return (argv, signal) => {
        const id = idOf();
        if (id === undefined) {
            return Promise.reject(new Error("no container is there to run it in"));
        }

        return runDetached([engine, "exec", id, ...argv], signal);
    };
}

/** A command's name for the session's ledger: busctl's verb with the member it calls or emits, or its first argument; another command whole. */
export function commandName(argv: readonly string[]): string {
    if (argv[0] !== "busctl") {
        return argv.join(" ");
    }

    const dashes = argv.indexOf("--");
    const verbAt = dashes >= 0 ? dashes + 1 : argv.findIndex((word, at) => at > 0 && !word.startsWith("-"));
    const rest = argv.slice(verbAt);
    switch (rest[0]) {
        case "call":
            // call <bus> <path> <iface> <member>
            return `call ${rest[3]}.${rest[4]}`;
        case "emit":
            // emit <path> <iface> <signal>
            return `emit ${rest[2]}.${rest[3]}`;
        default:
            return rest.slice(0, 2).join(" ");
    }
}

/**
 * The names on the system bus: the ones owned now (`acquired`), or the ones the bus would start a service for
 * (`activatable`, from its service directories as last read); one `busctl list` table either way.
 *
 * @throws {Error} busctl failed
 */
export async function namesOnBus(exec: Exec, names: "acquired" | "activatable"): Promise<Set<string>> {
    const result = await exec(["busctl", "--system", "--json=short", "list", `--${names}`, "--no-legend"]);
    if (result.status !== 0) {
        throw new Error(`busctl list failed: ${result.stderr}`);
    }

    const owners = JSON.parse(result.stdout) as readonly { readonly name: string }[];

    return new Set(owners.map((owner) => owner.name));
}

/**
 * The `iface.method` members an object offers, from busctl's introspect table: a row of type `interface` names
 * the interface, and the `.Name method` rows under it name its methods.
 */
export function membersOf(table: string): Set<string> {
    const members = new Set<string>();
    let iface = "";

    for (const line of table.split("\n")) {
        const [name, type] = line.trim().split(/\s+/);

        if (type === "interface") {
            iface = name;
        } else if (type === "method" && name.startsWith(".")) {
            members.add(`${iface}${name}`);
        }
    }

    return members;
}

/**
 * Introspects every object the rows name, once; an object of a bus name nobody owns offers nothing.
 *
 * @throws {Error} busctl's error on an object whose bus name is owned
 */
export async function offeredMethods(exec: Exec, rows: readonly Row[]): Promise<Map<string, Set<string>>> {
    const names = await namesOnBus(exec, "acquired");
    const offers = new Map<string, Set<string>>();
    const objects = new Set(rows.flatMap(needsOf).map((need) => `${need.bus} ${need.path}`));

    for (const object of objects) {
        const [bus, path] = object.split(" ");
        if (!names.has(bus)) {
            offers.set(object, new Set());
            continue;
        }

        const result = await exec(["busctl", "--system", "introspect", bus, path]);
        if (result.status !== 0) {
            throw new Error(`busctl introspect ${bus} ${path} failed: ${result.stderr}`);
        }

        offers.set(object, membersOf(result.stdout));
    }

    return offers;
}

/** The rows, with every one the running fake cannot serve disabled, naming the first method it lacks. */
export function controlsOffered(rows: readonly Row[], offers: ReadonlyMap<string, Set<string>>): Control[] {
    return rows.map((row) => {
        const missing = needsOf(row).find((need) => !offers.get(`${need.bus} ${need.path}`)?.has(need.member));
        if (missing === undefined) {
            return row;
        }

        return { ...row, disabled: `needs ${missing.member} on ${missing.path} of ${missing.bus}: not in this tree's fake` };
    });
}

/**
 * The busctl argv of a call with its placeholders filled. `--` ends busctl's options, so a negative number (an
 * RSSI) is an argument; a call without arguments passes no signature.
 */
export function busctlArgv(call: BusctlCall, fill: Fill): string[] {
    const filled = fillCall(call, fill);
    const argv = ["busctl", "--system", "--", "call", filled.bus, filled.path, filled.iface, filled.method];
    if (filled.signature !== "") {
        argv.push(filled.signature, ...filled.args);
    }

    return argv;
}

/** The fake's object inventory; none (undefined) while org.bluez is off the bus, which is not the same as an empty one. */
export async function inventory(exec: Exec): Promise<Inventory | undefined> {
    const names = await namesOnBus(exec, "acquired");
    if (!names.has(BLUEZ)) {
        return undefined;
    }

    const result = await exec(["busctl", "--system", "--json=short", "call", BLUEZ, "/", OBJECT_MANAGER, "GetManagedObjects"]);
    if (result.status !== 0) {
        throw new Error(`GetManagedObjects failed: ${result.stderr}`);
    }

    return inventoryOf(result.stdout);
}

/** The devices in an inventory, by path, the alias as the page shows it. */
export function devicesIn(objects: Inventory): Device[] {
    const devices: Device[] = [];
    for (const [path, interfaces] of Object.entries(objects)) {
        const device = interfaces[DEVICE];

        if (device !== undefined) {
            devices.push({ path, alias: String(device.Alias?.data ?? device.Name?.data ?? basename(path)) });
        }
    }

    return devices.sort((a, b) => a.path.localeCompare(b.path));
}

/** The fake's default agent: none registered, one by its path, or unavailable: no inventory to read it from (no container runs, org.bluez is off the bus) or no property in it. */
export type DefaultAgent = { readonly kind: "none" } | { readonly kind: "agent"; readonly path: string } | { readonly kind: "unavailable" };

/** The default agent in the fake's inventory: 20_pairing.py's DefaultAgent on /org/bluez, "" while none is registered; a read that found no such string is unavailable. */
export function defaultAgentIn(objects: Inventory | undefined): DefaultAgent {
    const data = objects?.[MANAGER]?.[BLUEZ_MOCK]?.DefaultAgent?.data;
    if (typeof data !== "string") {
        return { kind: "unavailable" };
    }

    return data === "" ? { kind: "none" } : { kind: "agent", path: data };
}

/** The adapters in an inventory, by name (hci0, hci1), in order. */
export function adaptersIn(objects: Inventory): string[] {
    return Object.entries(objects)
        .filter(([, interfaces]) => interfaces[ADAPTER] !== undefined)
        .map(([path]) => basename(path))
        .sort();
}

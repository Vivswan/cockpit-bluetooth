// The adapter's rfkill switch, read from sysfs; `rfkill unblock` lifting a software block is the one write here.
//   /sys/class/bluetooth/<hci>/rfkill<N>/{soft,hard}   N is the rfkill index

import cockpit from "cockpit";
import { basename } from "cockpit-path";
import { dequal } from "dequal/lite";
import { useCallback, useEffect, useState } from "react";

import type { ObjectPath } from "../bluez/types";

const BLUETOOTH_CLASS_DIR = "/sys/class/bluetooth";
const RFKILL_ENTRY = /^rfkill(\d+)$/;
const RECHECK_MS = 3000;

/**
 * The switch behind one adapter.
 *   no-switch     no switch reading: no rfkill entry under the adapter, or its attributes could not be read
 *   on            neither block bit is set
 *   soft-blocked  software block only; `rfkill unblock` lifts it
 *   hard-blocked  a hardware switch; `soft` says whether a software block sits under it
 */
export type RadioState =
    | { readonly kind: "no-switch" }
    | { readonly kind: "on"; readonly index: number }
    | { readonly kind: "soft-blocked"; readonly index: number }
    | { readonly kind: "hard-blocked"; readonly index: number; readonly soft: boolean };

/** The one state `rfkill unblock` lifts; a hard block is a hardware switch no command clears, so the type excludes it. */
export type SoftBlocked = Extract<RadioState, { kind: "soft-blocked" }>;

/** The radio state plus a way to read it again after the user changed a switch. */
export interface RadioReading {
    /** Null while unread, when there is no adapter, or when the last reading belongs to another adapter. */
    readonly radio: RadioState | null;

    readonly reload: () => void;
}

/** Where a watch's readings and its moments to read come from; a test stands in for the page's sysfs, timer and view. */
export interface RadioSource {
    read(adapter: ObjectPath): Promise<RadioState>;

    /** Run `task` every `ms` until the returned function is called. */
    every(ms: number, task: () => void): () => void;

    /** Run `task` each time the page comes back into view until the returned function is called. */
    onVisible(task: () => void): () => void;
}

interface AdapterReading {
    readonly adapter: ObjectPath;
    readonly state: RadioState;
}

/** Turn the `soft` and `hard` attribute texts of rfkill entry `index` into a radio state. */
export function radioState(index: number, soft: string, hard: string): RadioState {
    const softBlocked = soft.trim() === "1";

    if (hard.trim() === "1") {
        return { kind: "hard-blocked", index, soft: softBlocked };
    }

    return softBlocked ? { kind: "soft-blocked", index } : { kind: "on", index };
}

// fslist1 lists a directory on every bridge Cockpit 314 ships; the fsinfo channel behind pkg/lib/cockpit/fsinfo.ts
// is missing from 314's optional C bridge, which Cockpit 319 dropped.
function listDirectory(path: string): Promise<string[]> {
    return new Promise((resolve, reject) => {
        const channel = cockpit.channel({ payload: "fslist1", path, watch: false });
        const names: string[] = [];

        channel.addEventListener("message", (_event, data) => {
            const entry = JSON.parse(data) as { event: string; path: string };
            if (entry.event === "present") names.push(entry.path);
        });
        channel.addEventListener("close", (_event, options) => {
            if (typeof options.problem === "string") {
                reject(options);
            } else {
                resolve(names);
            }
        });
    });
}

/** Read the radio state of an adapter's rfkill switch; an entry missing either attribute is no switch reading. */
async function readRadioState(adapter: ObjectPath): Promise<RadioState> {
    const deviceDir = `${BLUETOOTH_CLASS_DIR}/${basename(adapter)}`;
    const entries = await listDirectory(deviceDir);
    const match = entries.map((name) => RFKILL_ENTRY.exec(name)).find((found) => found !== null);

    if (match === undefined) {
        return { kind: "no-switch" };
    }

    const [soft, hard] = await Promise.all([
        cockpit.file(`${deviceDir}/${match[0]}/soft`).read(),
        cockpit.file(`${deviceDir}/${match[0]}/hard`).read(),
    ]);
    if (soft === null || hard === null) {
        return { kind: "no-switch" };
    }

    return radioState(Number(match[1]), soft, hard);
}

/** The page's source: sysfs through the bridge, the window's timer, and Cockpit's view of the frame's visibility. */
const PAGE_SOURCE: RadioSource = {
    read: readRadioState,
    every: (ms, task) => {
        const timer = setInterval(task, ms);
        return () => clearInterval(timer);
    },
    // cockpit.hidden folds the shell's hint in: the frame counts as hidden while the shell shows another page too.
    onVisible: (task) => {
        const update = () => {
            if (!cockpit.hidden) task();
        };
        cockpit.addEventListener("visibilitychange", update);
        return () => cockpit.removeEventListener("visibilitychange", update);
    },
};

/**
 * Lift a software block with `rfkill unblock`. bluetoothd reads the rfkill event and powers the adapter back on by
 * itself (BlueZ src/rfkill.c), so Powered is left alone here.
 *
 * @param radio - the soft-blocked switch, whose index names the rfkill entry
 * @returns resolves once rfkill exited 0; rejects with Cockpit's access-denied problem while administrative access is off
 */
export async function unblockRadio(radio: SoftBlocked): Promise<void> {
    await cockpit.spawn(["rfkill", "unblock", String(radio.index)], { superuser: "require", err: "message" });
}

/**
 * Read the switch of `adapter` and hand each newest completed reading to `publish`. When the switch is read:
 *   the watch starts (the adapter changed, Powered flipped, Check again)   once
 *   the page comes back into view                                           once
 *   `powered` is false, whatever turned the adapter off                     every RECHECK_MS until the watch ends
 *   `powered` is true                                                       never on a timer
 * A flip while the adapter is already off is seen by reading again, since neither push mechanism serves:
 *   inotify        rfkill's sysfs attributes are never notified, so a file watch never fires
 *   rfkill event   reads /dev/rfkill, which a container or a locked-down host lacks
 * A powered adapter needs no timer: the kernel powers a blocked adapter off and bluetoothd reports the Powered change,
 * and that flip starts a new watch.
 *
 * @returns ends the watch: its timer, its visibility listener, and the publish of a read still in flight
 */
export function watchRadio(
    adapter: ObjectPath,
    powered: boolean,
    publish: (state: RadioState) => void,
    source: RadioSource = PAGE_SOURCE,
): () => void {
    // Only the newest read publishes: an older one still in flight may carry a state the switch has left since. The
    // timer issues no read while any is open: a read slower than the interval would otherwise be retired by its
    // successor before it completes, every time.
    let newest = 0;
    const open = new Set<number>();

    const complete = (ticket: number, state: RadioState): void => {
        open.delete(ticket);
        if (ticket === newest) publish(state);
    };
    const read = (): void => {
        newest += 1;
        const ticket = newest;
        open.add(ticket);
        source.read(adapter).then(
            (state) => complete(ticket, state),
            // An unreadable sysfs (a container, a locked-down host) reads as no switch: the page then trusts BlueZ alone.
            () => complete(ticket, { kind: "no-switch" }),
        );
    };
    const tick = (): void => {
        if (open.size === 0) read();
    };

    read();
    const stops = [source.onVisible(read)];
    if (!powered) stops.push(source.every(RECHECK_MS, tick));

    return () => {
        // Nothing is the newest once the watch ended, so a completion still in flight is dropped.
        newest = 0;
        for (const stop of stops) stop();
    };
}

/**
 * The reading to hold: the one held when `next` says the same, so React bails out of the update. The watch publishes
 * every newest completed reading, a timer's repeat and a Check again included, and this one place keeps the banner
 * from flickering on them.
 */
function holdReading(previous: AdapterReading | null, next: AdapterReading): AdapterReading {
    return previous !== null && dequal(previous, next) ? previous : next;
}

/**
 * The radio state of one adapter as React state, watched for as long as the adapter is selected.
 *
 * @param adapter - the selected adapter, or null when there is none
 * @param powered - the adapter's Powered property; a flip is the moment a block may have appeared or gone
 */
export function useRadioState(adapter: ObjectPath | null, powered: boolean): RadioReading {
    const [reading, setReading] = useState<AdapterReading | null>(null);
    const [tick, setTick] = useState(0);
    const reload = useCallback(() => setTick((count) => count + 1), []);

    useEffect(() => {
        if (adapter === null) return;

        return watchRadio(adapter, powered, (state) =>
            setReading((previous) => holdReading(previous, { adapter, state })),
        );
    }, [adapter, powered, tick]);

    // A reading belongs to the adapter it was read for; another adapter starts unread.
    const radio = reading !== null && reading.adapter === adapter ? reading.state : null;

    return { radio, reload };
}

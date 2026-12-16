// The adapter's rfkill switch, read from sysfs; `rfkill unblock` lifting a software block is the one write here.
//   /sys/class/bluetooth/<hci>/rfkill<N>/{soft,hard}   N is the rfkill index

import cockpit from "cockpit";
import { basename } from "cockpit-path";
import { useCallback, useEffect, useState } from "react";

import type { ObjectPath } from "../bluez/types";

const BLUETOOTH_CLASS_DIR = "/sys/class/bluetooth";
const RFKILL_ENTRY = /^rfkill(\d+)$/;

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
 * The radio state of one adapter as React state, read again whenever the adapter or its power changes.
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

        let current = true;
        readRadioState(adapter).then(
            (state) => {
                if (current) setReading({ adapter, state });
            },
            // An unreadable sysfs (a container, a locked-down host) reads as no switch: the page then trusts BlueZ alone.
            () => {
                if (current) setReading({ adapter, state: { kind: "no-switch" } });
            },
        );

        return () => {
            current = false;
        };
    }, [adapter, powered, tick]);

    // A reading belongs to the adapter it was read for; another adapter starts unread.
    const radio = reading !== null && reading.adapter === adapter ? reading.state : null;

    return { radio, reload };
}

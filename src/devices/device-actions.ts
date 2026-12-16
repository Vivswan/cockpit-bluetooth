// The rows' actions, kept by device path above the rows: a row comes and goes with the filter and the sort, an
// action in flight does not. An attempt is kept whole, label and task, so Try again repeats exactly what failed,
// whatever the device shows by then. Whether the device still exists is read from the BlueZ store at the moment the
// attempt runs, never from a render, and an attempt dies with the list it was offered in: a dialog outlives its row,
// and the list, and a device or a list that is gone gets no call.

import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import { bluezStore } from "../bluez/client";
import { describeError, type ErrorDescription } from "../bluez/errors";
import type { ObjectPath } from "../bluez/types";

/** What a row attempted on a device: the words for the alert and the call to make. */
export interface Attempt {
    readonly label: string;
    readonly task: () => Promise<unknown>;
}

export type DeviceActionState =
    | { readonly kind: "idle" }
    | { readonly kind: "busy"; readonly attempt: Attempt }
    | { readonly kind: "failed"; readonly attempt: Attempt; readonly error: ErrorDescription };

type Pending = Exclude<DeviceActionState, { kind: "idle" }>;

/** Every device with an action under way or failed; an idle device has no entry. */
export type ActionMap = ReadonlyMap<ObjectPath, Pending>;

export type ActionEvent =
    | { readonly type: "started"; readonly path: ObjectPath; readonly attempt: Attempt }
    | {
          readonly type: "settled";
          readonly path: ObjectPath;
          readonly attempt: Attempt;
          readonly error: ErrorDescription | null;
      }
    | { readonly type: "dismissed"; readonly path: ObjectPath }
    | { readonly type: "listed"; readonly paths: ReadonlySet<ObjectPath> };

const IDLE: DeviceActionState = { kind: "idle" };
export const NO_ACTIONS: ActionMap = new Map();

function withEntry(map: ActionMap, path: ObjectPath, entry: Pending | null): ActionMap {
    const next = new Map(map);
    if (entry === null) next.delete(path);
    else next.set(path, entry);
    return next;
}

/** Advance the map; an event that changes nothing returns `map` itself. */
export function applyAction(map: ActionMap, event: ActionEvent): ActionMap {
    switch (event.type) {
        case "started":
            return withEntry(map, event.path, { kind: "busy", attempt: event.attempt });
        case "settled": {
            // only the attempt that is still the device's current one settles it; a newer one has taken over
            const current = map.get(event.path);
            if (current?.kind !== "busy" || current.attempt !== event.attempt) return map;
            if (event.error === null) return withEntry(map, event.path, null);
            return withEntry(map, event.path, { kind: "failed", attempt: event.attempt, error: event.error });
        }
        case "dismissed":
            return map.get(event.path)?.kind === "failed" ? withEntry(map, event.path, null) : map;
        case "listed": {
            // the devices BlueZ lists now; the ones that went take their entries with them
            const gone = [...map.keys()].filter((path) => !event.paths.has(path));
            if (gone.length === 0) return map;
            const next = new Map(map);
            for (const path of gone) next.delete(path);
            return next;
        }
    }
}

/** What the runner needs of the BlueZ store: the devices it lists at the moment of asking. */
interface DeviceSource {
    getSnapshot(): { readonly devices: ReadonlyMap<ObjectPath, unknown> };
}

type Run = (path: ObjectPath, attempt: Attempt) => Promise<void>;

/**
 * The runner of a list's attempts. An attempt runs only while the list lives (`alive`) and only for a device the
 * store lists at that moment, both read when the attempt runs and not when it was offered: a dialog can outlive
 * its row and its list. Otherwise no call goes out and no event is dispatched.
 */
export function makeRun(store: DeviceSource, dispatch: (event: ActionEvent) => void, alive: () => boolean): Run {
    return async (path, attempt) => {
        if (!alive() || !store.getSnapshot().devices.has(path)) return;
        dispatch({ type: "started", path, attempt });
        let error: ErrorDescription | null = null;
        try {
            await attempt.task();
        } catch (ex) {
            error = describeError(ex);
        }
        dispatch({ type: "settled", path, attempt, error });
    };
}

export interface DeviceActions {
    readonly state: (path: ObjectPath) => DeviceActionState;
    /** Run the attempt for the device, if the list lives and BlueZ lists the device; a failure stays until retried or dismissed. */
    readonly run: Run;
    /** Repeat the device's failed attempt, exactly as it was. */
    readonly retry: (path: ObjectPath) => void;
    readonly dismiss: (path: ObjectPath) => void;
}

/**
 * The action state of every device of the list, for the list's life.
 *
 * @param devices - the devices as rendered; an entry whose device is gone goes with it
 */
export function useDeviceActions(devices: ReadonlyMap<ObjectPath, unknown>): DeviceActions {
    const [map, dispatch] = useReducer(applyAction, NO_ACTIONS);
    // the list's lifetime, as the effects see it: an attempt offered by a list that has since unmounted runs nothing
    const alive = useRef(false);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    useEffect(() => {
        dispatch({ type: "listed", paths: new Set(devices.keys()) });
    }, [devices]);

    const run = useMemo(() => makeRun(bluezStore(), dispatch, () => alive.current), []);
    const retry = useCallback(
        (path: ObjectPath): void => {
            const current = map.get(path);
            if (current?.kind === "failed") void run(path, current.attempt);
        },
        [map, run],
    );
    const dismiss = useCallback((path: ObjectPath): void => dispatch({ type: "dismissed", path }), []);
    const state = useCallback((path: ObjectPath): DeviceActionState => map.get(path) ?? IDLE, [map]);

    return { state, run, retry, dismiss };
}

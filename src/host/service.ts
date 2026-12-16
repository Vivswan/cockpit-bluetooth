// bluetooth.service as systemd reports it, through Cockpit's service proxy (LoadUnit, then StartUnit tracked by JobRemoved).

import cockpit from "cockpit";
import { useObject } from "hooks";
import { useCallback, useState, useSyncExternalStore } from "react";
import { proxy as systemdService } from "service";

const UNIT_NAME = "bluetooth.service";
const LOGS_LOCATION = `/system/logs/#/?prio=debug&service=${UNIT_NAME}`;

type ActiveState = "stopped" | "starting" | "running" | "stopping" | "failed";

/**
 * The unit as the page reads it.
 *   loading      systemd has not answered yet
 *   unreachable  LoadUnit itself failed, so nothing is known about the unit
 *   missing      systemd confirmed there is no such unit: BlueZ is not installed
 *   masked       present but masked; StartUnit would fail with UnitMasked
 *   broken       LoadState error or bad-setting; systemd refuses to start it
 *   present      loaded, with its active state
 */
export type UnitStatus =
    | { readonly kind: "loading" }
    | { readonly kind: "unreachable" }
    | { readonly kind: "missing" }
    | { readonly kind: "masked" }
    | { readonly kind: "broken" }
    | { readonly kind: "present"; readonly active: ActiveState };

/** The unit, the one action the page takes on it (start), and a way to ask again. */
export interface BluetoothService {
    readonly unit: UnitStatus;
    readonly start: () => Promise<void>;
    /** Ask systemd again after a failed LoadUnit: a new proxy; while the unit answers, nothing to do. */
    readonly reload: () => void;
}

interface ServiceEvents extends cockpit.EventMap {
    changed(): void;
}

/** The members of Cockpit's service proxy this module reads; service.js is untyped. */
export interface ServiceProxy extends cockpit.EventSource<ServiceEvents> {
    readonly exists: boolean | null;
    readonly state: ActiveState | null | undefined;
    readonly unit?: { readonly LoadState?: unknown };
    start(): Promise<void>;
}

// service.js reports exists=false both for a rejected LoadUnit (no unit proxy at all) and for a not-found unit whose
// ActiveState is inactive, and reports an inactive masked, error or bad-setting unit as merely stopped. The unit
// proxy and its LoadState tell them apart.
/** Read the unit status out of Cockpit's service proxy. */
export function unitStatus(service: ServiceProxy): UnitStatus {
    if (service.exists === null) {
        return { kind: "loading" };
    }

    if (service.unit === undefined) {
        return { kind: "unreachable" };
    }

    switch (service.unit.LoadState) {
        case "not-found":
            return { kind: "missing" };
        case "masked":
            return { kind: "masked" };
        case "error":
        case "bad-setting":
            return { kind: "broken" };
    }

    if (service.state === null || service.state === undefined) {
        return { kind: "loading" };
    }

    return { kind: "present", active: service.state };
}

function bluetoothServiceProxy(): ServiceProxy {
    // service.js mixes the event methods in at runtime (cockpit.event_target), which TypeScript's inference of the JS cannot see.
    return systemdService(UNIT_NAME) as unknown as ServiceProxy;
}

/** Open Cockpit's Logs page on this host, filtered to bluetooth.service at every priority. */
export function viewServiceLogs(): void {
    cockpit.jump(LOGS_LOCATION);
}

// The proxy mutates in place, so the snapshot is the three facts unitStatus reads, as one string React can compare.
function serviceSnapshot(service: ServiceProxy): string {
    return `${String(service.exists)}|${String(service.state)}|${String(service.unit?.LoadState)}`;
}

/** bluetooth.service as React state; the proxy lives until `reload` asks for a new one. */
export function useBluetoothService(): BluetoothService {
    const [generation, setGeneration] = useState(0);
    const service = useObject(bluetoothServiceProxy, null, [generation]);
    const subscribe = useCallback(
        (notify: () => void) => {
            service.addEventListener("changed", notify);
            return () => service.removeEventListener("changed", notify);
        },
        [service],
    );
    useSyncExternalStore(subscribe, () => serviceSnapshot(service));

    const unit = unitStatus(service);
    const reload = useCallback(() => {
        if (unit.kind === "unreachable") setGeneration((n) => n + 1);
    }, [unit.kind]);
    return { unit, start: () => service.start(), reload };
}

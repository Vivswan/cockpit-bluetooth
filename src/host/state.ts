// The page's host state: what the BlueZ connection and the systemd unit say, as the one state the page draws.

import type { Connection } from "../bluez/client";
import type { ObjectPath } from "../bluez/types";
import type { UnitStatus } from "./service";

/** What the page offers while nobody owns org.bluez, read from the unit. */
export type ServiceOffer =
    | "checking"
    | "start"
    | "starting"
    | "stopping"
    | "install"
    | "masked"
    | "unreachable"
    | "broken"
    | "unanswering";

export type HostState =
    | { readonly kind: "loading" }
    | { readonly kind: "lost"; readonly error: unknown }
    | { readonly kind: "denied"; readonly error: unknown }
    | { readonly kind: "no-service"; readonly offer: ServiceOffer }
    | { readonly kind: "no-adapter" }
    | { readonly kind: "ready"; readonly adapter: ObjectPath };

export function serviceOffer(unit: UnitStatus): ServiceOffer {
    switch (unit.kind) {
        case "loading":
            return "checking";
        case "unreachable":
            return "unreachable";
        case "broken":
            return "broken";
        case "missing":
            return "install";
        case "masked":
            return "masked";
        case "present":
            if (unit.active === "starting") return "starting";
            if (unit.active === "stopping") return "stopping";
            return unit.active === "running" ? "unanswering" : "start";
    }
}

/**
 * @param adapter - the adapter the page would show: the user's choice while it exists, else the default, else null
 */
export function hostState(connection: Connection, unit: UnitStatus, adapter: ObjectPath | null): HostState {
    switch (connection.state) {
        case "opening":
            return { kind: "loading" };
        case "closed":
            return { kind: "lost", error: connection.error };
        case "denied":
            return { kind: "denied", error: connection.error };
        case "no-owner":
            return { kind: "no-service", offer: serviceOffer(unit) };
        case "ready":
            return adapter === null ? { kind: "no-adapter" } : { kind: "ready", adapter };
    }
}

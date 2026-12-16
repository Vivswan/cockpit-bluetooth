// The D-Bus side of the reconciler's two calls, one call per effect. A reply is answered as an event whose outcome
// says only what the reconciler does next: look again (ok, failed, not-ready) or stop trying (denied); what BlueZ
// holds is read from Discovering, never from a reply. The lines cited are src/adapter.c in BlueZ 5.50, the floor,
// and 5.87.

import cockpit from "cockpit";

import { ADAPTER_IFACE, type Bluez } from "../bluez/client";
import { describeError, errorFields } from "../bluez/errors";
import type { CallKind, Outcome, Reply, ScanEffect } from "./scan";

const CALL_TIMEOUT_MS = 15000;
const METHOD: Readonly<Record<CallKind, string>> = { start: "StartDiscovery", stop: "StopDiscovery" };

/** cockpit.js closes a D-Bus client's channel with an event the typings leave out. */
interface ScanBusEvents extends cockpit.DBusClientEvents {
    close(options: { readonly problem?: string }): void;
}
type ScanBus = cockpit.DBusClient & cockpit.EventSource<ScanBusEvents>;

/** One D-Bus client of the scan store's: the sender behind every call made through it. */
export interface ScanClient {
    readonly call: Bluez["call"];
    close(): void;
    onClose(listener: () => void): void;
}

/**
 * Open the client the scan store makes its next starts through. BlueZ binds a discovery client to the D-Bus sender
 * that started it, and Cockpit routes a `superuser: "try"` channel through whichever bridge is current when it opens,
 * so the store keeps each client as long as a start of its is unstopped: every stop goes to the client that issued
 * the start. `superuser: "try"` because BlueZ 5.50's shipped bus policy denies plain users, and administrative access
 * is the way in there.
 */
export function openScanClient(): ScanClient {
    const bus = cockpit.dbus("org.bluez", { bus: "system", superuser: "try" }) as ScanBus;
    return {
        call: (path, iface, method, args, timeoutMs) =>
            bus.call(path, iface, method, [...args], { timeout: timeoutMs }),
        close: () => bus.close(),
        onClose: (listener) => bus.addEventListener("close", listener),
    };
}

function classify(kind: CallKind, ex: unknown): Outcome {
    const { name, message, problem } = errorFields(ex);
    // InProgress answers both a listed client of ours (5.50:2189, 5.87:2528) and a start that just failed
    // (5.50:1490, 5.87:1825): either way, look again
    if (kind === "start" && name === "org.bluez.Error.InProgress") return { result: "ok" };
    // no client of ours to stop (5.50:2506, 5.87:2905)
    if (kind === "stop" && name === "org.bluez.Error.Failed" && message === "No discovery started")
        return { result: "ok" };

    const error = describeError(ex);
    if (name === "org.bluez.Error.NotReady") return { result: "not-ready", error };
    if (name === "org.freedesktop.DBus.Error.AccessDenied" || problem === "access-denied")
        return { result: "denied", error };
    return { result: "failed", error };
}

/** Run one effect against BlueZ through `call` and answer it as a reply carrying the effect's id. */
export function performEffect(call: Bluez["call"], answer: (reply: Reply) => void, effect: ScanEffect): void {
    const { adapter, id } = effect;
    call(adapter, ADAPTER_IFACE, METHOD[effect.effect], [], CALL_TIMEOUT_MS).then(
        () => answer({ type: "reply", adapter, id, outcome: { result: "ok" } }),
        (ex: unknown) => answer({ type: "reply", adapter, id, outcome: classify(effect.effect, ex) }),
    );
}

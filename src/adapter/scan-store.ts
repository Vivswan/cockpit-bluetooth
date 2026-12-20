// The scan's home for the page's life: the reconciler's state, the clients its calls go through, the observations it
// reads from the BlueZ store, and its clock. React subscribes and dispatches the user's intent but owns none of it,
// because the page shell unmounts the adapter view while a scan runs on, and BlueZ keeps our discovery client bound
// to the sender that started it. A generation swap (administrative access changing) moves only the next start to a
// new client; a BlueZ store that is no longer ready ends every intent and sends nothing, and the next ready snapshot
// decides what a retained client of ours still holds, by the daemon's owner name.

import cockpit from "cockpit";
import { superuser } from "superuser";

import { type Connection, bluezStore } from "../bluez/client";
import type { Adapter1, ObjectPath } from "../bluez/types";
import { type Generation, INITIAL, type Reply, type ScanEvent, type ScanState, apply } from "./scan";
import { type ScanClient, openScanClient, performEffect } from "./scan-calls";

const TICK_MS = 1000;

/** What the store needs from the outside world, so a test can stand in for it. */
export interface ScanClock {
    now(): number;

    /** Run `task` every `ms` until the returned function is called. */
    every(ms: number, task: () => void): () => void;
}

/** Where observations come from: the BlueZ store, or a stand-in. */
export interface ScanSource {
    subscribe(listener: () => void): () => void;
    getSnapshot(): { readonly connection: Connection; readonly adapters: ReadonlyMap<ObjectPath, Adapter1> };
}

/** What subscribers read; a new object per notification, so a tick re-renders the countdown. */
interface ScanSnapshot {
    readonly state: ScanState;
}

export interface ScanStore {
    getSnapshot(): ScanSnapshot;

    subscribe(listener: () => void): () => void;

    dispatch(event: ScanEvent): void;

    /**
     * Feed every `ready` snapshot of `source` as observations, each carrying the owner name it was read under. A
     * snapshot that is not ready ends every intent and sends nothing: with nobody owning org.bluez the daemon is gone
     * and its sessions with it, so every issuer is released too; a read channel that failed or reopened (closed,
     * denied, opening after ready) retains the issuers, and the next ready snapshot decides each by its owner. The
     * BlueZ store publishes `opening` before a new connection's ready snapshot, so a replacement daemon is met after a
     * loss; a bare owner change on ready is decided the same way.
     */
    attach(source: ScanSource): () => void;

    now(): number;
}

function waits(state: ScanState): boolean {
    return [...state.entries.values()].some(
        (entry) => entry.deadline !== null || entry.graceUntil !== null || entry.settling,
    );
}

function uses(state: ScanState, sender: Generation): boolean {
    return [...state.entries.values()].some(
        (entry) => entry.issuer?.sender === sender || entry.inFlight?.sender === sender,
    );
}

/** The live clients by generation: opened on first call, dropped the moment Cockpit closes one, closed once unused. */
interface ClientPool {
    client(sender: Generation): ScanClient;

    /** A client nothing in `state` refers to any more is closed; the current generation stays for the next start. */
    release(state: ScanState): void;
}

/** The pool over `open`; `lost` hears the generation of a client Cockpit closed, after the pool dropped it. */
function clientPool(open: () => ScanClient, lost: (sender: Generation) => void): ClientPool {
    const clients = new Map<Generation, ScanClient>();
    return {
        client(sender) {
            let opened = clients.get(sender);
            if (opened === undefined) {
                const fresh = open();
                clients.set(sender, fresh);
                fresh.onClose(() => {
                    if (clients.get(sender) !== fresh) return;
                    clients.delete(sender);
                    lost(sender);
                });
                opened = fresh;
            }
            return opened;
        },
        release(state) {
            for (const [sender, opened] of clients) {
                if (sender === state.sender || uses(state, sender)) continue;
                clients.delete(sender);
                opened.close();
            }
        },
    };
}

/**
 * The reconciler as a store: every event runs `apply`, the effects run through the client their `sender` names, and
 * the clock ticks once a second for as long as any adapter has a deadline, a grace pending or an ok stop settling. The
 * live ones: opened when a generation first calls, closed once no entry refers to one (an older generation stays as
 * long as an intent it started does), and dropped the moment Cockpit closes one, before the reconciler hears of it, so
 * no call ever goes to a closed client.
 */
export function createScanStore(open: () => ScanClient, clock: ScanClock): ScanStore {
    let state = INITIAL;
    let snapshot: ScanSnapshot = { state };
    let stopTicking: (() => void) | null = null;
    const listeners = new Set<() => void>();
    const pool = clientPool(open, (sender) => dispatch({ type: "client-close", sender, now: clock.now() }));

    const answer = (reply: Reply): void => dispatch({ ...reply, now: clock.now() });
    const tick = (): void => dispatch({ type: "tick", now: clock.now() });

    function keepTime(): void {
        if (waits(state)) stopTicking ??= clock.every(TICK_MS, tick);
        else if (stopTicking !== null) {
            stopTicking();
            stopTicking = null;
        }
    }

    function dispatch(event: ScanEvent): void {
        const step = apply(state, event);
        const changed = step.state !== state;
        state = step.state;
        for (const effect of step.effects) performEffect(pool.client(effect.sender).call, answer, effect);
        pool.release(state);
        keepTime();
        if (!changed && event.type !== "tick") return;
        snapshot = { state };
        for (const listener of listeners) listener();
    }

    function observe(source: ScanSource): void {
        const seen = source.getSnapshot();
        if (seen.connection.state === "no-owner") {
            dispatch({ type: "bluez-gone", now: clock.now() });
            return;
        }
        if (seen.connection.state !== "ready") {
            dispatch({ type: "bluez-lost", now: clock.now() });
            return;
        }
        const { owner } = seen.connection;
        const now = clock.now();
        for (const [path, record] of seen.adapters) {
            const { Discovering: discovering, Powered: powered } = record;
            dispatch({ type: "adapter-changed", adapter: path, discovering, powered, owner, now });
        }
        for (const [path, entry] of state.entries) {
            if (!seen.adapters.has(path) && !entry.removed) dispatch({ type: "adapter-removed", adapter: path });
        }
    }

    return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        dispatch,
        attach: (source) => {
            const detach = source.subscribe(() => observe(source));
            observe(source);
            return detach;
        },
        now: () => clock.now(),
    };
}

let pageStore: ScanStore | null = null;

/**
 * The page's one scan store, created on first use: fed by the BlueZ store, moved to a new client for the next intent
 * when administrative access changes, caught up when a hidden tab returns, and asked to release every scan of ours
 * when the page goes, as far as a closing page can.
 */
export function pageScanStore(): ScanStore {
    if (pageStore === null) {
        const store = createScanStore(openScanClient, {
            now: () => performance.now(),
            every: (ms, task) => {
                const timer = setInterval(task, ms);
                return () => clearInterval(timer);
            },
        });
        store.attach(bluezStore());
        superuser.addEventListener("reconnect", () => store.dispatch({ type: "client-swap", now: performance.now() }));
        cockpit.addEventListener("visibilitychange", () => store.dispatch({ type: "tick", now: performance.now() }));
        window.addEventListener("pagehide", () => store.dispatch({ type: "unmount", now: performance.now() }));
        pageStore = store;
    }
    return pageStore;
}

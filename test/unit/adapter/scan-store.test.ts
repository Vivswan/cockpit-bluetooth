// What drifts silently: the store is what keeps a scan alive while React is away. A dispatch runs the reducer's
// effects through the client of their generation and answers them back; the clock ticks only while something waits,
// one interval at a time, and stops when nothing does; every change and every tick notifies with a new snapshot;
// a ready snapshot is an observation, the empty one included; nobody owning org.bluez ends every intent and
// releases every issuer with no call, so bluetoothd replaced under a scan starts nothing on its return and nothing
// of the page's wakes a stopped daemon; a read channel that fails under a scan ends the intent with a cleanup stop
// through the old client, retried after a grace when it fails; a swap moves the next intent to a new client while the
// running scan's stop goes through the old one, closed once nothing refers to it; a client Cockpit closes is dropped
// at once, nothing goes through it again, and a surviving intent starts through a fresh client.
import { expect, mock, test } from "bun:test";

import { SCAN_DURATION_MS } from "../../../src/adapter/scan";
import { gettext } from "../gettext";

// The store reaches the BlueZ client module through the effect runner; that module's import of Cockpit's superuser
// would open an internal bus proxy at load time, and the page store would read the page's clock and events.
mock.module("cockpit", () => ({
    default: {
        gettext,
        message: (problem: string) => problem,
        dbus: () => ({ call: () => Promise.resolve([]), addEventListener: () => undefined, close: () => undefined }),
        addEventListener: () => undefined,
    },
}));
mock.module("superuser", () => ({ superuser: { addEventListener: () => undefined } }));

const { createScanStore } = await import("../../../src/adapter/scan-store");
type ScanClock = import("../../../src/adapter/scan-store").ScanClock;
type ScanSource = import("../../../src/adapter/scan-store").ScanSource;
type ScanClient = import("../../../src/adapter/scan-calls").ScanClient;
type Adapter1 = import("../../../src/bluez/types").Adapter1;
type ObjectPath = import("../../../src/bluez/types").ObjectPath;

const HCI0 = "/org/bluez/hci0" as ObjectPath;

interface FakeClient extends ScanClient {
    readonly calls: string[];
    closed: boolean;
    /** Every call from now on is answered with a failure. */
    failing: boolean;
    /** Cockpit closed the channel: the outstanding calls are rejected, then the close handlers run, as cockpit.js does. */
    lose(): void;
}

function harness() {
    let now = 0;
    const tasks = new Set<() => void>();
    let registrations = 0;
    const clock: ScanClock = {
        now: () => now,
        every: (_ms, run) => {
            tasks.add(run);
            registrations += 1;
            return () => {
                tasks.delete(run);
                registrations -= 1;
            };
        },
    };
    const clients: FakeClient[] = [];
    const open = (): ScanClient => {
        const handlers: (() => void)[] = [];
        const outstanding = new Set<(error: Error) => void>();
        const client: FakeClient = {
            calls: [],
            closed: false,
            failing: false,
            // a call is answered on the next turn of the event loop, unless the channel is lost first
            call: (_path, _iface, method) => {
                client.calls.push(method);
                if (client.closed) return Promise.reject(new Error("disconnected"));
                return new Promise((resolve, reject) => {
                    outstanding.add(reject);
                    setTimeout(() => {
                        if (!outstanding.delete(reject)) return;
                        if (client.failing) reject(new Error("failed"));
                        else resolve([]);
                    }, 0);
                });
            },
            close: () => {
                client.closed = true;
            },
            onClose: (listener) => {
                handlers.push(listener);
            },
            lose: () => {
                client.closed = true;
                for (const reject of outstanding) reject(new Error("disconnected"));
                outstanding.clear();
                for (const handler of handlers) handler();
            },
        };
        clients.push(client);
        return client;
    };
    const store = createScanStore(open, clock);
    let notified = 0;
    store.subscribe(() => {
        notified += 1;
    });
    return {
        store,
        clients,
        settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
        advance: (ms: number) => {
            now += ms;
            for (const task of tasks) task();
        },
        registrations: () => registrations,
        notified: () => notified,
        seen: (discovering: boolean, powered = true) =>
            store.dispatch({ type: "adapter-changed", adapter: HCI0, discovering, powered, owner: ":1.5", now }),
        want: (desired: boolean) => store.dispatch({ type: "desired-changed", adapter: HCI0, desired, now }),
    };
}

/** A stand-in for the BlueZ store: one notifier, one snapshot; `ready` publishes hci0 powered under an owner name. */
function source() {
    const listeners = new Set<() => void>();
    let snapshot: ReturnType<ScanSource["getSnapshot"]> = { connection: { state: "opening" }, adapters: new Map() };
    const publish = (next: typeof snapshot): void => {
        snapshot = next;
        for (const listener of listeners) listener();
    };
    return {
        source: {
            subscribe: (listener: () => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            getSnapshot: () => snapshot,
        } satisfies ScanSource,
        publish,
        ready: (owner: string, discovering: boolean) => {
            const hci0 = { Powered: true, Discovering: discovering } as unknown as Adapter1;
            publish({ connection: { state: "ready", owner }, adapters: new Map([[HCI0, hci0]]) });
        },
    };
}

test("effects go through the client of their generation and are answered; the clock runs only while something waits", async () => {
    const h = harness();
    h.seen(false);
    expect(h.registrations()).toBe(0);
    h.want(true);
    expect(h.clients.map((c) => c.calls)).toEqual([["StartDiscovery"]]);
    await h.settle();
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ inFlight: null, graceUntil: 3000 });
    expect(h.registrations()).toBe(1);
    h.advance(3000);
    expect(h.clients[0]?.calls).toEqual(["StartDiscovery", "StartDiscovery"]);
    // a start is out and nothing waits on the clock: it stops, and the reply's grace starts it again, once
    expect(h.registrations()).toBe(0);
    await h.settle();
    expect(h.registrations()).toBe(1);
    h.seen(true);
    expect(h.registrations()).toBe(1);
    h.advance(SCAN_DURATION_MS);
    expect(h.clients[0]?.calls).toEqual(["StartDiscovery", "StartDiscovery", "StopDiscovery"]);
    await h.settle();
    // the ok stop came before BlueZ's Discovering false: the entry settles for one more tick, then the clock stops
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ issuer: null, settling: true });
    expect(h.registrations()).toBe(1);
    h.advance(1000);
    expect(h.store.getSnapshot().state.entries.get(HCI0)?.settling).toBe(false);
    expect(h.registrations()).toBe(0);
});

test("the clock stops with the last failed stop of the budget", async () => {
    const h = harness();
    h.seen(false);
    h.want(true);
    await h.settle();
    h.seen(true);
    const client = h.clients[0];
    if (client === undefined) throw new Error("no client");
    client.failing = true;
    h.want(false);
    for (let n = 1; n < 3; n += 1) {
        await h.settle();
        expect(h.registrations()).toBe(1);
        h.advance(3000);
    }
    expect(client.calls).toEqual(["StartDiscovery", "StopDiscovery", "StopDiscovery", "StopDiscovery"]);
    await h.settle();
    expect(h.registrations()).toBe(0);
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({
        desired: false,
        issuer: { sender: 0 },
        graceUntil: null,
    });
});

test("every change and every tick notifies with a fresh snapshot; an event that changes nothing does not", async () => {
    const h = harness();
    // another program's scan, which the intent joins without a call
    h.seen(true);
    expect(h.notified()).toBe(1);
    const initial = h.store.getSnapshot();
    h.seen(true);
    expect(h.notified()).toBe(1);
    expect(h.store.getSnapshot()).toBe(initial);
    h.want(true);
    expect(h.notified()).toBe(2);
    const before = h.store.getSnapshot();
    expect(before).not.toBe(initial);
    expect(before.state).not.toBe(initial.state);
    h.store.dispatch({ type: "tick", now: 2 });
    expect(h.notified()).toBe(3);
    expect(h.store.getSnapshot()).not.toBe(before);
    expect(h.store.getSnapshot().state).toBe(before.state);
    expect(h.clients).toEqual([]);

    // the adapter off under a start of ours: the start goes stale once, and a second observation changes nothing
    const g = harness();
    g.seen(false);
    g.want(true);
    g.seen(false, false);
    const dark = g.store.getSnapshot();
    expect(dark.state.entries.get(HCI0)).toMatchObject({
        desired: false,
        inFlight: { kind: "start", status: "stale" },
    });
    const heard = g.notified();
    g.seen(false, false);
    expect(g.store.getSnapshot()).toBe(dark);
    expect(g.notified()).toBe(heard);
    await g.settle();
});

test("nobody owning org.bluez ends every intent with no call: bluetoothd replaced under a scan starts nothing on its return", async () => {
    const h = harness();
    const s = source();
    h.store.attach(s.source);
    s.ready(":1.5", false);
    h.want(true);
    await h.settle();
    s.ready(":1.5", true);
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ desired: true, issuer: { sender: 0 } });

    // no owner: the entry goes at once and nothing is sent; the channel opening; the old client's close
    s.publish({ connection: { state: "no-owner" }, adapters: new Map() });
    expect(h.store.getSnapshot().state.entries.size).toBe(0);
    expect(h.clients.map((c) => c.calls)).toEqual([["StartDiscovery"]]);
    s.publish({ connection: { state: "opening" }, adapters: new Map() });
    h.clients[0]?.lose();
    expect(h.store.getSnapshot().state.entries.size).toBe(0);
    // ready under the new daemon with hci0 powered and not discovering: no start, no notice, the clock idle
    s.ready(":1.9", false);
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({
        desired: false,
        issuer: null,
        lastError: null,
    });
    expect(h.registrations()).toBe(0);
    await h.settle();
    expect(h.clients.map((c) => c.calls)).toEqual([["StartDiscovery"]]);

    // an empty ready map removes the adapter: the entry goes at once, and no stop goes after it
    h.want(true);
    await h.settle();
    s.publish({ connection: { state: "ready", owner: ":1.9" }, adapters: new Map() });
    expect(h.store.getSnapshot().state.entries.size).toBe(0);
    expect(h.clients.map((c) => c.calls)).toEqual([["StartDiscovery"], ["StartDiscovery"]]);
    await h.settle();
    expect(h.registrations()).toBe(0);
});

test("a read channel that fails under a scan: nothing is sent until ready under the same owner, then the cleanup stop", async () => {
    const h = harness();
    const s = source();
    h.store.attach(s.source);
    s.ready(":1.5", false);
    h.want(true);
    await h.settle();
    s.ready(":1.5", true);

    // the channel closes: the intent ends, the issuer is retained, nothing is sent, the clock is idle
    s.publish({ connection: { state: "closed", error: { problem: "disconnected" } }, adapters: new Map() });
    expect(h.clients.map((c) => c.calls)).toEqual([["StartDiscovery"]]);
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({
        desired: false,
        issuer: { sender: 0, owner: ":1.5" },
    });
    expect(h.registrations()).toBe(0);
    // Check again reopens it: opening sends nothing; ready under the same owner, Discovering still true, sends the stop
    s.publish({ connection: { state: "opening" }, adapters: new Map() });
    expect(h.clients.map((c) => c.calls)).toEqual([["StartDiscovery"]]);
    s.ready(":1.5", true);
    expect(h.clients.map((c) => c.calls)).toEqual([["StartDiscovery", "StopDiscovery"]]);
    await h.settle();
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({
        desired: false,
        issuer: null,
        settling: true,
    });
    h.advance(1000);
    expect(h.registrations()).toBe(0);

    // the same loss, then ready under another owner: released, nothing sent, the scan is another program's
    const g = harness();
    const t = source();
    g.store.attach(t.source);
    t.ready(":1.5", false);
    g.want(true);
    await g.settle();
    t.publish({ connection: { state: "opening" }, adapters: new Map() });
    t.ready(":1.6", true);
    expect(g.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ desired: false, issuer: null });
    await g.settle();
    expect(g.clients.map((c) => c.calls)).toEqual([["StartDiscovery"]]);
    expect(g.registrations()).toBe(0);
});

test("a cleanup stop that fails is retried after the grace while ready, and held by a loss until ready again", async () => {
    const h = harness();
    const s = source();
    h.store.attach(s.source);
    s.ready(":1.5", false);
    h.want(true);
    await h.settle();
    s.ready(":1.5", true);
    const client = h.clients[0];
    if (client === undefined) throw new Error("no client");

    s.publish({ connection: { state: "closed", error: { problem: "disconnected" } }, adapters: new Map() });
    client.failing = true;
    s.ready(":1.5", true);
    await h.settle();
    expect(client.calls).toEqual(["StartDiscovery", "StopDiscovery"]);
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ issuer: { sender: 0 }, graceUntil: 3000 });
    expect(h.registrations()).toBe(1);
    // the channel fails again inside the grace: the retry waits for ready, the clock stops
    s.publish({ connection: { state: "closed", error: { problem: "disconnected" } }, adapters: new Map() });
    expect(h.registrations()).toBe(0);
    h.advance(3000);
    expect(client.calls).toEqual(["StartDiscovery", "StopDiscovery"]);
    client.failing = false;
    s.ready(":1.5", true);
    expect(client.calls).toEqual(["StartDiscovery", "StopDiscovery", "StopDiscovery"]);
    await h.settle();
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ issuer: null, settling: true });
});

test("a swap moves the next intent to a new client; the running scan stops through the old one, then closed", async () => {
    const h = harness();
    h.seen(false);
    h.want(true);
    await h.settle();
    h.seen(true);
    h.store.dispatch({ type: "client-swap", now: 100 });
    expect(h.clients.length).toBe(1);
    expect(h.clients[0]?.calls).toEqual(["StartDiscovery"]);
    h.advance(SCAN_DURATION_MS);
    expect(h.clients[0]?.calls).toEqual(["StartDiscovery", "StopDiscovery"]);
    expect(h.clients[0]?.closed).toBe(false);
    await h.settle();
    expect(h.clients[0]?.closed).toBe(true);
    h.seen(false);
    h.want(true);
    expect(h.clients.length).toBe(2);
    expect(h.clients[1]?.calls).toEqual(["StartDiscovery"]);
    expect(h.clients[1]?.closed).toBe(false);
});

test("a client Cockpit closes gets no further call; the intent it carried starts through a fresh client", async () => {
    const h = harness();
    h.seen(false);
    h.want(true);
    await h.settle();
    h.seen(true);
    const dead = h.clients[0];
    if (dead === undefined) throw new Error("no client");
    dead.lose();
    expect(h.store.getSnapshot().state.sender).toBe(1);
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ desired: true, issuer: null });
    expect(dead.calls).toEqual(["StartDiscovery"]);
    h.seen(false);
    expect(h.clients.length).toBe(2);
    expect(h.clients[1]?.calls).toEqual(["StartDiscovery"]);
    await h.settle();
    expect(dead.calls).toEqual(["StartDiscovery"]);
    expect(h.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({
        desired: true,
        issuer: { sender: 1 },
        inFlight: null,
    });

    // a close while a start is out through the client: the start's rejection is judged no further, the close counts
    // as the attempt, and the next start waits for the grace
    const g = harness();
    g.seen(false);
    g.want(true);
    const busy = g.clients[0];
    if (busy === undefined) throw new Error("no client");
    busy.lose();
    await g.settle();
    expect(g.clients.map((c) => c.calls)).toEqual([["StartDiscovery"]]);
    expect(g.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({ issuer: null, starts: 1, lastError: null });
    expect(g.registrations()).toBe(1);
    g.advance(3000);
    expect(g.clients.map((c) => c.calls)).toEqual([["StartDiscovery"], ["StartDiscovery"]]);
    await g.settle();
    expect(g.store.getSnapshot().state.entries.get(HCI0)).toMatchObject({
        desired: true,
        issuer: { sender: 1 },
        lastError: null,
    });
});

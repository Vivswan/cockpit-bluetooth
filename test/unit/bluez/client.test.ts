// What drifts silently: the bridge closes a named channel with not-found when nobody owns org.bluez at open, so the
// page cannot hear that owner arrive on its own channel; the page follows the bus daemon's own word instead, in the
// daemon's order, and reads through a client opened once that word arrived.
import { expect, mock, test } from "bun:test";
import fc from "fast-check";

import { fuzz } from "../fuzz";
import { gettext } from "../gettext";

type Listener = (...args: unknown[]) => void;
type SignalListener = (path: string, iface: string, member: string, args: unknown[]) => void;
type Match = { readonly interface?: string; readonly member?: string; readonly path?: string; readonly arg0?: string };
type WatchOutcome = { ok: true } | { ok: false; error: unknown };
type Thenable<T> = { then: (onOk: (value: T) => void, onError: (error: unknown) => void) => void };

/** The cockpit.dbus surface src/bluez/client.ts touches on the named client; the watch settles synchronously when told, like a drained continuation. */
interface FakeClient {
    closed: boolean;
    emitOwner(name: string | null): void;
    settleWatch(outcome: WatchOutcome): void;
    emitClose(options: { problem?: string }): void;
    /** A proxy of `iface` changed, as cockpit's DBusProxies report it. */
    emitProxy(iface: string, path: string, data: Record<string, unknown>): void;
    addEventListener(name: string, listener: Listener): void;
    proxies(iface: string): { addEventListener: (name: string, listener: Listener) => void };
    subscribe(): void;
    watch(): Thenable<void>;
    close(): void;
    call(): Promise<unknown[]>;
}

/** The client named for the bus daemon: a subscription, then one GetNameOwner call the test answers; signals go only to a subscription whose match they satisfy. */
interface FakeBus {
    closed: boolean;
    seed(owner: string | null): void;
    /** The seed's call failed for another reason than a missing owner. */
    refuse(error: unknown): void;
    nameOwnerChanged(name: string, oldOwner: string, newOwner: string): void;
    emitClose(options: { problem?: string }): void;
    addEventListener(name: string, listener: Listener): void;
    subscribe(match: Match, listener: SignalListener): void;
    call(
        path: string,
        iface: string,
        method: string,
        args: unknown[],
        options?: { type?: string; timeout?: number },
    ): Thenable<unknown[]>;
    close(): void;
}

/** The fake cockpit hands its clients to the registry of the store under test; fresh() swaps a new one in. */
interface Registry {
    readonly named: FakeClient[];
    readonly buses: FakeBus[];
}

let registry: Registry = { named: [], buses: [] };
const BUS_PATH = "/org/freedesktop/DBus";
const BUS_IFACE = "org.freedesktop.DBus";
const NOT_FOUND = { problem: "not-found", message: "not-found" };
const SERVICE_UNKNOWN = { name: "org.freedesktop.DBus.Error.ServiceUnknown", message: "no owner" };
const NO_REPLY = { name: "org.freedesktop.DBus.Error.NoReply", message: "no reply" };
const NO_SUCH_OWNER = { name: "org.freedesktop.DBus.Error.NameHasNoOwner", message: "no owner" };
const TIMED_OUT = { problem: "timeout", message: "timeout" };

function fakeClient(): FakeClient {
    const listeners = new Map<string, Listener[]>();
    const proxyListeners = new Map<string, Listener[]>();
    let onOk: () => void = () => undefined;
    let onError: (error: unknown) => void = () => undefined;
    let settled = false;
    const emit = (name: string, ...args: unknown[]): void => {
        for (const listener of listeners.get(name) ?? []) listener({}, ...args);
    };

    return {
        closed: false,
        emitOwner: (name) => emit("owner", name),
        // a promise settles once; a second settle is the test's mistake, not a second continuation
        settleWatch(outcome) {
            if (settled) throw new Error("the watch settled twice");
            settled = true;
            if (outcome.ok) onOk();
            else onError(outcome.error);
        },
        emitClose: (options) => emit("close", options),
        emitProxy(iface, path, data) {
            for (const listener of proxyListeners.get(iface) ?? []) listener({}, { path, data });
        },
        addEventListener(name, listener) {
            listeners.set(name, [...(listeners.get(name) ?? []), listener]);
        },
        proxies: (iface) => ({
            addEventListener(name, listener) {
                if (name === "changed") proxyListeners.set(iface, [...(proxyListeners.get(iface) ?? []), listener]);
            },
        }),
        subscribe: () => undefined,
        watch: () => ({
            // biome-ignore lint/suspicious/noThenProperty: the client calls .then on the watch; this one settles the read inside the step that tells it to
            then(ok, error) {
                onOk = ok;
                onError = error;
            },
        }),
        close() {
            this.closed = true;
        },
        call: () => Promise.resolve([]),
    };
}

function fakeBus(): FakeBus {
    const subscriptions: { match: Match; listener: SignalListener }[] = [];
    const listeners = new Map<string, Listener[]>();
    let onReply: (reply: unknown[]) => void = () => undefined;
    let onError: (error: unknown) => void = () => undefined;
    let called = false;
    let seeded = false;
    const answer = (deliver: () => void): void => {
        if (!called) throw new Error("GetNameOwner was never called");
        if (seeded) throw new Error("GetNameOwner answered twice");
        seeded = true;
        deliver();
    };

    return {
        closed: false,
        seed: (owner) => answer(() => (owner === null ? onError(NO_SUCH_OWNER) : onReply([owner]))),
        refuse: (error) => answer(() => onError(error)),
        nameOwnerChanged(name, oldOwner, newOwner) {
            for (const { match, listener } of subscriptions) {
                const matched =
                    (match.path ?? BUS_PATH) === BUS_PATH &&
                    (match.interface ?? BUS_IFACE) === BUS_IFACE &&
                    (match.member ?? "NameOwnerChanged") === "NameOwnerChanged" &&
                    (match.arg0 ?? name) === name;
                if (matched) listener(BUS_PATH, BUS_IFACE, "NameOwnerChanged", [name, oldOwner, newOwner]);
            }
        },
        emitClose(options) {
            for (const listener of listeners.get("close") ?? []) listener({}, options);
        },
        addEventListener(name, listener) {
            listeners.set(name, [...(listeners.get(name) ?? []), listener]);
        },
        subscribe(match, listener) {
            if (called)
                throw new Error("the subscription came after the seed call: a signal between them would be lost");
            subscriptions.push({ match, listener });
        },
        call(path, iface, method, args, options) {
            if (path !== BUS_PATH || iface !== BUS_IFACE || method !== "GetNameOwner" || args[0] !== "org.bluez") {
                throw new Error(`unexpected bus call ${iface}.${method}`);
            }
            // the bridge sends a nameless channel's calls nowhere, so the channel is named and the signature given
            if (options?.type !== "s") throw new Error("the seed call gives its signature");
            // Infinity and NaN serialise as null, which the bridge reads as no bound
            if (!(Number.isFinite(options.timeout) && (options.timeout ?? 0) > 0))
                throw new Error("the seed call is bounded");
            if (subscriptions.length === 0) throw new Error("the seed call came before the subscription");
            called = true;
            return {
                // biome-ignore lint/suspicious/noThenProperty: the store calls .then on the reply; this one answers when the test seeds it
                then(ok, error) {
                    onReply = ok;
                    onError = error;
                },
            };
        },
        close() {
            this.closed = true;
        },
    };
}

mock.module("cockpit", () => ({
    default: {
        gettext,
        message: (problem: string) => problem,
        dbus: (name: string | null) => {
            if (name === "org.freedesktop.DBus") {
                const bus = fakeBus();
                registry.buses.push(bus);
                return bus;
            }
            if (name !== "org.bluez")
                throw new Error(`a channel to ${String(name)}: the bridge sends a nameless channel's calls nowhere`);
            const client = fakeClient();
            registry.named.push(client);
            return client;
        },
    },
}));
mock.module("superuser", () => ({ superuser: { addEventListener: () => undefined } }));

const { createStore } = await import("../../../src/bluez/client");

/** A store of its own, with a registry of its own: its stream (the latest bus client), its named clients by number, and its snapshot. */
function fresh() {
    const mine: Registry = { named: [], buses: [] };
    registry = mine;
    const store = createStore();
    if (mine.buses.length !== 1) throw new Error("the store opened no bus channel, or more than one");

    return {
        /** The current stream's client; a restart opens another. */
        bus: (): FakeBus => {
            const bus = mine.buses.at(-1);
            if (bus === undefined) throw new Error("no bus client");
            return bus;
        },
        streams: () => mine.buses.length,
        /** How many named clients this store opened. */
        opened: () => mine.named.length,
        client: (index: number): FakeClient => {
            const client = mine.named[index];
            if (client === undefined) throw new Error(`no named client ${index}`);
            return client;
        },
        connection: () => store.getSnapshot().connection,
        adapters: () => store.getSnapshot().adapters,
        reopen: () => store.reopen(),
    };
}

/** Cockpit's order when nobody owns the name at open: no owner announced, the channel closed, the refused read drained after. */
function openUnowned(client: FakeClient): void {
    client.emitOwner(null);
    client.emitClose(NOT_FOUND);
    client.settleWatch({ ok: false, error: NOT_FOUND });
}

/** The bridge's order with an owner: announced, then the read succeeds. */
function openOwned(client: FakeClient, owner: string): void {
    client.emitOwner(owner);
    client.settleWatch({ ok: true });
}

test("nothing opens before the seed; the seed finding nobody opens one client, whose not-found close changes nothing; the next owner opens a fresh one", () => {
    const s = fresh();
    expect(s.opened()).toBe(0);
    expect(s.connection()).toEqual({ state: "opening" });

    s.bus().seed(null);
    expect(s.opened()).toBe(1);
    expect(s.connection()).toEqual({ state: "no-owner" });
    openUnowned(s.client(0));
    expect(s.connection()).toEqual({ state: "no-owner" });
    expect(s.opened()).toBe(1);

    s.bus().nameOwnerChanged("org.bluez", "", ":1.42");
    expect(s.opened()).toBe(2);
    expect(s.client(0).closed).toBe(true);
    openOwned(s.client(1), ":1.42");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.42" });
});

test("the seed finds an owner: the client opens under it; a loss says no-owner with the client kept; the same connection's reclaim is a new generation and reopens", () => {
    const s = fresh();
    s.bus().seed(":1.42");
    expect(s.opened()).toBe(1);
    openOwned(s.client(0), ":1.42");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.42" });

    s.bus().nameOwnerChanged("org.bluez", ":1.42", "");
    expect(s.connection()).toEqual({ state: "no-owner" });
    expect(s.opened()).toBe(1);
    expect(s.client(0).closed).toBe(false);

    s.bus().nameOwnerChanged("org.bluez", "", ":1.42");
    expect(s.opened()).toBe(2);
    expect(s.client(0).closed).toBe(true);
    openOwned(s.client(1), ":1.42");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.42" });
});

test("a direct transfer of the name is an acquisition: a fresh client reads the new daemon", () => {
    const s = fresh();
    s.bus().seed(":1.42");
    openOwned(s.client(0), ":1.42");

    s.bus().nameOwnerChanged("org.bluez", ":1.42", ":1.43");

    expect(s.opened()).toBe(2);
    openOwned(s.client(1), ":1.43");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.43" });
});

test("a signal before the seed's reply is in the reply already; one right after the reply is not lost; another name's is not org.bluez's", () => {
    const s = fresh();
    s.bus().nameOwnerChanged("org.bluez", "", ":1.42");
    expect(s.opened()).toBe(0);

    s.bus().seed(":1.42");
    s.bus().nameOwnerChanged("org.bluez", ":1.42", "");
    expect(s.opened()).toBe(1);
    expect(s.connection()).toEqual({ state: "no-owner" });

    s.bus().nameOwnerChanged("org.example", "", ":1.9");
    expect(s.opened()).toBe(1);
    expect(s.connection()).toEqual({ state: "no-owner" });
});

test("the named client's own owner events decide nothing, and a late proxy change after a loss repopulates nothing", () => {
    const s = fresh();
    s.bus().seed(":1.42");
    openOwned(s.client(0), ":1.42");
    s.client(0).emitProxy("org.bluez.Adapter1", "/org/bluez/hci0", { Address: "00:11:22:33:44:55" });
    expect(s.adapters().size).toBe(1);

    s.client(0).emitOwner(null);
    s.client(0).emitOwner(":1.43");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.42" });
    expect(s.opened()).toBe(1);

    s.bus().nameOwnerChanged("org.bluez", ":1.42", "");
    expect(s.adapters().size).toBe(0);
    s.client(0).emitProxy("org.bluez.Adapter1", "/org/bluez/hci0", { Address: "00:11:22:33:44:55" });
    expect(s.adapters().size).toBe(0);
});

test("a read that ends in NoReply retires the generation: a late proxy change, a late close and a queued owner loss change nothing; the stream's next acquisition reopens", () => {
    const s = fresh();
    s.bus().seed(":1.42");
    const first = s.client(0);
    first.emitOwner(":1.42");
    first.settleWatch({ ok: false, error: NO_REPLY });
    expect(s.connection()).toEqual({ state: "closed", error: NO_REPLY });

    first.emitProxy("org.bluez.Adapter1", "/org/bluez/hci0", { Address: "00:11:22:33:44:55" });
    expect(s.adapters().size).toBe(0);
    first.emitClose({ problem: "disconnected" });
    expect(s.connection()).toEqual({ state: "closed", error: NO_REPLY });
    first.emitOwner(null);
    s.bus().nameOwnerChanged("org.bluez", ":1.42", "");
    expect(s.connection()).toEqual({ state: "no-owner" });
    s.bus().nameOwnerChanged("org.bluez", "", ":1.43");

    expect(s.opened()).toBe(2);
    openOwned(s.client(1), ":1.43");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.43" });
});

test("a retired generation's late read and a closed generation's late callbacks change nothing", () => {
    const s = fresh();
    s.bus().seed(":1.42");
    const first = s.client(0);
    first.emitOwner(":1.42");
    s.bus().nameOwnerChanged("org.bluez", ":1.42", ":1.43");
    expect(s.opened()).toBe(2);
    const second = s.client(1);
    openOwned(second, ":1.43");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.43" });

    first.settleWatch({ ok: false, error: NO_REPLY });
    first.emitProxy("org.bluez.Adapter1", "/org/bluez/hci0", { Address: "00:11:22:33:44:55" });
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.43" });
    expect(s.adapters().size).toBe(0);

    second.emitClose({ problem: "disconnected" });
    expect(s.connection()).toEqual({ state: "closed", error: { problem: "disconnected" } });
    second.emitOwner(":1.44");
    second.emitProxy("org.bluez.Adapter1", "/org/bluez/hci0", { Address: "00:11:22:33:44:55" });
    expect(s.connection()).toEqual({ state: "closed", error: { problem: "disconnected" } });
    expect(s.adapters().size).toBe(0);
    expect(s.opened()).toBe(2);
});

test("a seed refused for another reason, or silent past its bound, is a dead stream the page reports; Check again restarts the stream, then the client", () => {
    const s = fresh();
    s.bus().refuse(NO_REPLY);
    expect(s.connection()).toEqual({ state: "closed", error: NO_REPLY });
    expect(s.opened()).toBe(0);
    expect(s.streams()).toBe(1);

    s.reopen();
    expect(s.streams()).toBe(2);
    expect(s.connection()).toEqual({ state: "opening" });
    s.bus().refuse(TIMED_OUT);
    expect(s.connection()).toEqual({ state: "closed", error: TIMED_OUT });

    s.reopen();
    expect(s.streams()).toBe(3);
    s.bus().seed(":1.42");
    expect(s.opened()).toBe(1);
    openOwned(s.client(0), ":1.42");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.42" });
});

test("the stream's channel closing is a dead stream that keeps its error: not-found is closed, never no-owner, and access-denied is denied; a replaced stream's late callbacks change nothing", () => {
    const s = fresh();
    const first = s.bus();
    first.seed(":1.42");
    openOwned(s.client(0), ":1.42");

    first.emitClose({ problem: "not-found" });
    expect(s.connection()).toEqual({ state: "closed", error: { problem: "not-found" } });

    s.reopen();
    const second = s.bus();
    second.seed(":1.42");
    openOwned(s.client(1), ":1.42");
    second.emitClose({ problem: "access-denied" });
    expect(s.connection()).toEqual({ state: "denied", error: { problem: "access-denied" } });

    s.reopen();
    expect(second.closed).toBe(true);
    expect(s.client(1).closed).toBe(true);
    second.nameOwnerChanged("org.bluez", ":1.42", "");
    second.emitClose({ problem: "disconnected" });
    expect(s.connection()).toEqual({ state: "opening" });
    s.bus().seed(":1.42");
    openOwned(s.client(2), ":1.42");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.42" });
});

test("a seed that answers after its stream was replaced is ignored, a success and a refusal alike", () => {
    const s = fresh();
    const first = s.bus();
    s.reopen();
    expect(s.streams()).toBe(2);
    const second = s.bus();

    first.seed(":1.42");
    expect(s.opened()).toBe(0);
    expect(s.connection()).toEqual({ state: "opening" });

    s.reopen();
    expect(s.streams()).toBe(3);
    second.refuse(NO_REPLY);
    expect(s.opened()).toBe(0);
    expect(s.connection()).toEqual({ state: "opening" });

    s.bus().seed(":1.43");
    expect(s.opened()).toBe(1);
    openOwned(s.client(0), ":1.43");
    expect(s.connection()).toEqual({ state: "ready", owner: ":1.43" });
});

test("Check again while nobody owns the name reseeds and opens a client that finds nobody; no-owner stays", () => {
    const s = fresh();
    s.bus().seed(null);
    openUnowned(s.client(0));

    s.reopen();
    s.bus().seed(null);

    expect(s.opened()).toBe(2);
    openUnowned(s.client(1));
    expect(s.connection()).toEqual({ state: "no-owner" });
});

// --- the property: the ownership stream in order, the named client's events as noise ---------------------------------

/** The seed's answer, a move of the stream, or a noise event on the live or a stale named client. */
type Step =
    | "seed"
    | "acquire"
    | "lose"
    | "transfer"
    | "owner-null"
    | "owner-name"
    | "settle-ok"
    | "settle-unknown"
    | "settle-noreply"
    | "close-not-found"
    | "close-disconnected"
    | "stale-noise";

interface Generation {
    readonly client: FakeClient;
    settled: boolean;
    gone: boolean;
    /** How its channel ended, when it did: a missing owner, or another reason, which stands until the stream moves. */
    closed: "not-found" | "other" | null;
}

/** The stream's truth as generated, whether the seed answered yet, and the generations the store opened. */
class Model {
    owner: string | null;
    seeded = false;
    acquisitions = 0;
    names = 0;
    readonly generations: Generation[] = [];

    constructor(
        private readonly s: ReturnType<typeof fresh>,
        initiallyOwned: boolean,
    ) {
        this.owner = initiallyOwned ? this.fresh() : null;
    }

    private fresh(): string {
        this.names += 1;
        return `:1.${this.names}`;
    }

    adopt(): void {
        while (this.generations.length < this.s.opened()) {
            const previous = this.generations.at(-1);
            if (previous !== undefined) previous.gone = true;
            this.generations.push({
                client: this.s.client(this.generations.length),
                settled: false,
                gone: false,
                closed: null,
            });
        }
    }

    current(): Generation | undefined {
        return this.generations.at(-1);
    }

    /** The seed answers the truth of the moment, once; a move before it is in the answer, a move after it counts. */
    seed(): void {
        if (this.seeded) return;
        this.seeded = true;
        this.s.bus().seed(this.owner);
    }

    /** A move of the stream: an acquisition when nobody owns the name, a loss or a direct transfer when somebody does. */
    stream(step: "acquire" | "lose" | "transfer"): void {
        const previous = this.owner;
        if (step === "acquire" && previous === null) {
            this.owner = this.fresh();
            if (this.seeded) this.acquisitions += 1;
            this.s.bus().nameOwnerChanged("org.bluez", "", this.owner);
        } else if (step === "lose" && previous !== null) {
            this.owner = null;
            this.s.bus().nameOwnerChanged("org.bluez", previous, "");
        } else if (step === "transfer" && previous !== null) {
            this.owner = this.fresh();
            if (this.seeded) this.acquisitions += 1;
            this.s.bus().nameOwnerChanged("org.bluez", previous, this.owner);
        }
    }

    /** Noise on the live client, within what the bridge can produce: a refused read or a not-found close only while nobody owns the name, and only on a channel that never read. */
    noise(step: Exclude<Step, "seed" | "acquire" | "lose" | "transfer" | "stale-noise">): void {
        const generation = this.current();
        if (generation === undefined || generation.gone) return;
        if (step === "owner-null") generation.client.emitOwner(null);
        else if (step === "owner-name") generation.client.emitOwner(this.owner ?? ":1.0");
        else if (step === "close-disconnected") this.close(generation, "other", { problem: "disconnected" });
        else if (step === "close-not-found") {
            if (this.owner === null && !generation.settled) this.close(generation, "not-found", NOT_FOUND);
        } else this.settle(generation, step);
    }

    /** The live read ends, once: a success any time, ServiceUnknown only while nobody owns the name, NoReply any time. */
    private settle(generation: Generation, step: "settle-ok" | "settle-unknown" | "settle-noreply"): void {
        if (generation.settled) return;
        if (step === "settle-unknown" && this.owner !== null) return;
        generation.settled = true;
        if (step === "settle-ok") generation.client.settleWatch({ ok: true });
        else if (step === "settle-unknown") generation.client.settleWatch({ ok: false, error: SERVICE_UNKNOWN });
        else {
            // a failed read retires the generation, so its leftovers are stale noise from here on
            generation.closed = "other";
            generation.gone = true;
            generation.client.settleWatch({ ok: false, error: NO_REPLY });
        }
    }

    private close(generation: Generation, reason: "not-found" | "other", options: { problem: string }): void {
        generation.gone = true;
        generation.closed = reason;
        generation.client.emitClose(options);
        if (!generation.settled && reason === "not-found") {
            generation.settled = true;
            generation.client.settleWatch({ ok: false, error: NOT_FOUND });
        }
    }

    /** Noise on a generation the store retired or whose channel closed: it must change nothing. */
    staleNoise(): void {
        const stale = this.generations.find((candidate) => candidate.gone);
        if (stale === undefined) return;
        stale.client.emitOwner(":1.0");
        stale.client.emitProxy("org.bluez.Adapter1", "/org/bluez/hci0", { Address: "00:11:22:33:44:55" });
        if (!stale.settled) {
            stale.settled = true;
            stale.client.settleWatch({ ok: true });
        }
    }

    apply(step: Step): void {
        if (step === "seed") this.seed();
        else if (step === "acquire" || step === "lose" || step === "transfer") this.stream(step);
        else if (step === "stale-noise") this.staleNoise();
        else this.noise(step);
        this.adopt();
    }
}

type Observed = { readonly opened: number; readonly connection: unknown; readonly adapters: number };

/** One step against the store; stale noise changes nothing, nothing opens before the seed, and no step opens more than one client. */
function runStep(s: ReturnType<typeof fresh>, model: Model, step: Step): void {
    const before: Observed = { opened: s.opened(), connection: s.connection(), adapters: s.adapters().size };
    model.apply(step);
    const after: Observed = { opened: s.opened(), connection: s.connection(), adapters: s.adapters().size };
    if (step === "stale-noise") expect(after).toEqual(before);
    if (!model.seeded) expect(after.opened).toBe(0);
    expect(after.opened - before.opened, `more than one open in one step (${step})`).toBeLessThanOrEqual(1);
}

/** A history run to its end: the live read settled as the stream allows, then the end state and the count of opens. */
function replay(initiallyOwned: boolean, steps: readonly Step[]): void {
    const s = fresh();
    const model = new Model(s, initiallyOwned);
    for (const step of steps) runStep(s, model, step);

    if (!model.seeded) {
        expect(s.opened()).toBe(0);
        expect(s.connection()).toEqual({ state: "opening" });
        return;
    }
    const live = model.current();
    if (live !== undefined && !live.settled && !live.gone)
        runStep(s, model, model.owner === null ? "settle-unknown" : "settle-ok");

    // one client at the seed, one more per acquisition the stream reported after it
    expect(s.opened()).toBe(1 + model.acquisitions);

    const end = s.connection();
    if (model.owner === null) {
        expect(end.state).toBe("no-owner");
    } else if (model.current()?.closed === "other") {
        expect(end.state).toBe("closed");
    } else {
        expect(end).toEqual({ state: "ready", owner: model.owner });
    }
}

const property = fuzz(import.meta.path);

const STEPS: readonly Step[] = [
    "seed",
    "acquire",
    "lose",
    "transfer",
    "owner-null",
    "owner-name",
    "settle-ok",
    "settle-unknown",
    "settle-noreply",
    "close-not-found",
    "close-disconnected",
    "stale-noise",
];

property(
    "the page opens nothing before the seed, ends in step with the ownership stream, opens one client per acquisition after the seed, and ignores a stale generation",
    fc.tuple(fc.boolean(), fc.array(fc.constantFrom(...STEPS), { maxLength: 40 })),
    ([initiallyOwned, steps]) => replay(initiallyOwned, steps),
);

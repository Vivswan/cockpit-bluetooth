// What drifts silently: sysfs prints "0" or "1" with a trailing newline, and a hard block does not clear the soft
// bit; both bits are kept because `rfkill unblock` lifts only the soft one. The unblock argv is util-linux's
// contract (`rfkill unblock <id>`), and `superuser: "require"` is what makes Cockpit fail the call with
// access-denied, the admin-access tier, while administrative access is off. rfkill's sysfs attributes are never
// notified, so a switch flipped while the adapter is already off is seen only by the watch's timer, which runs while
// the adapter is off alone, issues no read while any is open, and never outlives the watch; an older read completing
// after a newer one is dropped, and the hook holds the same state object for a reading that says the same.
import { describe, expect, mock, test } from "bun:test";

/** The switch as the hook's sysfs reads see it: one rfkill entry under the adapter, its bits set by the test. */
const sysfs = { entry: "rfkill3", soft: "0\n", hard: "0\n" };

type ChannelHandler = (event: unknown, payload: string | object) => void;

/** An fslist1 channel over the adapter's directory: the one entry is present, then the channel closes clean. */
function fslist() {
    const handlers = new Map<string, ChannelHandler>();
    queueMicrotask(() => {
        handlers.get("message")?.(undefined, JSON.stringify({ event: "present", path: sysfs.entry }));
        handlers.get("close")?.(undefined, {});
    });

    return { addEventListener: (name: string, handler: ChannelHandler) => handlers.set(name, handler) };
}

const spawn = mock(() => Promise.resolve(""));
mock.module("cockpit", () => ({
    default: {
        spawn,
        hidden: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        channel: () => fslist(),
        file: (path: string) => ({ read: () => Promise.resolve(path.endsWith("/soft") ? sysfs.soft : sysfs.hard) }),
    },
}));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { radioState, unblockRadio, useRadioState, watchRadio } = await import("../../../src/host/rfkill");
type RadioReading = import("../../../src/host/rfkill").RadioReading;
type RadioSource = import("../../../src/host/rfkill").RadioSource;
type RadioState = import("../../../src/host/rfkill").RadioState;
type ObjectPath = import("../../../src/bluez/types").ObjectPath;

const HCI0 = "/org/bluez/hci0" as ObjectPath;
const ON: RadioState = { kind: "on", index: 3 };
const SOFT_BLOCKED: RadioState = { kind: "soft-blocked", index: 3 };
const NO_SWITCH: RadioState = { kind: "no-switch" };
const RECHECK_MS = 3000;

/** Lets every settled promise's continuation run. */
const landed = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("radioState", () => {
    test.each([
        ["both clear", "0\n", "0\n", { kind: "on", index: 3 }],
        ["soft block only", "1\n", "0\n", { kind: "soft-blocked", index: 3 }],
        ["hard block hides nothing", "0\n", "1\n", { kind: "hard-blocked", index: 3, soft: false }],
        ["hard block over a soft block", "1\n", "1\n", { kind: "hard-blocked", index: 3, soft: true }],
    ] as const)("%s", (_name, soft, hard, expected) => {
        expect(radioState(3, soft, hard)).toEqual(expected);
    });
});

describe("unblockRadio", () => {
    test("runs rfkill unblock on the entry's index as administrator", async () => {
        await unblockRadio({ kind: "soft-blocked", index: 3 });

        expect(spawn).toHaveBeenCalledWith(["rfkill", "unblock", "3"], { superuser: "require", err: "message" });
    });
});

/** One read the fake source holds open until the test answers it. */
type OpenRead = ReturnType<typeof Promise.withResolvers<RadioState>>;

/** Answer one open read; null answers with a failure. */
function answer(read: OpenRead, state: RadioState | null): void {
    if (state === null) {
        read.reject(new Error("EACCES"));
    } else {
        read.resolve(state);
    }
}

/**
 * A watch over a fake source: every read stays open until `settle` answers them all, oldest first, with the current
 * reading (`first` to begin with; null fails them), or `answer` settles one out of turn; the timer and the view are
 * driven by hand.
 */
function watching(powered: boolean, first: RadioState | null = ON) {
    let reading = first;
    const open: OpenRead[] = [];
    const intervals: number[] = [];
    const ticks = new Set<() => void>();
    const views = new Set<() => void>();
    const published: RadioState[] = [];
    let reads = 0;
    const source: RadioSource = {
        read: () => {
            reads += 1;
            const deferred = Promise.withResolvers<RadioState>();
            open.push(deferred);
            return deferred.promise;
        },
        every: (ms, task) => {
            intervals.push(ms);
            ticks.add(task);
            return () => ticks.delete(task);
        },
        onVisible: (task) => {
            views.add(task);
            return () => views.delete(task);
        },
    };
    const stop = watchRadio(HCI0, powered, (state) => published.push(state), source);

    return {
        stop,
        published,
        intervals,
        reads: () => reads,
        /** The timer and the view listener still registered. */
        live: () => ({ timers: ticks.size, views: views.size }),
        /** What the reads answer from now on; null fails them. */
        set: (next: RadioState | null) => {
            reading = next;
        },
        tick: () => {
            for (const task of ticks) task();
        },
        show: () => {
            for (const task of views) task();
        },
        /** Answer the open read at `position` (0 the oldest) with `state`, ahead of the others, and let its publish land. */
        answer: async (position: number, state: RadioState | null) => {
            const [read] = open.splice(position, 1);
            if (read === undefined) throw new Error(`no open read at ${position}`);
            answer(read, state);
            await landed();
        },
        /** Answer every open read, oldest first, with the current reading, and let the publishes land. */
        settle: async () => {
            for (const read of open.splice(0)) answer(read, reading);
            await landed();
        },
    };
}

describe("watchRadio", () => {
    test.each([true, false])("a watch starts with one read and publishes it, powered %p", async (powered) => {
        const watch = watching(powered);
        await watch.settle();

        expect(watch.reads()).toBe(1);
        expect(watch.published).toEqual([ON]);
        watch.stop();
    });

    test.each([true, false])("the page coming back into view reads once, powered %p", async (powered) => {
        const watch = watching(powered);
        await watch.settle();

        watch.show();
        await watch.settle();

        expect(watch.reads()).toBe(2);
        watch.stop();
    });

    test("every newest completed reading is published, a repeat included; the hook alone tells them apart", async () => {
        const watch = watching(false);
        await watch.settle();
        watch.tick();
        await watch.settle();

        watch.set(SOFT_BLOCKED);
        watch.tick();
        await watch.settle();

        expect(watch.published).toEqual([ON, ON, SOFT_BLOCKED]);
        watch.stop();
    });

    test.each<[string, RadioState | null]>([
        ["the switch clear", ON],
        ["a failure", null],
    ])("an older read that completes after a newer one is dropped, carrying %s", async (_name, stale) => {
        const watch = watching(false);
        await watch.settle();

        watch.tick();
        watch.show();
        await watch.answer(1, SOFT_BLOCKED);
        watch.set(stale);
        await watch.settle();

        expect(watch.published).toEqual([ON, SOFT_BLOCKED]);
        watch.stop();
    });

    test("a failed read publishes no switch and leaves the timer running", async () => {
        const watch = watching(false, null);
        await watch.settle();
        watch.tick();
        await watch.settle();

        expect(watch.published).toEqual([NO_SWITCH, NO_SWITCH]);
        expect(watch.live()).toEqual({ timers: 1, views: 1 });
        watch.stop();
    });
});

describe("watchRadio's timer", () => {
    test("a powered adapter gets no timer", () => {
        const watch = watching(true);

        expect(watch.intervals).toEqual([]);
        expect(watch.live()).toEqual({ timers: 0, views: 1 });
        watch.stop();
    });

    test("an unpowered adapter gets one timer at 3 s, inside the 5 s the browser row allows; a tick reads", async () => {
        const watch = watching(false);
        await watch.settle();

        expect(watch.intervals).toEqual([RECHECK_MS]);
        watch.tick();
        await watch.settle();
        watch.tick();
        await watch.settle();

        expect(watch.reads()).toBe(3);
        watch.stop();
    });

    test("a tick while a read is open issues none, so a read slower than the interval still publishes the block", async () => {
        const watch = watching(false);
        await watch.settle();
        watch.set(SOFT_BLOCKED);

        watch.tick();
        watch.tick();
        await watch.answer(0, SOFT_BLOCKED);
        expect(watch.reads()).toBe(2);
        expect(watch.published).toEqual([ON, SOFT_BLOCKED]);

        watch.tick();
        expect(watch.reads()).toBe(3);
        watch.stop();
    });

    test("a tick issues nothing while any read is open: a view read settling leaves the older timer read counted", async () => {
        const watch = watching(false);
        await watch.settle();

        watch.tick();
        watch.show();
        await watch.answer(1, ON);
        watch.tick();
        expect(watch.reads()).toBe(3);

        await watch.settle();
        watch.tick();
        expect(watch.reads()).toBe(4);
        watch.stop();
    });
});

describe("watchRadio's stop", () => {
    test.each<[string, (watch: ReturnType<typeof watching>) => void | Promise<void>, RadioState[]]>([
        [
            "stopped before the first read settles",
            (watch) => {
                watch.stop();
            },
            [],
        ],
        [
            "stopped after reads succeeded",
            async (watch) => {
                watch.tick();
                await watch.settle();
                watch.stop();
            },
            [ON],
        ],
        [
            "stopped after a read failed",
            async (watch) => {
                await watch.settle();
                watch.set(null);
                watch.tick();
                await watch.settle();
                watch.stop();
            },
            [ON, NO_SWITCH],
        ],
    ])("the stop ends the timer, the view listener and any publish still in flight: %s", async (_name, run, seen) => {
        const watch = watching(false);
        await run(watch);

        watch.tick();
        watch.show();
        await watch.settle();

        expect(watch.live()).toEqual({ timers: 0, views: 0 });
        expect(watch.published).toEqual(seen);
    });
});

describe("useRadioState", () => {
    test("a reading that says the same across a Check again keeps the state object; a changed switch gives a new one", async () => {
        const seen: RadioReading[] = [];
        const current = () => seen[seen.length - 1] as RadioReading;
        function Probe(): null {
            seen.push(useRadioState(HCI0, true));
            return null;
        }
        const root = createRoot(document.createElement("div"));
        await act(async () => {
            root.render(createElement(Probe));
            await landed();
        });
        const first = current().radio;
        expect(first).toEqual(ON);

        await act(async () => {
            current().reload();
            await landed();
        });
        expect(current().radio).toBe(first);

        sysfs.soft = "1\n";
        await act(async () => {
            current().reload();
            await landed();
        });
        expect(current().radio).toEqual(SOFT_BLOCKED);
        sysfs.soft = "0\n";
        act(() => root.unmount());
    });
});

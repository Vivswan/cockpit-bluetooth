// What drifts silently: whose scan the bar says it is. BlueZ's Discovering is one flag for every client, so a scan
// another program keeps running read as the page's own; the bar names it, offers no countdown and no Stop for it, and
// keeps Scan; the page's own scan has the countdown and Stop; once the page's own scan ends under the other program's,
// the name comes back; and a scan of the page's own whose Stop BlueZ refused stays the page's, without the countdown.
// The bar's own spinner turns beside the words of a running scan, whoever scans; the starting and stopping buttons
// carry PatternFly's loading spinner alone, and the idle bar none.
import { expect, mock, test } from "bun:test";

import type { ObjectPath } from "../../../src/bluez/types";
import { cockpitModule, superuserModule } from "../cockpit-modules";
import { gettext } from "../gettext";
import { renderInto } from "../render";

// the bar's module reaches the page's scan store and the BlueZ client at load time
mock.module("cockpit", cockpitModule);
mock.module("superuser", superuserModule);

const { createElement } = await import("react");
const { ScanBar, scanError } = await import("../../../src/adapter/scan-bar");
const { GRACE_MS, INITIAL, MAX_STARTS, SCAN_DURATION_MS, apply, scanDisplay } = await import("../../../src/adapter/scan");
type CallKind = import("../../../src/adapter/scan").CallKind;
type ScanEvent = import("../../../src/adapter/scan").ScanEvent;
type ScanState = import("../../../src/adapter/scan").ScanState;

const HCI0 = "/org/bluez/hci0" as ObjectPath;
const ERROR = { sentence: "x", tier: "try-again", detail: "x" } as const;
/** BlueZ's Discovering as rendered, the stages' default: another program's scan, the page's own, or a held one of the page's. */
const DISCOVERING = { discovering: true, powered: true };
const noop = (): void => undefined;

/** Where a spinner turns: in the bar beside the words of a running scan, or inside a transition's loading button. */
type SpinnerPlace = "bar" | "button";

/** What a reader of the bar sees: each item's text in order, each button by its action, ":disabled" when it is, and every spinner by its place. */
interface BarShape {
    readonly ours: string | null;
    readonly items: readonly string[];
    readonly buttons: readonly string[];
    readonly spinners: readonly SpinnerPlace[];
}

/** One stage: the events since the last, the clock reading of the render, the calls those events sent, and the bar. */
interface Stage {
    readonly name: string;
    readonly events: readonly ScanEvent[];
    readonly now: number;
    /** BlueZ's Discovering as rendered; on at every stage but the one whose start is on the wire. */
    readonly seen?: typeof DISCOVERING;
    readonly calls: readonly CallKind[];
    readonly bar: BarShape;
}

const EXTERNAL: BarShape = {
    ours: "false",
    items: ["Scanning, started by another program", "Scan for devices"],
    buttons: ["scan"],
    spinners: ["bar"],
};
const OWN: BarShape = {
    ours: "true",
    items: ["Scanning", "5:00 left", "Stop scan"],
    buttons: ["stop-scan"],
    spinners: ["bar"],
};
const HELD: BarShape = { ours: "true", items: ["Scanning", "Scan for devices"], buttons: ["scan"], spinners: ["bar"] };
// the transitions: PatternFly's loading button with its own spinner, nothing to press, none of the bar's own
const STARTING: BarShape = { ours: null, items: ["Starting scan..."], buttons: [], spinners: ["button"] };
const STOPPING: BarShape = { ours: null, items: ["Stopping scan..."], buttons: [], spinners: ["button"] };
const NOT_DISCOVERING = { discovering: false, powered: true };

const seen = (discovering: boolean, now: number): ScanEvent => ({
    type: "adapter-changed",
    adapter: HCI0,
    discovering,
    powered: true,
    owner: ":1.5",
    now,
});
const want = (desired: boolean, now: number): ScanEvent => ({ type: "desired-changed", adapter: HCI0, desired, now });

/** The fourth stage's clock: after the third stage's deadline tick, so time runs forward through the table. */
const HELD_AT = 2000 + SCAN_DURATION_MS;
/** The fifth stage's clock: BlueZ has ended the held scan and the user presses Scan again. */
const STARTING_AT = HELD_AT + 2000;

const STAGES: readonly Stage[] = [
    {
        name: "another program's scan: named, no countdown, no Stop, Scan offered",
        events: [seen(true, 0)],
        now: 0,
        calls: [],
        bar: EXTERNAL,
    },
    {
        name: "Scan pressed: the page's own countdown and Stop, no call since BlueZ already scans",
        events: [want(true, 1000)],
        now: 1000,
        calls: [],
        bar: OWN,
    },
    {
        name: "the page's own scan ended under the other program's: named again, nothing of ours to stop",
        events: [{ type: "tick", now: 1000 + SCAN_DURATION_MS }],
        now: 1000 + SCAN_DURATION_MS,
        calls: [],
        bar: EXTERNAL,
    },
    {
        name: "the page's own scan, its Stop refused by BlueZ: still ours, without the countdown",
        events: [
            seen(false, HELD_AT),
            want(true, HELD_AT),
            { type: "reply", adapter: HCI0, id: 0, outcome: { result: "ok" }, now: HELD_AT + 10 },
            seen(true, HELD_AT + 20),
            want(false, HELD_AT + 1000),
            { type: "reply", adapter: HCI0, id: 1, outcome: { result: "denied", error: ERROR }, now: HELD_AT + 1010 },
        ],
        now: HELD_AT + 1010,
        calls: ["start", "stop"],
        bar: HELD,
    },
    {
        name: "Scan pressed while BlueZ does not scan: the start is on the wire, the button loads",
        events: [seen(false, STARTING_AT), want(true, STARTING_AT)],
        now: STARTING_AT,
        seen: NOT_DISCOVERING,
        calls: ["start"],
        bar: STARTING,
    },
    {
        name: "Stop pressed on the page's own scan: the stop is on the wire, the button loads",
        events: [
            { type: "reply", adapter: HCI0, id: 2, outcome: { result: "ok" }, now: STARTING_AT + 10 },
            seen(true, STARTING_AT + 20),
            want(false, STARTING_AT + 1000),
        ],
        now: STARTING_AT + 1000,
        calls: ["stop"],
        bar: STOPPING,
    },
];

/** Every spinner under `root` by its place, the bar's own first. */
function spinnersOf(root: ParentNode): SpinnerPlace[] {
    return [...root.querySelectorAll(".pf-v6-c-spinner")]
        .map((spinner): SpinnerPlace => (spinner.closest("button") === null ? "bar" : "button"))
        .sort();
}

function shape(host: HTMLElement): BarShape {
    const bar = host.querySelector<HTMLElement>('[data-testid="scan-bar"]');
    if (bar === null) throw new Error("no scan bar rendered");

    return {
        ours: bar.getAttribute("data-ours"),
        items: [...bar.children].map((item) => item.textContent ?? ""),
        buttons: [...bar.querySelectorAll<HTMLButtonElement>("button[data-action]")].map(
            (button) => `${button.dataset.action}${button.disabled ? ":disabled" : ""}`,
        ),
        spinners: spinnersOf(bar),
    };
}

test("the bar names a scan another program started; a scan of the page's own stays its own, countdown or not", () => {
    using rendered = renderInto(null);
    let state: ScanState = INITIAL;
    const observed: Record<string, Pick<Stage, "calls" | "bar">> = {};

    for (const stage of STAGES) {
        const calls: CallKind[] = [];
        for (const event of stage.events) {
            const step = apply(state, event);
            state = step.state;
            calls.push(...step.effects.map((effect) => effect.effect));
        }
        const display = scanDisplay(state.entries.get(HCI0), stage.seen ?? DISCOVERING, stage.now);
        const scan = { display, error: null, start: noop, stop: noop };
        rendered.render(createElement(ScanBar, { scan, powered: true }));
        observed[stage.name] = { calls, bar: shape(rendered.host) };
    }

    expect(observed).toEqual(
        Object.fromEntries(STAGES.map((stage) => [stage.name, { calls: stage.calls, bar: stage.bar }])),
    );
});

// What drifts silently: Try again on a failed start while the adapter is off. The store refuses a Scan then (it could
// wait only for the power), so the Scan button is disabled, and a Try again would be that same refused press.
test("a failed start's alert offers Try again only while the adapter is powered; its sentence stays either way", () => {
    using rendered = renderInto(null);
    const scan = {
        display: { kind: "idle" } as const,
        error: { error: ERROR, retry: noop, dismiss: noop },
        start: noop,
        stop: noop,
    };
    const observed: Record<
        string,
        { readonly sentence: boolean; readonly tryAgain: boolean; readonly spinners: readonly SpinnerPlace[] }
    > = {};

    for (const [adapter, powered] of [
        ["off", false],
        ["on", true],
    ] as const) {
        rendered.render(createElement(ScanBar, { scan, powered }));
        const alert = rendered.host.querySelector('[data-testid="action-alert"]');
        if (alert === null) throw new Error(`no alert rendered with the adapter ${adapter}`);
        observed[adapter] = {
            sentence: alert.textContent?.includes(`Scan: ${ERROR.sentence}`) ?? false,
            tryAgain: [...alert.querySelectorAll("button")].some((button) => button.textContent === "Try again"),
            spinners: spinnersOf(rendered.host),
        };
    }

    expect(observed).toEqual({
        off: { sentence: true, tryAgain: false, spinners: [] },
        on: { sentence: true, tryAgain: true, spinners: [] },
    });
});

// BlueZ answers every start ok and Discovering never follows: the bar's failure is the no-effect one, its words
// translated when the bar reads them, not when the module loads.
test("a start BlueZ answered ok with no Discovering, up to the cap, shows the no-effect failure translated when read", async () => {
    let state: ScanState = INITIAL;
    const calls: CallKind[] = [];
    const step = (event: ScanEvent): void => {
        const next = apply(state, event);
        state = next.state;
        calls.push(...next.effects.map((effect) => effect.effect));
    };
    step(seen(false, 0));
    step(want(true, 0));
    // each ok answer opens a grace; the tick past it sends the next start, and past the last one gives up and
    // sends the cleanup stop, which is still on the wire when the bar reads the failure
    let now = 0;
    for (let id = 0; id < MAX_STARTS; id += 1) {
        step({ type: "reply", adapter: HCI0, id, outcome: { result: "ok" }, now: now + 10 });
        now += GRACE_MS + 11;
        step({ type: "tick", now });
    }
    const entry = state.entries.get(HCI0);
    const display = scanDisplay(entry, { discovering: false, powered: true }, now);
    expect(calls).toEqual(["start", "start", "start", "stop"]);
    expect(entry?.lastError).toEqual({ call: "start", error: null, final: true });
    expect(display).toEqual({ kind: "idle" });

    await gettext.withImplementation(
        (text) => `[${text}]`,
        async () => {
            const shown = scanError(HCI0, entry, display, { start: noop, stop: noop }, noop);
            expect(shown?.error).toEqual({
                sentence: "[The scan did not start.]",
                tier: "try-again",
                detail: "[Bluetooth never reported scanning.]",
            });
        },
    );
});

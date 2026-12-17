// The panel's view, without a DOM: the Open Cockpit gate (no URL, so no button, before a confirmed state supplied
// the port), a newly announced phase shown apart from the last confirmed user, the blockers' precedence where their
// conditions overlap, and the input values the developer set surviving the re-render every refresh brings.
import { expect, test } from "bun:test";

import type { Control } from "../../../../scripts/dev/fake";
import type { PanelState } from "../../../../scripts/dev/panel";
import { type StateAnswer, type View, blockerOf, cockpitUrlOf, fetchState, headerOf, inputKey, inputValueOf, mockLine, pressed, pressing, refreshesOn, withAnswer } from "../../../../scripts/dev/view";

const RUNNING: PanelState = { cockpitPort: 9690, login: "demo / secret", phase: "running", user: "root", rows: [], devices: [{ path: "/org/bluez/hci0/dev_AA", alias: "Example Mouse" }], defaultAgent: { kind: "none" } };
const UP: View = { state: RUNNING, pending: undefined, ending: false, inputs: new Map() };
/** What the lifecycle shows while it is at `phase` with nothing held. */
const AT = (phase: PanelState["phase"]) => ({ phase, retryable: false, reason: undefined });
const RUN = { action: "remove-devices" } as const;
const FAULT: Control = { id: "fault", label: "Fault", group: "Faults", run: RUN, inputs: { value: { kind: "select", options: ["none", "timeout", "refused"] } } };
const RSSI: Control = { id: "rssi", label: "RSSI", group: "Devices", run: RUN, device: "each", inputs: { value: { kind: "range", min: -100, max: 0, start: -60 } } };
const REMOVE: Control = { id: "remove-device", label: "Remove", group: "Devices", run: RUN, device: "picked" };
const MOUSE = "/org/bluez/hci0/dev_AA";
const STOP: Control = { id: "stop-container", label: "Stop the container", group: "Session", run: { action: "stop-container" } };
const RESET: Control = { id: "devices-present", label: "Reset world", group: "Page states", run: { action: "reset-world" } };
const EMPTY: Control = { id: "empty-list", label: "Empty list: every device goes", group: "Page states", run: RUN };
const HELD = { phase: "stopping", retryable: true, reason: "podman stop exited with 125" } as const;

test("Open Cockpit has no URL before a confirmed state supplied the port, and the host's own URL after", () => {
    expect([cockpitUrlOf("localhost", undefined), cockpitUrlOf("localhost", RUNNING)]).toEqual([undefined, "http://localhost:9690/bluetooth"]);
});

test("a phase announced after a running session never wears its user: the phase now, the last state confirmed apart", () => {
    expect(headerOf({ ...UP, pending: AT("running") }).session).toBe("container: running; last confirmed: session: administrator-capable");
});

// each case overlaps two conditions, so the precedence is what is pinned: a newer word supersedes an older reason
test.each<[string, View, Control, string | undefined]>([
    ["a new socket phase supersedes a stale server reason", { ...UP, pending: AT("starting") }, { ...FAULT, disabled: "the session is running now" }, "the container is starting now; its state is on its way"],
    ["a shutdown supersedes both", { ...UP, pending: AT("stopping"), ending: true }, { ...FAULT, disabled: "the session is running now" }, "the session is ending"],
    ["the stop row follows the route's table for the phase announced: refused while starting", { ...UP, pending: AT("starting") }, STOP, "the container is starting"],
    ["a container held with a reason: the stop may be tried again", { ...UP, pending: HELD }, STOP, undefined],
    ["a container held with a reason: a reset may be tried", { ...UP, pending: HELD }, RESET, undefined],
    ["a container held with a reason: an ordinary row shows the words", { ...UP, pending: HELD }, FAULT, "the container is stopping now: podman stop exited with 125; its state is on its way"],
    ["a container stopping with nothing held: a reset waits for the state", { ...UP, pending: AT("stopping") }, RESET, "the container is stopping now; its state is on its way"],
    ["the stop row with a running phase announced stays enabled, whatever the last state's reason", { ...UP, state: { ...RUNNING, phase: "absent" }, pending: AT("running") }, { ...STOP, disabled: "the container is absent" }, undefined],
    ["an ordinary row waits for the state while running is only announced", { ...UP, pending: AT("running") }, EMPTY, "the container is running now; its state is on its way"],
    ["the server's reason supersedes a missing device", { ...UP, state: { ...RUNNING, devices: [] } }, { ...REMOVE, disabled: "no adapter" }, "no adapter"],
])("blocker: %s", (_name, view, row, reason) => {
    expect(blockerOf(view, row)).toBe(reason);
});

// dbusmock's log lines are parsed once, for the clock the panel shows and for the classifier below
test("a mock-log line parses into its seconds and its text; a line without the stamp is text alone", () => {
    expect([mockLine("1700000000.123 GetManagedObjects"), mockLine("world.sh: done")]).toEqual([
        { seconds: 1700000000, text: "GetManagedObjects" },
        { seconds: undefined, text: "world.sh: done" },
    ]);
});

// dbusmock's log names every call it serves; the panel's own state fetch is one of them (GetManagedObjects), so
// a read must not fetch the state again, or the panel feeds itself for good
test.each([
    ["1700000000.123 GetManagedObjects", false],
    ["1700000000.123 Get /org/bluez/hci0 org.bluez.Adapter1.Powered", false],
    ["1700000000.123 GetAll /org/bluez/hci0 org.bluez.Adapter1", false],
    ["1700000000.123 Introspect", false],
    ["1700000000.123 RemoveDevice /org/bluez/hci0/dev_00_11_22_33_44_01", true],
    ['1700000000.123 SetAdapterProperty "hci0" "Powered" False', true],
    ["1700000000.123 emit /org/bluez/hci0 org.freedesktop.DBus.Properties.PropertiesChanged", true],
    // the fake's bookkeeping moves on every bus event and agent answer (20_pairing.py); its default agent the panel shows
    ['1700000000.123 emit /org/bluez org.freedesktop.DBus.Properties.PropertiesChanged "org.bluez.Mock" {"OwnerChangesSeen": 671} []', false],
    ['1700000000.123 emit /org/bluez org.freedesktop.DBus.Properties.PropertiesChanged "org.bluez.Mock" {"LastAgentReply": "RequestPinCode:0000"} []', false],
    ['1700000000.123 emit /org/bluez org.freedesktop.DBus.Properties.PropertiesChanged "org.bluez.Mock" {"DefaultAgent": "/org/cockpit/bluetooth/agent12"} []', true],
])("a mock-log line %j is a reason to fetch the state: %s", (line, worthy) => {
    expect(refreshesOn(mockLine(line).text)).toBe(worthy);
});

// the fetch, its status and its body read as one operation: a body that fails to read is a failure to show and retry
test.each<[string, () => Promise<Pick<Response, "ok" | "status" | "text">>, StateAnswer]>([
    ["a state", async () => Response.json(RUNNING), { kind: "state", state: RUNNING }],
    ["the session's end", async () => new Response("the session is ending", { status: 503 }), { kind: "ending" }],
    ["a server failure", async () => new Response("boom", { status: 500 }), { kind: "failure", line: "! state: 500 boom" }],
    ["a 200 whose body fails to read", async () => ({ ok: true, status: 200, text: () => Promise.reject(new TypeError("body lost")) }), { kind: "failure", line: "! state: the answer's body could not be read" }],
    ["the session's end, its body lost: the status decides", async () => ({ ok: false, status: 503, text: () => Promise.reject(new TypeError("body lost")) }), { kind: "ending" }],
    ["a fetch that throws", () => Promise.reject(new TypeError("Failed to fetch")), { kind: "failure", line: "! state: TypeError: Failed to fetch" }],
])("fetchState: %s", async (_name, get, answer) => {
    expect(await fetchState(get)).toEqual(answer);
});

test("fetchState: a 200 whose body is not JSON is a failure to show, not a thrown parse", async () => {
    const answer = await fetchState(async () => new Response("<html>", { status: 200 }));
    expect([answer.kind, answer.kind === "failure" && answer.line.startsWith("! state: SyntaxError")]).toEqual(["failure", true]);
});

// a press is one guarded request too: a refusal shows its words; a request that failed before an answer shows the
// failure, and the state fetched next says what became of it
test.each<[string, () => Promise<Pick<Response, "ok" | "status" | "text">>, Awaited<ReturnType<typeof pressed>>]>([
    ["done", async () => new Response("ok"), { kind: "ok" }],
    ["the session's end: 503 is that verdict for a press too", async () => new Response("the session is ending", { status: 503 }), { kind: "ending", line: "! Stop the container: the session is ending" }],
    ["the session's end, its body lost", async () => ({ ok: false, status: 503, text: () => Promise.reject(new TypeError("body lost")) }), { kind: "ending", line: "! Stop the container: the session is ending" }],
    ["refused with the route's words", async () => new Response("the container is starting", { status: 409 }), { kind: "failure", line: "! Stop the container: the container is starting" }],
    ["refused, the refusal's body lost", async () => ({ ok: false, status: 500, text: () => Promise.reject(new TypeError("body lost")) }), { kind: "failure", line: "! Stop the container: the answer's body could not be read" }],
    ["no answer at all", () => Promise.reject(new TypeError("Failed to fetch")), { kind: "failure", line: "! Stop the container: TypeError: Failed to fetch" }],
])("pressed: %s", async (_name, post, outcome) => {
    expect(await pressed(post, "Stop the container")).toEqual(outcome);
});

// the session's end survives a failed fetch in between: a running state confirmed, a failure, the end, the retry's
// failure; the rows stay blocked until a new state says otherwise
test("the end, once answered, holds through a failed refresh; only a new state clears it", () => {
    const failure: StateAnswer = { kind: "failure", line: "! state: 500 boom" };
    let view: View = UP;
    view = withAnswer(view, failure);
    view = withAnswer(view, { kind: "ending" });
    view = withAnswer(view, failure);
    expect([view.ending, blockerOf(view, FAULT)]).toEqual([true, "the session is ending"]);

    view = withAnswer(view, { kind: "state", state: RUNNING });
    expect([view.ending, blockerOf(view, FAULT)]).toEqual([false, undefined]);
});

test("a press answered 503 shows the end before the state refresh that follows is answered; that refresh failing leaves it set", async () => {
    const held = Promise.withResolvers<StateAnswer>();
    const shown: { ending: boolean; line: string | undefined }[] = [];
    let view: View = UP;
    const panel = {
        current: () => view,
        show: (next: View, line: string | undefined) => {
            view = next;
            shown.push({ ending: next.ending, line });
        },
    };
    // the panel's refresh applies what it fetched by view.ts's rules, as refresh.ts does
    const refresh = async () => {
        view = withAnswer(view, await held.promise);
    };
    const run = pressing("No adapter", async () => new Response("the session is ending", { status: 503 }), refresh, panel);
    await Bun.sleep(0);
    // the end is on screen while the refresh is still out
    expect(shown).toEqual([{ ending: true, line: "! No adapter: the session is ending" }]);

    held.resolve({ kind: "failure", line: "! state: 500 boom" });
    await run;
    expect([view.ending, blockerOf(view, FAULT), shown.length]).toEqual([true, "the session is ending", 1]);
});

test.each<[string, Map<string, string>, Control, string | undefined, string | undefined]>([
    ["a fault chosen before the press, kept", new Map([[inputKey(FAULT, "value"), "refused"]]), FAULT, undefined, "refused"],
    ["a chosen option the row no longer offers falls back to the row's own", new Map([[inputKey(FAULT, "value"), "gone"]]), FAULT, undefined, "none"],
    ["an RSSI set for the device, kept", new Map([[inputKey(RSSI, "value", MOUSE), "-30"]]), RSSI, MOUSE, "-30"],
    ["an RSSI set for one device is not another's", new Map([[inputKey(RSSI, "value", MOUSE), "-30"]]), RSSI, "/org/bluez/hci0/dev_BB", "-60"],
])("input value: %s", (_name, inputs, row, device, value) => {
    expect(inputValueOf({ ...UP, inputs }, row, "value", device)).toBe(value);
});

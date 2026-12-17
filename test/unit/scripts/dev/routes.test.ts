// The panel's server side driven as the browser and a probe drive it, over a session on the fake engine: the static
// alive route, the API refused once the shutdown began, the start-up discovery that yields to the session's end, and
// a press whose values name anything but the row's own inputs refused before any call (a "device" among the values
// would otherwise overwrite the placeholder the device pick fills).
import { expect, test } from "bun:test";

import type { Shown } from "../../../../scripts/dev/container";
import { Turns } from "../../../../scripts/dev/actions";
import { CONTROLS } from "../../../../scripts/dev/controls";
import type { PanelEvent } from "../../../../scripts/dev/panel";
import { Events, type World, discoverControls, route } from "../../../../scripts/dev/routes";
import { Session } from "../../../../scripts/dev/session";
import { type Fake, type Record, fakeEngine, flush, up } from "./fake-engine";
import { setRfkill } from "../../../../test/harness/container/sysfs";
import { scratchSwitch } from "./switch";

/** A world over a session on the fake engine; `exec` is the test's; the switch a restart resets is a scratch tree of the builder's own, disposed with it. */
function worldOver(exec: World["exec"]): { world: World; session: Session; fake: Fake; shown: Shown[]; published: PanelEvent[]; [Symbol.dispose]: () => void } {
    const scratch = scratchSwitch();
    const fake = fakeEngine();
    const shown: Shown[] = [];
    const published: PanelEvent[] = [];
    const session = new Session(fake.engine, () => undefined, (value) => void shown.push(value), { ms: 50, abort: new AbortController() });
    const events = new Events();
    const world: World = {
        exec,
        harness: session.harness,
        session,
        publish: (event) => {
            published.push(event);
            events.publish(event);
        },
        rfkillSwitch: scratch.entry,
        switchTurns: new Turns(),
        events,
        cockpitPort: 9690,
        login: "demo / bluetooth-demo",
        panelHtml: "/dev/null",
        panelJs: "",
        controls: [],
        startup: "pending",
    };

    return { world, session, fake, shown, published, [Symbol.dispose]: () => scratch[Symbol.dispose]() };
}

/** The reasons GET /api/state holds the rows named with, in that order; a row it does not serve is "missing". */
async function heldWith(world: World, ids: readonly string[]): Promise<(string | undefined)[]> {
    const state = (await (await route(world, new Request("http://panel/api/state"), SERVER))?.json()) as { rows: { id: string; disabled?: string }[] };
    const rows = new Map(state.rows.map((row) => [row.id, row.disabled]));

    return ids.map((id) => (rows.has(id) ? rows.get(id) : "missing"));
}

// A restart whose readiness fails, its cleanup stop refused, the state check answering running: the lifecycle is held
// with the reason; the panel hears of it as one value (the phase did not change) and the state it serves shows the
// recovery rows enabled and the ordinary rows disabled with the words.
test("a restart held after a refused cleanup: the lifecycle publishes its retryability and reason, and the state shows the recovery rows enabled", async () => {
    using over = worldOver(async () => ({ status: 0, stdout: "[]", stderr: "" }));
    const { world, session, fake, shown, published } = over;
    const { restarting, second } = await replacing(world, fake, await up(fake, session.harness));
    fake.fail(second, new Error("did not answer 200 within 120 s"));
    await flush();
    expect((await (await restarting)?.text())?.endsWith("failed; the calls pane has the error")).toBe(true);
    expect(published.filter((event) => event.kind === "call" && event.error)).toEqual([
        { kind: "call", line: "! Error: did not answer 200 within 120 s", error: true },
    ]);
    fake.stopRefused(second, new Error("podman stop exited with 125"));
    await flush();
    const before = shown.length;
    fake.stillRunning(second);
    await flush();

    expect(shown.slice(before)).toEqual([{ phase: "stopping", retryable: true, reason: "podman stop exited with 125" }]);
    expect(await heldWith(world, ["stop-container", "restart-as-root", "devices-present", "power-off"])).toEqual([undefined, undefined, undefined, "the container is stopping: podman stop exited with 125"]);
});

// A refusal is the press's answer alone: the words come back as a 409 and no event carries them, so the panel shows
// them once, from the HTTP path.
test("a removal row with org.bluez off the bus, and a power-on under a blocked switch, are refused by the route with the action's words and no event", async () => {
    using over = worldOver(async (argv) => ({ status: 0, stdout: argv.includes("list") ? JSON.stringify([{ name: "org.freedesktop.systemd1" }]) : "", stderr: "" }));
    const { world, session, fake, published } = over;
    await up(fake, session.harness);
    world.controls = CONTROLS;
    world.startup = "done";
    const emptied = await route(world, post("empty-list"), SERVER);
    setRfkill(world.rfkillSwitch, { soft: true, hard: false });
    const powered = await route(world, post("power-on"), SERVER);

    expect([emptied?.status, await emptied?.text(), powered?.status, await powered?.text()]).toEqual([
        409,
        "org.bluez is not on the bus (released?): nothing can be removed; Reset world brings it back",
        409,
        "org.bluez.Error.Blocked: Blocked through rfkill",
    ]);
    expect(published).toEqual([]);
});

const SERVER = { upgrade: () => false };

/** A press of `id` with the body given, as the panel sends it (empty by default). */
function post(id: string, body: object = {}): Request {
    return new Request(`http://panel/api/call/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

const KEYBOARD = "/org/bluez/hci0/dev_00_11_22_33_44_01";
const HEADSET = "/org/bluez/hci0/dev_00_11_22_33_44_02";
const PICKS = { operation: "Connect", error: "org.bluez.Error.Busy" };

// fillCall fills `$<name>` for every name in `values` after the device's own placeholders, so a "device" among them
// would send the call to another device than the one picked; the route lets only the row's declared names through
test.each([
    ["the device pick overridden from the body", { device: KEYBOARD, values: { ...PICKS, device: HEADSET } }, 400, `values names "device", which fail-device has no input of`, []],
    ["a name the row has no input of", { device: KEYBOARD, values: { ...PICKS, bogus: "x" } }, 400, `values names "bogus", which fail-device has no input of`, []],
    ["the declared names alone", { device: KEYBOARD, values: PICKS }, 200, "ok", [`FailNext ssss ${KEYBOARD} Connect org.bluez.Error.Busy Simulated by the dev panel`]],
])("a press with %s: the answer, and the calls made", async (_name, body, status, text, calls) => {
    const made: string[] = [];
    using over = worldOver(async (argv) => {
        if (argv.includes("call")) made.push(argv.slice(argv.indexOf("call") + 4).join(" "));
        return { status: 0, stdout: argv.includes("list") ? JSON.stringify([{ name: "org.bluez" }]) : "", stderr: "" };
    });
    const { world, session, fake } = over;
    await up(fake, session.harness);
    world.controls = CONTROLS;
    world.startup = "done";

    const answer = await route(world, post("fail-device", body), SERVER);

    expect([answer?.status, await answer?.text(), made]).toEqual([status, text, calls]);
});

// A browser sends a form or text POST to any origin without asking first; a JSON content type, like any type outside
// the form kinds, makes it ask, and this server answers no preflight. A press with a form or text media type, even with
// a JSON body, is refused and calls nothing.
test("a press whose content type is not application/json is refused before its body is read", async () => {
    const made: string[] = [];
    using over = worldOver(async (argv) => {
        if (argv.includes("call")) made.push(argv.slice(argv.indexOf("call") + 4).join(" "));
        return { status: 0, stdout: argv.includes("list") ? JSON.stringify([{ name: "org.bluez" }]) : "", stderr: "" };
    });
    const { world, session, fake } = over;
    await up(fake, session.harness);
    world.controls = CONTROLS;
    world.startup = "done";
    const body = JSON.stringify({ device: KEYBOARD, values: PICKS });
    const text = new Request("http://panel/api/call/fail-device", { method: "POST", headers: { "content-type": "text/plain" }, body });
    const bare = new Request("http://panel/api/call/fail-device", { method: "POST", body });

    const answers = await Promise.all([text, bare].map(async (request) => (await route(world, request, SERVER))?.status));

    expect([answers, made]).toEqual([[415, 415], []]);
});

test("a press whose engine call fails on the way: the answer says so, the calls pane carries the error", async () => {
    using over = worldOver(async (argv) => {
        if (argv.includes("call")) throw new Error("engine fell over");
        return { status: 0, stdout: argv.includes("list") ? JSON.stringify([{ name: "org.bluez" }]) : "", stderr: "" };
    });
    const { world, session, fake, published } = over;
    await up(fake, session.harness);
    world.controls = CONTROLS;
    world.startup = "done";

    const answer = await route(world, post("fail-device", { device: KEYBOARD, values: PICKS }), SERVER);

    expect([answer?.status, await answer?.text()]).toEqual([500, "fail-device failed; the calls pane has the error"]);
    expect(published.filter((event) => event.kind === "call" && event.error)).toEqual([
        { kind: "call", line: "! Error: engine fell over", error: true },
    ]);
});

/**
 * The restart to the limited user pressed on a discovered world with `first` running, taken as far as the
 * replacement's creation: the first container stopped and gone, the second created but not yet answering. The press
 * stays outstanding; the test decides how the second answers.
 */
async function replacing(world: World, fake: Fake, first: Record): Promise<{ restarting: Promise<Response | undefined>; second: Record }> {
    world.controls = CONTROLS;
    world.startup = "done";
    const restarting = route(world, post("restart-as-limited"), SERVER);
    await flush();
    fake.stopOk(first);
    await flush();
    fake.die(first, 0);
    await flush();
    const second = fake.current();
    fake.create(second);
    await flush();

    return { restarting, second };
}

// The stop row during a restart held in starting: the route answers 409 from the session rows' table, and the state
// it serves disables the row with the same words, so the panel never offers a stop the route refuses.
test("a restart held in starting: the stop is refused with the table's words, and the state shows the row disabled with them", async () => {
    using over = worldOver(async () => ({ status: 0, stdout: "[]", stderr: "" }));
    const { world, session, fake } = over;
    const { restarting, second } = await replacing(world, fake, await up(fake, session.harness));
    expect(session.harness.phase).toBe("starting");

    const refused = await route(world, post("stop-container"), SERVER);
    expect([refused?.status, await refused?.text(), await heldWith(world, ["stop-container"])]).toEqual([409, "the container is starting", ["the container is starting"]]);

    fake.answer(second);
    expect(await (await restarting)?.text()).toBe("ok");
});

test("the alive route answers without the engine; the API answers 503 once the shutdown began", async () => {
    using over = worldOver(() => Promise.reject(new Error("the engine must not be asked")));
    const { world, session } = over;

    const alive = await route(world, new Request("http://127.0.0.1:9691/alive"), SERVER);
    expect([alive?.status, await alive?.text()]).toEqual([200, "ok"]);
    const state = await route(world, new Request("http://127.0.0.1:9691/api/state"), SERVER);
    expect(state?.status).toBe(200);

    void session.begin();
    const refused = await route(world, new Request("http://127.0.0.1:9691/api/state"), SERVER);
    const pressed = await route(world, new Request("http://127.0.0.1:9691/api/call/add-mouse", { method: "POST", body: "{}" }), SERVER);
    expect([refused?.status, await refused?.text(), pressed?.status]).toEqual([503, "the session is ending", 503]);
    // nothing ran, so the end is clean
    expect(await session.done).toBe(0);
});

test("the start-up discovery yields to the session's end when the first bus listing stalls", async () => {
    const stalled = new Promise<never>(() => undefined);
    using over = worldOver(() => stalled);
    const { world, session } = over;
    world.controls = [...CONTROLS];

    const discovery = discoverControls(world);
    await flush();
    void session.begin();

    expect(await discovery).toBe(await session.done);
});

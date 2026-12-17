// The host actions, against a simulated container bus. The page states and the reset start from one baseline, so each
// leaves the same activation, ownership, unit, adapter power and switch bits whatever state came before (every pair
// below); devices and discovery are outside that guarantee. The name is claimed and the switch cleared before any
// adapter is added or powered; a switch flip writes the host side of the sysfs tree and powers the adapter the way
// bluetoothd would report it; the session rows go to the lifecycle driver in order.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { rfkillBits, setRfkill } from "../../../../test/harness/container/sysfs";
import { type Actor, runAction, Turns } from "../../../../scripts/dev/actions";
import { type ActionRow, callsOf, CONTROLS, isAction } from "../../../../scripts/dev/controls";
import { busctlArgv } from "../../../../scripts/dev/fake";
import type { Outcome } from "../../../../scripts/dev/util";
import { scratchSwitch } from "./switch";

const BLUEZ = "org.bluez";
const SYSTEMD = "org.freedesktop.systemd1";
/** The bus's system services directory: a service file there makes its name activatable once the bus (re)reads the directory. */
const ACTIVATION = "/usr/share/dbus-1/system-services/org.bluez.service";

function rowOf(id: string): ActionRow {
    const row = CONTROLS.find((control) => control.id === id);
    if (row === undefined || !isAction(row.run)) throw new Error(`no action row ${id}`);

    return { ...row, run: row.run };
}

function ok(stdout = ""): Outcome {
    return { status: 0, stdout, stderr: "" };
}

/** The managed objects of a world with these adapters, as busctl --json=short prints them. */
function inventoryOf(adapters: readonly string[]): string {
    return JSON.stringify({ data: [Object.fromEntries(adapters.map((name) => [`/org/bluez/${name}`, { "org.bluez.Adapter1": {} }]))] });
}

/** What the world holds, moved by the commands the actions make: the activation file and the bus's view of it, the name, the unit, the adapters and the switch. */
interface Sim {
    /** where org.bluez's activation file sits now */
    file: string;
    /** the bus's view of it, as of its last reload */
    activatable: boolean;
    owned: boolean;
    claimWorks: boolean;
    unit: Record<string, string>;
    /** the unit's properties as ReleaseName found them */
    unitAtRelease: Record<string, string> | undefined;
    adapters: string[];
    powered: Record<string, boolean>;
    powerState: Record<string, string>;
}

/** One command the simulated container answers: whether this is it, and what it does to the world. */
interface Step {
    readonly matches: (argv: readonly string[]) => boolean;
    readonly answer: (sim: Sim, argv: readonly string[]) => Outcome;
}

const has = (word: string) => (argv: readonly string[]) => argv.includes(word);

const namesListed = (names: readonly string[]): Outcome => ok(JSON.stringify(names.map((name) => ({ name }))));

/** The container's commands the actions make, as the world moves under them; anything else is answered with an empty reply. */
const STEPS: readonly Step[] = [
    {
        // a shell script: `mv FROM TO` moves the file when it is at FROM, and ReloadConfig makes the bus read the directory again
        matches: (argv) => argv[0] === "sh" && argv[1] === "-ec",
        answer: (sim, argv) => {
            const script = argv[2] ?? "";
            const move = /mv (\S+) ([^\s;]+)/.exec(script);
            if (move !== null && sim.file === move[1]) sim.file = move[2] ?? sim.file;
            if (script.includes("ReloadConfig")) sim.activatable = sim.file === ACTIVATION;
            return ok();
        },
    },
    { matches: has("--activatable"), answer: (sim) => namesListed(sim.activatable ? [BLUEZ, "org.freedesktop.DBus"] : ["org.freedesktop.DBus"]) },
    { matches: has("--acquired"), answer: (sim) => namesListed(sim.owned ? [BLUEZ, SYSTEMD] : [SYSTEMD]) },
    {
        matches: has("emit"),
        answer: (sim) => {
            sim.owned = sim.claimWorks;
            return ok();
        },
    },
    {
        matches: has("ReleaseName"),
        answer: (sim) => {
            sim.owned = false;
            sim.unitAtRelease = { ...sim.unit };
            return ok();
        },
    },
    {
        matches: has("UpdateProperties"),
        answer: (sim, argv) => {
            const at = argv.indexOf("org.freedesktop.systemd1.Unit");
            for (let entry = 0; entry < Number(argv[at + 1]); entry += 1) {
                sim.unit[argv[at + 2 + 3 * entry] ?? ""] = argv[at + 4 + 3 * entry] ?? "";
            }
            return ok();
        },
    },
    {
        matches: has("SetAdapterProperty"),
        answer: (sim, argv) => {
            const at = argv.indexOf("SetAdapterProperty");
            const [adapter, name, value] = [argv[at + 2] ?? "", argv[at + 3], argv[at + 5] ?? ""];
            if (name === "Powered") sim.powered[adapter] = value === "true";
            if (name === "PowerState") sim.powerState[adapter] = value;
            return ok();
        },
    },
    {
        matches: has("AddAdapter"),
        answer: (sim, argv) => {
            const name = argv[argv.indexOf("AddAdapter") + 2] ?? "";
            sim.adapters.push(name);
            sim.powered[name] = true;
            return ok();
        },
    },
    { matches: has("GetManagedObjects"), answer: (sim) => ok(inventoryOf(sim.adapters)) },
];

/**
 * A container bus that keeps the world the commands move: the activation file and the bus's view of it, the name's
 * owner (ClaimName brings it back when `claimWorks`), the unit's properties, the adapters and their power.
 */
function busWith(start: { owned?: boolean; adapters?: string[]; claimWorks?: boolean } = {}) {
    // the builder owns the actor's switch (one scratch tree, disposed with the bus), so no test writes a switch anywhere else
    const scratch = scratchSwitch();
    const adapters = start.adapters ?? ["hci0"];
    const sim: Sim = {
        file: ACTIVATION,
        activatable: true,
        owned: start.owned ?? true,
        claimWorks: start.claimWorks ?? true,
        unit: { LoadState: "loaded", ActiveState: "inactive" },
        unitAtRelease: undefined,
        adapters: [...adapters],
        powered: Object.fromEntries(adapters.map((name) => [name, true])),
        powerState: {},
    };
    const commands: string[][] = [];
    const log: string[] = [];
    const steps: string[] = [];
    const actor: Actor = {
        exec: async (argv): Promise<Outcome> => {
            commands.push([...argv]);
            return STEPS.find((step) => step.matches(argv))?.answer(sim, argv) ?? ok();
        },
        harness: {
            stop: async () => void steps.push("stop"),
            start: async (user) => void steps.push(`start ${user}`),
        },
        publish: (event) => void log.push("line" in event ? event.line : event.kind),
        rfkillSwitch: scratch.entry,
        switchTurns: new Turns(),
    };

    return {
        actor,
        commands,
        log,
        steps,
        sim,
        entry: scratch.entry,
        /** the world as it stands: what the page would read of it, and the switch */
        snapshot: () => ({ activatable: sim.activatable, owned: sim.owned, unit: { ...sim.unit }, powered: { ...sim.powered }, powerState: { ...sim.powerState }, switch: rfkillBits(scratch.entry) }),
        [Symbol.dispose]: () => scratch[Symbol.dispose](),
    };
}

/** The commands as one line each, the busctl prefix dropped. */
function calls(commands: string[][]): string[] {
    return commands.map((argv) => (argv[0] === "busctl" ? argv.slice(3).join(" ") : argv.join(" ")));
}

/** The `busctl -- call` commands among `commands`, from the bus name on, as the advertised calls render through busctlArgv. */
function recordedCalls(commands: string[][]): string[] {
    return commands.filter((argv) => argv[2] === "--" && argv[3] === "call").map((argv) => argv.slice(4).join(" "));
}

const STATES = ["ready-again", "service-stopped", "not-installed", "radio-off"] as const;
const UNBLOCKED = { soft: false, hard: false };
const RUNNING = { LoadState: "loaded", ActiveState: "active" };
// hci0's PowerState is never written: its switch tells its block (the page's Unblock clears that soft bit alone); hci1 has no switch
const ALL_ON = { powered: { hci0: true, hci1: true }, powerState: { hci1: "on" } };
// The world each state row leaves, whatever state the world was in: what the page reads of it, and the switch.
const ENDS = {
    "ready-again": { activatable: true, owned: true, unit: RUNNING, ...ALL_ON, switch: UNBLOCKED },
    "service-stopped": { activatable: true, owned: false, unit: { LoadState: "loaded", ActiveState: "inactive" }, ...ALL_ON, switch: UNBLOCKED },
    "not-installed": { activatable: false, owned: false, unit: { LoadState: "not-found", ActiveState: "inactive" }, ...ALL_ON, switch: UNBLOCKED },
    "radio-off": { activatable: true, owned: true, unit: RUNNING, powered: { hci0: false, hci1: false }, powerState: { hci1: "off-blocked" }, switch: { soft: true, hard: false } },
} as const;

// Every state from every other: the same end whatever came before, with two adapters so the radio rows move both
test.each(STATES.flatMap((from) => STATES.map((to) => [`${from} then ${to}`, from, to] as const)))("%s leaves the world the second state's", async (_name, from, to) => {
    using bus = busWith({ adapters: ["hci0", "hci1"] });

    await runAction(bus.actor, rowOf(from));
    await runAction(bus.actor, rowOf(to));

    expect(bus.snapshot()).toEqual(ENDS[to]);
});

// The calls a row advertises (callsOf: the gate's and the signature census's list) are the ones its run makes, names,
// arguments and order alike, in the world the advertised list is written for: hci1 present, hci0 to be re-added. A
// step added to the executor or to the advertised list alone fails here.
test.each([...STATES, "devices-present"])("%s makes exactly the calls it advertises, in order", async (id) => {
    using bus = busWith({ adapters: ["hci1"] });
    const row = rowOf(id);

    await runAction(bus.actor, row);

    expect(recordedCalls(bus.commands)).toEqual(callsOf(row).map((call) => busctlArgv(call, {}).slice(4).join(" ")));
});

test("Ready again from a released name, no adapter and a blocked switch: the name claimed and the switch cleared before the adapter is added, the unit set after it, and the adapter powered last", async () => {
    using bus = busWith({ owned: false, adapters: [] });
    setRfkill(bus.entry, { soft: true, hard: true });
    // each world-changing command with the switch's bits as it found them
    const seen: string[] = [];
    const watching: Actor = {
        ...bus.actor,
        exec: async (argv) => {
            const mark = ["emit", "AddAdapter", "UpdateProperties", "SetAdapterProperty"].find((word) => argv.includes(word));
            if (mark !== undefined) {
                const bits = rfkillBits(bus.entry);
                seen.push(`${mark} ${Number(bits.soft)}${Number(bits.hard)}`);
            }
            return bus.actor.exec(argv);
        },
    };

    await runAction(watching, rowOf("ready-again"));

    expect(seen).toEqual(["emit 11", "AddAdapter 00", "UpdateProperties 00", "SetAdapterProperty 00"]);
    expect(bus.snapshot()).toEqual({ ...ENDS["ready-again"], powered: { hci0: true }, powerState: {} });
});

test.each([
    ["service-stopped", { LoadState: "loaded", ActiveState: "inactive" }],
    ["not-installed", { LoadState: "not-found", ActiveState: "inactive" }],
])("%s releases the name once, after the baseline claimed it, with the unit already %p", async (id, unit) => {
    using bus = busWith({ owned: false });

    await runAction(bus.actor, rowOf(id));

    const made = calls(bus.commands);
    const claim = made.findIndex((line) => line.includes("ClaimName"));
    const releases = made.filter((line) => line.includes("ReleaseName"));
    expect([claim >= 0 && claim < made.findIndex((line) => line.includes("ReleaseName")), releases.length, bus.sim.unitAtRelease]).toEqual([true, 1, unit]);
});

test.each([
    ["not-installed", true, "still activatable"],
    ["ready-again", false, "not activatable"],
])("%s with a bus whose activatable names disagree after the reload (listing org.bluez: %p) fails the step with the reading", async (id, listed, reading) => {
    using bus = busWith();
    const stuck: Actor = {
        ...bus.actor,
        exec: async (argv) => (argv.includes("--activatable") ? namesListed(listed ? [BLUEZ] : []) : bus.actor.exec(argv)),
    };

    await expect(runAction(stuck, rowOf(id))).rejects.toThrow(`${reading} after ReloadConfig`);
});

test("a reset after the panel released org.bluez claims the name back before the Reset, puts the unit back to its start-up state, re-runs the scripts and clears the switch", async () => {
    using bus = busWith({ owned: false });
    const { actor, commands, log, entry } = bus;
    setRfkill(entry, { soft: true, hard: true });

    await runAction(actor, rowOf("devices-present"));

    const made = calls(commands);
    const claim = made.findIndex((line) => line.includes("ClaimName"));
    const reset = made.findIndex((line) => line.includes("org.freedesktop.DBus.Mock Reset"));
    const scripts = made.indexOf("sh /world.sh");
    expect([claim >= 0 && claim < reset && reset < scripts, bus.sim.unit, log.at(-1)]).toEqual([true, { LoadState: "loaded", ActiveState: "inactive" }, "built"]);
    expect([readFileSync(join(entry, "soft"), "utf8"), readFileSync(join(entry, "hard"), "utf8")]).toEqual(["0\n", "0\n"]);
});

test("a reset with org.bluez on the bus sends no ClaimName; a name that does not come back fails the press", async () => {
    using present = busWith();
    const row = rowOf("devices-present");
    await runAction(present.actor, row);
    expect(calls(present.commands).filter((line) => line.includes("emit"))).toEqual([]);

    using deaf = busWith({ owned: false, claimWorks: false });
    await expect(runAction(deaf.actor, row)).rejects.toThrow("did not come back");
    expect(calls(deaf.commands).filter((line) => line.includes("Reset") || line.includes("ActiveState"))).toEqual([]);
});

test.each([
    ["rfkill-soft-block", "1\n", "0\n", false],
    ["rfkill-hard-block", "0\n", "1\n", false],
    ["rfkill-unblock", "0\n", "0\n", true],
] as const)("%s: soft %s, hard %s written before the call; hci0 Powered %p, its PowerState left to the switch", async (id, soft, hard, powered) => {
    using bus = busWith();
    const { actor, commands, entry } = bus;
    // from a blocked switch and the opposite power, so an unblock that writes nothing would show
    setRfkill(entry, { soft: true, hard: true });
    bus.sim.powered.hci0 = !powered;
    // the switch as the bus call finds it: written already, the way rfkill precedes bluetoothd's Powered change
    let atTheCall: string[] = [];
    const watching: Actor = {
        ...actor,
        exec: async (argv) => {
            if (argv.includes("SetAdapterProperty")) {
                atTheCall = [readFileSync(join(entry, "soft"), "utf8"), readFileSync(join(entry, "hard"), "utf8")];
            }
            return actor.exec(argv);
        },
    };

    await runAction(watching, rowOf(id));

    expect([atTheCall, readFileSync(join(entry, "soft"), "utf8"), readFileSync(join(entry, "hard"), "utf8")]).toEqual([[soft, hard], soft, hard]);
    expect([calls(commands).length, bus.sim.powered.hci0, "hci0" in bus.sim.powerState]).toEqual([1, powered, false]);
});

/** The fake's refusal of a Powered change with no adapter. */
const NO_ADAPTER: Outcome = { status: 1, stdout: "", stderr: "org.bluez.Mock.NoSuchAdapter: Adapter hci0 does not exist." };

test("a switch flip the fake refuses (no adapter) puts the bits back before the press hears of it", async () => {
    using bus = busWith();
    const { actor, entry } = bus;
    // hard on, soft off: a soft block writes both, so a restore that forgot one would show
    setRfkill(entry, { soft: false, hard: true });
    const refusing: Actor = {
        ...actor,
        exec: async (argv) => (argv.includes("SetAdapterProperty") ? NO_ADAPTER : actor.exec(argv)),
    };

    await expect(runAction(refusing, rowOf("rfkill-soft-block"))).rejects.toThrow("Adapter hci0 does not exist");
    expect([readFileSync(join(entry, "soft"), "utf8"), readFileSync(join(entry, "hard"), "utf8")]).toEqual(["0\n", "1\n"]);
});

/** `actor` with every adapter property call held until the test answers it (in the order made), so presses overlap by the test's hand. */
function heldCalls(actor: Actor): { holding: Actor; answers: ((outcome: Outcome) => void)[] } {
    const answers: ((outcome: Outcome) => void)[] = [];
    const holding: Actor = {
        ...actor,
        exec: (argv) =>
            argv.includes("SetAdapterProperty")
                ? new Promise<Outcome>((resolve) => {
                      answers.push(resolve);
                  })
                : actor.exec(argv),
    };

    return { holding, answers };
}

// Two presses at the switch at once, both refused: serialized, each restores the bits it found, which are the bits
// before any press; interleaved, the second would put the first's provisional bits back and the switch would end 1/0.
test("two overlapping refused rfkill presses take the switch in turn and leave it as it was: 0/0", async () => {
    using bus = busWith();
    const { entry } = bus;
    const { holding, answers } = heldCalls(bus.actor);

    const soft = runAction(holding, rowOf("rfkill-soft-block"));
    const hard = runAction(holding, rowOf("rfkill-hard-block"));
    await Bun.sleep(0);
    // the second press waits its turn: one call out, the switch showing the first press alone
    expect([answers.length, rfkillBits(entry)]).toEqual([1, { soft: true, hard: false }]);
    answers[0]?.(NO_ADAPTER);
    await expect(soft).rejects.toThrow("Adapter hci0 does not exist");
    await Bun.sleep(0);
    expect([answers.length, rfkillBits(entry)]).toEqual([2, { soft: false, hard: true }]);
    answers[1]?.(NO_ADAPTER);
    await expect(hard).rejects.toThrow("Adapter hci0 does not exist");

    expect(rfkillBits(entry)).toEqual({ soft: false, hard: false });
});

// A press held in flight, then a restart or Reset world: their switch write waits its turn, so the press's rollback
// (to the bits before it) lands first and the switch ends unblocked; written at once, the rollback would land after
// it and the switch would end hard-blocked. The reset's baseline powers hci0 (one property write), answered too.
test.each([
    ["a restart", "restart-as-limited", ["stop"], ["stop", "start limited"], 0],
    ["Reset world", "devices-present", [], [], 1],
])("a held rfkill press, then %s: its switch write waits for the press's turn, and the switch ends 0/0", async (_name, id, meanwhile, after, heldWrites) => {
    using bus = busWith();
    const { entry, steps } = bus;
    setRfkill(entry, { soft: false, hard: true });
    const { holding, answers } = heldCalls(bus.actor);

    const press = runAction(holding, rowOf("rfkill-soft-block"));
    const other = runAction(holding, rowOf(id));
    await Bun.sleep(0);
    // the other action got as far as the switch and waits there; the press's bits (a soft block writes both) still stand
    expect([steps, rfkillBits(entry)]).toEqual([meanwhile, { soft: true, hard: false }]);
    answers[0]?.(NO_ADAPTER);
    await expect(press).rejects.toThrow("Adapter hci0 does not exist");
    for (let answered = 0; answered < heldWrites; answered += 1) {
        await Bun.sleep(0);
        answers[1 + answered]?.(ok());
    }
    await other;

    expect([steps, rfkillBits(entry)]).toEqual([after, { soft: false, hard: false }]);
});

test("a power-on while the switch holds a block is refused in BlueZ's words, with no bus call", async () => {
    using bus = busWith();
    const { actor, commands, log, entry } = bus;
    setRfkill(entry, { soft: false, hard: true });

    await expect(runAction(actor, rowOf("power-on"))).rejects.toThrow("org.bluez.Error.Blocked: Blocked through rfkill");
    expect([calls(commands), log]).toEqual([[], []]);

    // unblocked, the power-on powers hci0 and leaves its PowerState to the switch
    setRfkill(entry, { soft: false, hard: false });
    bus.sim.powered.hci0 = false;
    await runAction(actor, rowOf("power-on"));
    expect([calls(commands).length, bus.sim.powered.hci0, "hci0" in bus.sim.powerState]).toEqual([1, true, false]);
});

test("a restart puts the switch back to its start state before the new session starts: the start finds it unblocked", async () => {
    using bus = busWith();
    const { actor, entry, steps } = bus;
    setRfkill(entry, { soft: true, hard: true });
    // the bits as the new session's start finds them
    let atTheStart: { soft: boolean; hard: boolean } | undefined;
    const watching: Actor = {
        ...actor,
        harness: {
            ...actor.harness,
            start: async (user) => {
                atTheStart = rfkillBits(entry);
                await actor.harness.start(user);
            },
        },
    };

    await runAction(watching, rowOf("restart-as-limited"));
    expect([atTheStart, steps]).toEqual([{ soft: false, hard: false }, ["stop", "start limited"]]);
});

const TWO_ADAPTERS = {
    data: [
        {
            "/org/bluez/hci0": { "org.bluez.Adapter1": {} },
            "/org/bluez/hci1": { "org.bluez.Adapter1": {} },
            "/org/bluez/hci0/dev_00_11_22_33_44_01": { "org.bluez.Device1": {} },
            "/org/bluez/hci1/dev_00_11_22_33_44_02": { "org.bluez.Device1": {} },
        },
    ],
};

/** The actor's bus answering GetManagedObjects with `objects`. */
function listing(actor: Actor, objects: unknown): Actor {
    return { ...actor, exec: async (argv) => (argv.includes("GetManagedObjects") ? ok(JSON.stringify(objects)) : actor.exec(argv)) };
}

test("Empty list removes each device on its own adapter, hci1's included", async () => {
    using bus = busWith();
    await runAction(listing(bus.actor, TWO_ADAPTERS), rowOf("empty-list"));
    expect(calls(bus.commands).filter((line) => line.includes("RemoveDevice"))).toEqual([
        `call ${BLUEZ} /org/bluez/hci0 org.bluez.Adapter1 RemoveDevice o /org/bluez/hci0/dev_00_11_22_33_44_01`,
        `call ${BLUEZ} /org/bluez/hci1 org.bluez.Adapter1 RemoveDevice o /org/bluez/hci1/dev_00_11_22_33_44_02`,
    ]);
});

test.each(["empty-list", "no-adapter"])("%s with org.bluez off the bus is refused with one line and removes nothing; an empty inventory under the name is nothing to remove", async (id) => {
    using released = busWith({ owned: false });
    await expect(runAction(released.actor, rowOf(id))).rejects.toThrow("org.bluez is not on the bus");
    expect([calls(released.commands).filter((line) => line.includes("Remove")), released.log]).toEqual([[], []]);

    using owned = busWith();
    await runAction(listing(owned.actor, { data: [{}] }), rowOf(id));
    expect(calls(owned.commands).filter((line) => line.includes("Remove"))).toEqual([]);
});

test("No adapter removes every adapter present, not hci0 alone", async () => {
    using bus = busWith();
    await runAction(listing(bus.actor, TWO_ADAPTERS), rowOf("no-adapter"));
    expect(calls(bus.commands).filter((line) => line.includes("RemoveAdapterWithDevices"))).toEqual([
        `call ${BLUEZ} / org.bluez.Mock RemoveAdapterWithDevices s hci0`,
        `call ${BLUEZ} / org.bluez.Mock RemoveAdapterWithDevices s hci1`,
    ]);
});

test("the session rows go to the driver: a stop, or a stop then a start as the user asked", async () => {
    using bus = busWith();
    const { actor, steps } = bus;
    const stop = rowOf("stop-container");
    const restart = rowOf("restart-as-limited");

    await runAction(actor, stop);
    await runAction(actor, restart);

    expect(steps).toEqual(["stop", "stop", "start limited"]);
});

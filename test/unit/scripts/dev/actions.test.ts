// The host actions, against a fake container bus: a reset reaches the mock again after a released name, resets the
// BlueZ mock and puts the unit back before the scripts; a switch flip writes the host side of the sysfs tree and powers
// the adapter the way bluetoothd would report it; the session rows go to the lifecycle driver in order.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { rfkillBits, setRfkill } from "../../../../test/harness/container/sysfs";
import { type Actor, runAction, Turns } from "../../../../scripts/dev/actions";
import { type ActionRow, CONTROLS, isAction } from "../../../../scripts/dev/controls";
import type { Outcome } from "../../../../scripts/dev/util";
import { scratchSwitch } from "./switch";

const BLUEZ = "org.bluez";
const SYSTEMD = "org.freedesktop.systemd1";

function rowOf(id: string): ActionRow {
    const row = CONTROLS.find((control) => control.id === id);
    if (row === undefined || !isAction(row.run)) throw new Error(`no action row ${id}`);

    return { ...row, run: row.run };
}

/**
 * A container bus whose busctl answers from `names` (the owners now) and a journal of every command; a ClaimName
 * emit puts org.bluez back when `claimWorks`.
 */
function busWith(names: string[], claimWorks = true) {
    // the builder owns the actor's switch (one scratch tree, disposed with the bus), so no test writes a switch anywhere else
    const scratch = scratchSwitch();
    const commands: string[][] = [];
    const log: string[] = [];
    const steps: string[] = [];
    const actor: Actor = {
        exec: async (argv): Promise<Outcome> => {
            commands.push([...argv]);
            if (argv.join(" ").includes("list --acquired")) {
                return { status: 0, stdout: JSON.stringify(names.map((name) => ({ name }))), stderr: "" };
            }

            if (argv.includes("emit")) {
                if (claimWorks) names.push(BLUEZ);
                return { status: 0, stdout: "", stderr: "" };
            }

            return { status: 0, stdout: "", stderr: "" };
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
        entry: scratch.entry,
        [Symbol.dispose]: () => scratch[Symbol.dispose](),
    };
}

/** The commands as one line each, the busctl prefix dropped. */
function calls(commands: string[][]): string[] {
    return commands.map((argv) => (argv[0] === "busctl" ? argv.slice(3).join(" ") : argv.join(" ")));
}

test("a reset after the panel released org.bluez claims the name back first, resets the BlueZ mock, puts the unit back, re-runs the scripts and clears the switch", async () => {
    using bus = busWith([SYSTEMD]);
    const { actor, commands, log, entry } = bus;
    setRfkill(entry, { soft: true, hard: true });
    const row = rowOf("devices-present");

    await runAction(actor, row);

    expect(calls(commands)).toEqual([
        "list --acquired --no-legend",
        "emit / org.bluez.Mock ClaimName",
        "list --acquired --no-legend",
        `call ${BLUEZ} / org.freedesktop.DBus.Mock Reset`,
        `call ${SYSTEMD} /org/freedesktop/systemd1/unit/bluetooth_service org.freedesktop.DBus.Mock UpdateProperties sa{sv} org.freedesktop.systemd1.Unit 1 ActiveState s inactive`,
        "sh /world.sh",
    ]);
    expect(log.at(-1)).toBe("built");
    expect([readFileSync(join(entry, "soft"), "utf8"), readFileSync(join(entry, "hard"), "utf8")]).toEqual(["0\n", "0\n"]);
});

test("a reset with org.bluez on the bus sends no ClaimName; a name that does not come back fails the press", async () => {
    using present = busWith([BLUEZ, SYSTEMD]);
    const row = rowOf("devices-present");
    await runAction(present.actor, row);
    expect(calls(present.commands).filter((line) => line.includes("emit"))).toEqual([]);

    using deaf = busWith([SYSTEMD], false);
    await expect(runAction(deaf.actor, row)).rejects.toThrow("did not come back");
    expect(calls(deaf.commands).filter((line) => line.includes("Reset") || line.includes("ActiveState"))).toEqual([]);
});

test.each([
    ["rfkill-soft-block", "1\n", "0\n", "false"],
    ["rfkill-hard-block", "0\n", "1\n", "false"],
    ["rfkill-unblock", "0\n", "0\n", "true"],
])("%s: soft %s, hard %s written before the call, Powered %s", async (id, soft, hard, powered) => {
    using bus = busWith([BLUEZ]);
    const { actor, commands, entry } = bus;
    // from a blocked switch, so an unblock that writes nothing would show
    setRfkill(entry, { soft: true, hard: true });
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
    expect(calls(commands)).toEqual([`call ${BLUEZ} /org/bluez org.bluez.Mock SetAdapterProperty ssv hci0 Powered b ${powered}`]);
});

/** The fake's refusal of a Powered change with no adapter. */
const NO_ADAPTER: Outcome = { status: 1, stdout: "", stderr: "org.bluez.Mock.NoSuchAdapter: Adapter hci0 does not exist." };

test("a switch flip the fake refuses (no adapter) puts the bits back before the press hears of it", async () => {
    using bus = busWith([BLUEZ]);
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

/** `actor` with every Powered call held until the test answers it (in the order made), so presses overlap by the test's hand. */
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
    using bus = busWith([BLUEZ]);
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
// it and the switch would end hard-blocked.
test.each([
    ["a restart", "restart-as-limited", ["stop"], ["stop", "start limited"]],
    ["Reset world", "devices-present", [], []],
])("a held rfkill press, then %s: its switch write waits for the press's turn, and the switch ends 0/0", async (_name, id, meanwhile, after) => {
    using bus = busWith([BLUEZ]);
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
    await other;

    expect([steps, rfkillBits(entry)]).toEqual([after, { soft: false, hard: false }]);
});

test("a power-on while the switch holds a block is refused in BlueZ's words, with no bus call", async () => {
    using bus = busWith([BLUEZ]);
    const { actor, commands, log, entry } = bus;
    setRfkill(entry, { soft: false, hard: true });

    await expect(runAction(actor, rowOf("power-on"))).rejects.toThrow("org.bluez.Error.Blocked: Blocked through rfkill");
    expect([calls(commands), log]).toEqual([[], []]);

    // unblocked, the power-on is the one Powered call
    setRfkill(entry, { soft: false, hard: false });
    await runAction(actor, rowOf("power-on"));
    expect(calls(commands)).toEqual([`call ${BLUEZ} /org/bluez org.bluez.Mock SetAdapterProperty ssv hci0 Powered b true`]);
});

test("a restart puts the switch back to its start state before the new session starts: the start finds it unblocked", async () => {
    using bus = busWith([BLUEZ]);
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
    return { ...actor, exec: async (argv) => (argv.includes("GetManagedObjects") ? { status: 0, stdout: JSON.stringify(objects), stderr: "" } : actor.exec(argv)) };
}

test("Empty list removes each device on its own adapter, hci1's included", async () => {
    using bus = busWith([BLUEZ]);
    await runAction(listing(bus.actor, TWO_ADAPTERS), rowOf("empty-list"));
    expect(calls(bus.commands).filter((line) => line.includes("RemoveDevice"))).toEqual([
        `call ${BLUEZ} /org/bluez/hci0 org.bluez.Adapter1 RemoveDevice o /org/bluez/hci0/dev_00_11_22_33_44_01`,
        `call ${BLUEZ} /org/bluez/hci1 org.bluez.Adapter1 RemoveDevice o /org/bluez/hci1/dev_00_11_22_33_44_02`,
    ]);
});

test.each(["empty-list", "no-adapter"])("%s with org.bluez off the bus is refused with one line and removes nothing; an empty inventory under the name is nothing to remove", async (id) => {
    using released = busWith([SYSTEMD]);
    await expect(runAction(released.actor, rowOf(id))).rejects.toThrow("org.bluez is not on the bus");
    expect([calls(released.commands).filter((line) => line.includes("Remove")), released.log]).toEqual([[], []]);

    using owned = busWith([BLUEZ]);
    await runAction(listing(owned.actor, { data: [{}] }), rowOf(id));
    expect(calls(owned.commands).filter((line) => line.includes("Remove"))).toEqual([]);
});

test("No adapter removes every adapter present, not hci0 alone", async () => {
    using bus = busWith([BLUEZ]);
    await runAction(listing(bus.actor, TWO_ADAPTERS), rowOf("no-adapter"));
    expect(calls(bus.commands).filter((line) => line.includes("RemoveAdapterWithDevices"))).toEqual([
        `call ${BLUEZ} / org.bluez.Mock RemoveAdapterWithDevices s hci0`,
        `call ${BLUEZ} / org.bluez.Mock RemoveAdapterWithDevices s hci1`,
    ]);
});

test("the session rows go to the driver: a stop, or a stop then a start as the user asked", async () => {
    using bus = busWith([BLUEZ]);
    const { actor, steps } = bus;
    const stop = rowOf("stop-container");
    const restart = rowOf("restart-as-limited");

    await runAction(actor, stop);
    await runAction(actor, restart);

    expect(steps).toEqual(["stop", "stop", "start limited"]);
});

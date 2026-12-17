// The host actions the panel's rows run: a busctl call against the fake, logged with its reply, and what one call
// cannot do: the steps controls.ts composes for the page states, the switch rows and the reset (run at the switch, one
// action at a time), the removals that read the inventory first, and the lifecycle driver's stop and start.
import { type SwitchDirectory, rfkillBits, setRfkill } from "../../test/harness/container/sysfs";
import type { HarnessContainer } from "./container";
import { type ActionRow, type BusctlCall, type Fill, HCI0, type Step, WORLD, callsOf, stepsOf } from "./controls";
import type { Inventory } from "../../test/harness/busctl";
import { type Exec, adaptersIn, busctlArgv, devicesIn, inventory, namesOnBus } from "./fake";
import type { PanelEvent } from "./panel";

const BLUEZ = "org.bluez";
// the harness scripts, as entrypoint.sh runs them at start; run again after a Reset so the world is the start-up one
const WORLD_SCRIPTS = ["sh", "/world.sh"];
// the signal the fake listens for once it released org.bluez (test/fake-bluez/00_adapter.py): the bus denies calls to a
// mock that owns no allowed name, so the way back is a broadcast
const CLAIM_NAME = ["busctl", "--system", "--", "emit", "/", "org.bluez.Mock", "ClaimName"];
const CLAIM_WAIT_MS = [50, 100, 200, 400, 800];
// org.bluez's activation file in the harness images (the bluez package's). Moved aside and the bus reloaded, the name is
// no longer activatable, as on a host without the package; moved back, it is again. ReloadConfig re-reads the service
// directories; the container's root may call it. The bus is then asked, so the reading is the bus's, never the move's.
const ACTIVATION_FILE = "/usr/share/dbus-1/system-services/org.bluez.service";
const ACTIVATION_ASIDE = "/run/org.bluez.service.not-installed";
const RELOAD_BUS = "busctl --system call org.freedesktop.DBus / org.freedesktop.DBus ReloadConfig";
const UNBLOCKED = { soft: false, hard: false } as const;
/** The removal rows' answer while org.bluez is off the bus: nothing can be removed, and an empty picker is not an empty world. */
const NAME_GONE = "org.bluez is not on the bus (released?): nothing can be removed; Reset world brings it back";

/** A press the action refuses before it does anything: the route answers it with these words (409), the one place it is shown; nothing on the bus changed, so no event. */
export class Refusal extends Error {
    override readonly name = "Refusal";
}

/** BlueZ's own answer to powering on an adapter rfkill holds blocked (adapter.c maps the rfkilled status to this name; the page's errors.ts knows it). */
const BLOCKED = "org.bluez.Error.Blocked: Blocked through rfkill";

/** What the actions act on. */
export interface Actor {
    readonly exec: Exec;
    readonly harness: Pick<HarnessContainer, "stop" | "start">;
    readonly publish: (event: PanelEvent) => void;
    /** the switch's directory on the host side of the session's sysfs tree, validated once where it was made */
    readonly rfkillSwitch: SwitchDirectory;
    /** the switch's turns: one action writes it at a time, so a refused one restores the bits every press found, never another press's provisional ones */
    readonly switchTurns: Turns;
}

/** Turns at one resource: each piece of work starts once the one before it settled, however that went. Ten lines on purpose: a dependency buys a capability the repository lacks, not a one-slot queue. */
export class Turns {
    private last: Promise<unknown> = Promise.resolve();

    take<T>(work: () => Promise<T>): Promise<T> {
        // `last` never rejects (its failures are caught below), so the work follows it either way
        const next = this.last.then(work);
        this.last = next.catch(() => undefined);

        return next;
    }
}

/**
 * One busctl call, logged with its reply.
 *
 * @throws {Error} busctl's error, after logging it
 */
export async function call(actor: Actor, busctl: BusctlCall, fill: Fill): Promise<void> {
    const argv = busctlArgv(busctl, fill);
    // the log shows the call from its bus name on: `busctl --system -- call` is the same on every line
    actor.publish({ kind: "call", line: `> ${argv.slice(4).join(" ")}`, error: false });

    const result = await actor.exec(argv);
    if (result.status !== 0) {
        actor.publish({ kind: "call", line: `! ${result.stderr}`, error: true });
        throw new Error(result.stderr);
    }

    actor.publish({ kind: "call", line: `< ${result.stdout === "" ? "(no reply)" : result.stdout}`, error: false });
}

/**
 * The world's scripts again, after a Reset.
 *
 * @throws {Error} the first script that failed, as world.sh's `set -e` reports it
 */
async function rebuildWorld(actor: Actor): Promise<void> {
    actor.publish({ kind: "call", line: `> ${WORLD_SCRIPTS.join(" ")}`, error: false });

    const scripts = await actor.exec(WORLD_SCRIPTS);
    if (scripts.status !== 0) {
        actor.publish({ kind: "call", line: `! exit ${scripts.status}: ${scripts.stderr}`, error: true });
        throw new Error(`world.sh exited with ${scripts.status}: ${scripts.stderr}`);
    }

    actor.publish({ kind: "call", line: "< (the start-up world again)", error: false });
}

/**
 * org.bluez back on the bus when a row released it: the calls that follow must reach the mock.
 *
 * @throws {Error} the signal could not be sent, or the name did not come back
 */
async function claimName(actor: Actor): Promise<void> {
    if ((await namesOnBus(actor.exec, "acquired")).has(BLUEZ)) {
        return;
    }

    actor.publish({ kind: "call", line: `> ${CLAIM_NAME.slice(3).join(" ")}`, error: false });
    const emitted = await actor.exec(CLAIM_NAME);
    if (emitted.status !== 0) {
        actor.publish({ kind: "call", line: `! ${emitted.stderr}`, error: true });
        throw new Error(`busctl emit failed: ${emitted.stderr}`);
    }

    // five looks over about 1.5 s: the name comes back within a signal round trip or not at all (a bounded loop of
    // the dev script's own; Playwright's polling belongs to the test runner)
    for (const delay of CLAIM_WAIT_MS) {
        await Bun.sleep(delay);
        if ((await namesOnBus(actor.exec, "acquired")).has(BLUEZ)) {
            actor.publish({ kind: "call", line: `< ${BLUEZ} is back on the bus`, error: false });
            return;
        }
    }

    throw new Error(`${BLUEZ} did not come back after ClaimName`);
}

/** The command that moves org.bluez's activation file aside or back and reloads the bus; a file already where it should be is left. */
function activationCommand(installed: boolean): string[] {
    const [from, to] = installed ? [ACTIVATION_ASIDE, ACTIVATION_FILE] : [ACTIVATION_FILE, ACTIVATION_ASIDE];

    return ["sh", "-ec", `if [ -e ${from} ]; then mv ${from} ${to}; fi; ${RELOAD_BUS}`];
}

/**
 * org.bluez activatable, as on a host with the bluez package, or not, as on one without it; the bus is asked after
 * the reload, and the step fails when it does not say so.
 *
 * @throws {Error} the move or the reload failed, the bus could not be asked, or it still lists the name the other way
 */
async function setActivation(actor: Actor, installed: boolean): Promise<void> {
    const command = activationCommand(installed);
    actor.publish({ kind: "call", line: `> ${command.join(" ")}`, error: false });
    const moved = await actor.exec(command);
    if (moved.status !== 0) {
        actor.publish({ kind: "call", line: `! exit ${moved.status}: ${moved.stderr}`, error: true });
        throw new Error(`the activation file could not be ${installed ? "restored" : "moved aside"}: ${moved.stderr}`);
    }

    const activatable = (await namesOnBus(actor.exec, "activatable")).has(BLUEZ);
    if (activatable !== installed) {
        const reading = `${BLUEZ} is ${activatable ? "still" : "not"} activatable after ReloadConfig`;
        actor.publish({ kind: "call", line: `! ${reading}`, error: true });
        throw new Error(reading);
    }

    actor.publish({ kind: "call", line: `< ${BLUEZ} is ${activatable ? "" : "not "}activatable`, error: false });
}

/**
 * The fake's inventory for a step that reads it; an unowned org.bluez refuses the press (nothing can be removed from
 * a world that is not there), while an empty inventory under an owned name is a world with nothing to remove.
 *
 * @throws {Error} org.bluez is off the bus
 */
async function present(actor: Actor): Promise<Inventory> {
    const objects = await inventory(actor.exec);
    if (objects === undefined) {
        throw new Refusal(NAME_GONE);
    }

    return objects;
}

/**
 * Work that writes the switch runs at it: one action at a time, and a failed one puts the bits back to what it found,
 * so the switch never says what the fake did not do, and the bits put back are the ones before any press.
 *
 * @throws {Error} the work's own failure, after the bits went back
 */
async function atTheSwitch(actor: Actor, work: () => Promise<void>): Promise<void> {
    await actor.switchTurns.take(async () => {
        const before = rfkillBits(actor.rfkillSwitch);
        try {
            await work();
        } catch (error) {
            setRfkill(actor.rfkillSwitch, before);
            throw error;
        }
    });
}

/**
 * One step of a world-moving action (controls.ts composes them).
 *
 * @throws {Error} the step failed, as the press's answer
 */
async function runStep(actor: Actor, step: Step): Promise<void> {
    switch (step.step) {
        case "call":
            await call(actor, step.call, {});
            return;
        case "activation":
            await setActivation(actor, step.installed);
            return;
        case "claim-name":
            await claimName(actor);
            return;
        case "switch":
            setRfkill(actor.rfkillSwitch, step);
            return;
        case "adapter-present":
            if (!adaptersIn(await present(actor)).includes(HCI0)) {
                await call(actor, WORLD.addHci0, {});
            }
            return;
        case "power-all":
            for (const adapter of adaptersIn(await present(actor))) {
                for (const power of WORLD.power(adapter, step.power)) {
                    await call(actor, power, {});
                }
            }
            return;
        case "rebuild-world":
            await rebuildWorld(actor);
            return;
    }
}

async function runSteps(actor: Actor, steps: readonly Step[]): Promise<void> {
    for (const step of steps) {
        await runStep(actor, step);
    }
}

/**
 * Runs a row's action; the row carries it, and its calls derive from it.
 *
 * @throws {Error} the first step that failed, as the press's answer
 */
export async function runAction(actor: Actor, row: ActionRow): Promise<void> {
    const { run: action } = row;
    switch (action.action) {
        case "remove-devices": {
            // every device on its own adapter; an inventory under an owned name, empty or not, is the world to empty
            const [remove] = callsOf(row);
            for (const device of devicesIn(await present(actor))) {
                await call(actor, remove, { device: device.path });
            }
            return;
        }
        case "remove-adapters": {
            // every adapter present, not hci0 alone: the page's "no adapter" state needs all of them gone
            const [remove] = callsOf(row);
            for (const adapter of adaptersIn(await present(actor))) {
                await call(actor, remove, { values: { value: adapter } });
            }
            return;
        }
        case "power-on": {
            // the switch is the authority, as the kernel is: a blocked adapter cannot be powered on, and BlueZ says so
            // in these words; no bus call, so the fake never holds a powered adapter behind a switch that says blocked;
            // the route carries the words to the panel
            const bits = rfkillBits(actor.rfkillSwitch);
            if (bits.soft || bits.hard) {
                throw new Refusal(BLOCKED);
            }

            await runSteps(actor, stepsOf(action));
            return;
        }
        case "rfkill":
        case "page-state":
            await atTheSwitch(actor, () => runSteps(actor, stepsOf(action)));
            return;
        case "reset-world":
            // the page re-reads a world that changed under it without ObjectManager signals
            await atTheSwitch(actor, () => runSteps(actor, stepsOf(action)));
            actor.publish({ kind: "built" });
            return;
        case "stop-container":
            await actor.harness.stop();
            return;
        case "restart-session":
            // the driver owns every engine call; each failure answers the press as it is. The new session starts
            // with the switch in its start state (unblocked), as a session's first start and Reset world do; the
            // write waits its turn behind a press still in flight, whose rollback would otherwise land after it
            await actor.harness.stop();
            await actor.switchTurns.take(async () => setRfkill(actor.rfkillSwitch, UNBLOCKED));
            await actor.harness.start(action.user);
            return;
    }
}

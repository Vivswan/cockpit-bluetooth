// The host actions the panel's rows run: a busctl call against the fake, logged with its reply, and what one call
// cannot do: the world rebuilt after a reset, the lifecycle driver's stop and start, and the session's rfkill switch
// on the host side of the bind mount.
import { type SwitchDirectory, rfkillBits, setRfkill } from "../../test/harness/container/sysfs";
import type { HarnessContainer } from "./container";
import { type ActionRow, type BusctlCall, type Fill, callsOf } from "./controls";
import type { Inventory } from "../../test/harness/busctl";
import { type Exec, adaptersIn, busctlArgv, devicesIn, inventory, namesOnBus } from "./fake";
import type { PanelEvent } from "./panel";

const BLUEZ = "org.bluez";
// the harness scripts, as entrypoint.sh runs them at start; run again after a Reset so the world is the start-up one
const WORLD = ["sh", "/world.sh"];
// the signal the fake listens for once it released org.bluez (test/fake-bluez/00_adapter.py): the bus denies calls to a
// mock that owns no allowed name, so the way back is a broadcast
const CLAIM_NAME = ["busctl", "--system", "--", "emit", "/", "org.bluez.Mock", "ClaimName"];
const CLAIM_WAIT_MS = [50, 100, 200, 400, 800];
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
    actor.publish({ kind: "call", line: `> ${WORLD.join(" ")}`, error: false });

    const scripts = await actor.exec(WORLD);
    if (scripts.status !== 0) {
        actor.publish({ kind: "call", line: `! exit ${scripts.status}: ${scripts.stderr}`, error: true });
        throw new Error(`world.sh exited with ${scripts.status}: ${scripts.stderr}`);
    }

    actor.publish({ kind: "call", line: "< (the start-up world again)", error: false });
}

/**
 * org.bluez back on the bus when a row released it: the Reset that follows must reach the mock.
 *
 * @throws {Error} the signal could not be sent, or the name did not come back
 */
async function claimName(actor: Actor): Promise<void> {
    if ((await namesOnBus(actor.exec)).has(BLUEZ)) {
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
        if ((await namesOnBus(actor.exec)).has(BLUEZ)) {
            actor.publish({ kind: "call", line: `< ${BLUEZ} is back on the bus`, error: false });
            return;
        }
    }

    throw new Error(`${BLUEZ} did not come back after ClaimName`);
}

/**
 * The fake's inventory for a removal row; an unowned org.bluez refuses the row (nothing can be removed from a world
 * that is not there), while an empty inventory under an owned name is a world with nothing to remove.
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
        case "reset-world": {
            // the start-up world again: the BlueZ mock reset, the unit back to its start-up state, the scripts re-run,
            // the switch on; the page re-reads a world that changed under it without ObjectManager signals.
            // Not a dbusmock Reset of the systemd mock: it drops the stock template's GetUnit while the unit object
            // comes back, so world.sh's unit script (which adds LoadUnit, Subscribe and Unsubscribe) cannot load again.
            const [bluez, unit] = callsOf(row);
            await claimName(actor);
            await call(actor, bluez, {});
            await call(actor, unit, {});
            await rebuildWorld(actor);
            await actor.switchTurns.take(async () => setRfkill(actor.rfkillSwitch, { soft: false, hard: false }));
            actor.publish({ kind: "built" });
            return;
        }
        case "rfkill": {
            // the real order: rfkill writes the switch, the kernel takes the adapter down, then bluetoothd flips
            // Powered, on which the page re-reads the switch. A call the fake refuses (no adapter) puts the bits back
            // before the press hears of it, so the switch never says what the fake did not do; one press at the
            // switch at a time, so the bits put back are the ones before any press
            const [powered] = callsOf(row);
            await actor.switchTurns.take(async () => {
                const before = rfkillBits(actor.rfkillSwitch);
                setRfkill(actor.rfkillSwitch, action);
                try {
                    await call(actor, powered, {});
                } catch (error) {
                    setRfkill(actor.rfkillSwitch, before);
                    throw error;
                }
            });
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

            const [powered] = callsOf(row);
            await call(actor, powered, {});
            return;
        }
        case "stop-container":
            await actor.harness.stop();
            return;
        case "restart-session":
            // the driver owns every engine call; each failure answers the press as it is. The new session starts
            // with the switch in its start state (unblocked), as a session's first start and Reset world do; the
            // write waits its turn behind a press still in flight, whose rollback would otherwise land after it
            await actor.harness.stop();
            await actor.switchTurns.take(async () => setRfkill(actor.rfkillSwitch, { soft: false, hard: false }));
            await actor.harness.start(action.user);
            return;
    }
}

// The page's end of the helper against a fake Cockpit spawn, read as one ordered event sequence and one list of
// writes: lines in one chunk arrive in order, a partial line is left for Cockpit, the exit's remainder is read
// before the exit, shutdown writes the request then EOF, and a fresh start replaces a stopping helper at once.

import { describe, expect, test } from "bun:test";
import { installCockpitStub, processes } from "./cockpit-stub";

installCockpitStub();
const { PairingAgent } = await import("../../../src/pairing/agent");

const READY = {
    type: "ready",
    id: "m1",
    agent_path: "/agent",
    unique_name: ":1.9",
    default: false,
    bluez_owner: ":1.4",
};
const CONFIRM = {
    type: "request",
    req: "r1",
    kind: "confirm",
    device: "/org/bluez/hci0/dev_00_11_22_33_44_03",
    incoming: true,
    passkey: 42817,
    deadline_ms: 55000,
};
const RELEASED = JSON.stringify({ type: "released" });

function started() {
    const agent = new PairingAgent();
    const events: string[] = [];
    agent.on("message", (message, generation) => events.push(`message ${message.type} g${generation}`));
    agent.on("exit", (exit) => events.push(`exit ${exit.kind}`));
    agent.start();
    const process = processes[processes.length - 1];
    if (process === undefined) {
        throw new Error("start() spawned nothing");
    }

    return { agent, process, events };
}

describe("PairingAgent", () => {
    test("ready and a request in one chunk arrive as two messages, in order, and the chunk counts as consumed", () => {
        const { agent, process, events } = started();

        expect(agent.hello()).toBe("m1");
        const chunk = `${JSON.stringify(READY)}\n${JSON.stringify(CONFIRM)}\n`;

        expect(process.stream(chunk)).toBe(chunk.length);
        expect(events).toEqual(["message ready g1", "message request g1"]);
        expect(process.inputs).toEqual([[`${JSON.stringify({ type: "hello", id: "m1" })}\n`, true]]);
    });

    test("a partial line is left for Cockpit to carry; the remainder at exit is read before the exit", () => {
        const { process, events } = started();

        expect(process.stream(RELEASED.slice(0, 8))).toBe(0);
        expect(process.stream(`${RELEASED}\n${RELEASED.slice(0, 5)}`)).toBe(RELEASED.length + 1);
        expect(events).toEqual(["message released g1"]);

        process.done(RELEASED);

        expect(events).toEqual(["message released g1", "message released g1", "exit failed"]);
    });

    test("shutdown writes the request and then EOF, refuses later sends, and reports the exit as stopped", () => {
        const { agent, process, events } = started();

        agent.shutdown();
        expect(process.inputs).toEqual([
            [`${JSON.stringify({ type: "shutdown" })}\n`, true],
            [null, false],
        ]);
        expect(agent.pair("/dev")).toBeNull();
        expect(agent.cancel("/dev")).toBeNull();
        expect(agent.setDefault(true)).toBeNull();
        agent.reply("r1", { ok: true });
        expect(process.inputs.length).toBe(2);
        expect(events).toEqual([]);

        process.done("");

        expect(events).toEqual(["exit stopped"]);
    });

    test("a start after shutdown spawns the next generation at once; the old helper's late exit and lines count for nothing", () => {
        const { agent, process, events } = started();
        const spawned = processes.length;

        expect(agent.hello()).toBe("m1");
        agent.shutdown();
        agent.start();
        expect(processes.length).toBe(spawned + 1);
        const replacement = processes[processes.length - 1];

        process.done("");
        const stale = `${JSON.stringify(READY)}\n`;
        expect(process.stream(stale)).toBe(stale.length);
        expect(events).toEqual([]);

        expect(agent.hello()).toBe("m2");
        expect(replacement?.stream(stale)).toBe(stale.length);
        replacement?.done(RELEASED);
        expect(events).toEqual(["message ready g2", "message released g2", "exit failed"]);
    });
});

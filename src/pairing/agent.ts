// The page's end of src/pairing/agent.py: spawn it through Cockpit, speak its JSON lines, surface its exit.
// One PairingAgent per page session; PairingProvider in pairing.tsx owns it.
//
// The helper writes no code to its own log or the journal. Cockpit's channel debugging (window.debugging), a
// developer switch, prints every message on every channel, this one included.

import cockpit from "cockpit";
import { EventEmitter } from "cockpit/event";
import { spawn as spawnPython } from "python";

import agentSource from "./agent.py";
import { encode, type HelperMessage, type PageMessage, parseLine, type Reply } from "./protocol";

const _ = cockpit.gettext;

/** How the helper process ended: as asked, or on its own with the message to show. */
export type HelperExit = { readonly kind: "stopped" } | { readonly kind: "failed"; readonly message: string };

interface AgentEvents {
    /** One line from the helper, with the generation of the process that wrote it. */
    message(message: HelperMessage, generation: number): void;

    exit(exit: HelperExit): void;
}

/**
 * The helper process as the page sees it: start it, send it messages, hear each of its lines as a `message`
 * event and its end as an `exit` event. A message method returns the id its answer will carry, or null when no
 * helper runs, so the caller records nothing that was never sent.
 *
 * Each spawned process is a generation, counted from one; every message carries its process's generation. The
 * helper numbers its requests from one per process, so a listener tells a new helper's "r1" from an old one's
 * by the generation, never by the id. Page message ids count across generations and never repeat.
 */
export class PairingAgent extends EventEmitter<AgentEvents> {
    #process: cockpit.Spawn<string> | null = null;

    #generation = 0;

    #nextId = 0;

    #stopping = false;

    /** True while a helper process runs and has not been asked to stop. */
    get running(): boolean {
        return this.#process !== null && !this.#stopping;
    }

    /**
     * Spawn the helper, unprivileged. A second call while one runs does nothing; a call after shutdown() starts
     * a fresh helper at once, and the old one's exit is no longer reported.
     */
    start(): void {
        if (this.running) {
            return;
        }

        this.#stopping = false;
        this.#generation += 1;
        const generation = this.#generation;
        const process = spawnPython(agentSource, [], { err: "message" });
        this.#process = process;

        // Cockpit keeps the characters after the consumed count for the next call and hands the rest to done/fail.
        process.stream((data) => {
            if (this.#process !== process) {
                return data.length;
            }

            return this.#receive(data, generation);
        });
        process.done((rest) => {
            this.#ended(process, generation, rest, { kind: "failed", message: _("The pairing helper exited") });
        });
        process.fail((ex, rest) => {
            this.#ended(process, generation, rest ?? "", {
                kind: "failed",
                message: ex.message || _("The pairing helper stopped"),
            });
        });
    }

    /** Introduce the page; `ready` for the returned id follows, now and whenever bluetoothd's owner returns. */
    hello(): string | null {
        return this.#send((id) => ({ type: "hello", id }));
    }

    /** Start pairing with the device through the helper's own agent; `result` or `error` for the id follows. */
    pair(device: string): string | null {
        return this.#send((id) => ({ type: "pair", id, device }));
    }

    /** Cancel our own pairing with the device; `result` or `error` for the id follows. */
    cancel(device: string): string | null {
        return this.#send((id) => ({ type: "cancel", id, device }));
    }

    /** Answer a held request, or acknowledge a display; nothing goes out once the helper was asked to stop. */
    reply(req: string, reply: Reply): void {
        this.#write({ type: "reply", req, ...reply });
    }

    /** Take or give up the opt-in that makes this session the default agent; `result` or `error` for the id follows. */
    setDefault(on: boolean): string | null {
        return this.#send((id) => ({ type: "set-default", id, on }));
    }

    /** Ask the helper to unregister and exit, and close its stdin; the exit then arrives as `stopped`. */
    shutdown(): void {
        if (!this.running || this.#process === null) {
            return;
        }

        this.#write({ type: "shutdown" });
        this.#stopping = true;
        this.#process.input(null, false);
    }

    #send(message: (id: string) => PageMessage): string | null {
        if (!this.running) {
            return null;
        }

        this.#nextId += 1;
        const id = `m${this.#nextId}`;
        this.#write(message(id));

        return id;
    }

    /** Every send goes through here: none after shutdown asked the helper to stop, whatever the caller. */
    #write(message: PageMessage): void {
        if (this.running && this.#process !== null) {
            this.#process.input(encode(message), true);
        }
    }

    /** Emit every complete line and return how much of the block they covered. */
    #receive(data: string, generation: number): number {
        const end = data.lastIndexOf("\n");
        if (end < 0) {
            return 0;
        }

        for (const line of data.slice(0, end).split("\n")) {
            if (line.trim() !== "") {
                this.emit("message", parseLine(line), generation);
            }
        }

        return end + 1;
    }

    #ended(process: cockpit.Spawn<string>, generation: number, rest: string, failure: HelperExit): void {
        if (this.#process !== process) {
            return;
        }

        const exit: HelperExit = this.#stopping ? { kind: "stopped" } : failure;
        this.#process = null;
        this.#stopping = false;

        if (rest.trim() !== "") {
            this.emit("message", parseLine(rest), generation);
        }

        this.emit("exit", exit);
    }
}

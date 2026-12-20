// One prompt at a time: the live request behind it (PromptSession) and the host that opens, updates, closes and
// answers it. React and Cockpit stay outside: the host reads its dependencies through a getter on every use, so
// it keeps one identity for the life of the page however often the page re-renders.

import { EventEmitter } from "cockpit/event";

import type { HelperMessage, PairingRequest, Reply } from "../protocol";
import type { DeviceIdentity } from "./identity";

/** What a prompt can do: answer bluetoothd, or cancel our own Pair behind it. */
export interface PromptActions {
    answer(reply: Reply): void;
    cancelPairing(): void;
}

/** The two Dialogs calls the host needs; Cockpit's Dialogs object satisfies it. */
interface PromptSlot {
    show(dialog: unknown): void;
    close(): void;
}

/** What the host needs from the page, read on every use. */
export interface PromptHostDeps {
    /** Send the answer to a request; the helper forgets the request after it. */
    readonly reply: (req: string, reply: Reply) => void;

    /** Cancel our own Pair with a device. */
    readonly cancelPairing: (device: string) => void;

    /** Whether a request about the device is declined unseen: our Pair with it is being cancelled. */
    readonly declines: (device: string) => boolean;

    /** The current Dialogs slot (WithDialogs hands out a new object per render). */
    readonly slot: () => PromptSlot;

    /** Who the device and its adapter are, read once per prompt. */
    readonly identityFor: (device: string) => Promise<DeviceIdentity>;

    /** The element to show for a session. */
    readonly render: (session: PromptSession) => unknown;

    /** bluetoothd ended an open prompt about an incoming request before an answer; the page tells the user. */
    readonly ended: () => void;
}

interface SessionEvents {
    changed(): void;
}

/**
 * One prompt's live state: the request as bluetoothd last sent it and the identity. Its actions go through the
 * host, which acts only while this session is the open one: a click that lands after the prompt closed, or
 * after a newer prompt took its place, does nothing.
 */
export class PromptSession extends EventEmitter<SessionEvents> {
    request: PairingRequest;

    readonly identity: DeviceIdentity;

    readonly actions: PromptActions;

    /** Counts updates, so useSyncExternalStore sees a new snapshot per update. */
    version = 0;

    constructor(request: PairingRequest, identity: DeviceIdentity, actions: PromptActions) {
        super();
        this.request = request;
        this.identity = identity;
        this.actions = actions;
    }

    /** A repeated display call for the same request; the open prompt re-renders in place. */
    update(request: PairingRequest): void {
        this.request = request;
        this.version += 1;
        this.emit("changed");
    }

    /** Send the one answer this prompt gets. */
    answer(reply: Reply): void {
        this.actions.answer(reply);
    }

    /**
     * Leave an answerable prompt without answering it. Behind our own Pair that cancels the pairing first, so
     * bluetoothd ends the bonding as cancelled rather than failed; the Canceled reply then closes the prompt.
     */
    dismiss(): void {
        if (!this.request.incoming) {
            this.actions.cancelPairing();
        }

        this.answer({ ok: false, reason: "canceled" });
    }

    /** Close a display: an incoming one is only acknowledged, our own pairing behind one is cancelled. */
    acknowledge(): void {
        if (!this.request.incoming) {
            this.actions.cancelPairing();
        }

        this.answer({ ok: true });
    }

    /** Subscribe for useSyncExternalStore; returns the unsubscribe. */
    subscribe = (listener: () => void): (() => void) => this.on("changed", listener);
}

/**
 * Shows one prompt at a time. bluetoothd asks one thing at a time, so a second request while one is open or
 * opening is refused at once; a repeated display call for the same request updates it, before or after it opened.
 * A request about a device whose Pair of ours is being cancelled is declined as cancelled and never opens.
 *
 * Each helper process numbers its requests from one, so every message arrives with its process's generation: a
 * message from a new generation first closes whatever the old one left, and an identity that resolves for an
 * old generation's request opens nothing, however the ids read.
 */
export class PromptHost {
    #active: PromptSession | null = null;

    /** The request whose identity is being read, kept at its latest update; null when nothing is opening. */
    #opening: PairingRequest | null = null;

    /** The generation whose requests are current; null after a reset, until the next message sets it. */
    #generation: number | null = null;

    constructor(private readonly deps: () => PromptHostDeps) {}

    onMessage(message: HelperMessage, generation: number): void {
        if (generation !== this.#generation) {
            this.reset();
            this.#generation = generation;
        }

        if (message.type === "request") {
            this.#onRequest(message, generation);
        } else if (message.type === "request-cancelled") {
            this.#onCancelled(message.req);
        } else if (message.type === "released") {
            this.reset();
        }
    }

    /** Close whatever is open or opening without a word, and end every pending open; the helper is gone or released. */
    reset(): void {
        this.#generation = null;
        this.#opening = null;
        this.#close();
    }

    #onRequest(request: PairingRequest, generation: number): void {
        if (this.#active?.request.req === request.req) {
            this.#active.update(request);
            return;
        }

        if (this.#opening?.req === request.req) {
            this.#opening = request;
            return;
        }

        if (this.#active !== null || this.#opening !== null) {
            this.deps().reply(request.req, { ok: false, reason: "rejected" });
            return;
        }

        if (this.deps().declines(request.device)) {
            this.deps().reply(request.req, { ok: false, reason: "canceled" });
            return;
        }

        void this.#open(request, generation);
    }

    /**
     * bluetoothd ended the request behind the prompt. An incoming one ended without the user's answer, which the
     * page says; one behind a Pair of ours ends with that Pair, whose outcome the page shows anyway.
     */
    #onCancelled(req: string): void {
        const request = this.#opening?.req === req ? this.#opening : this.#active?.request;
        if (request === undefined || request === null || request.req !== req) {
            return;
        }

        this.#opening = null;
        this.#close();
        if (request.incoming) {
            this.deps().ended();
        }
    }

    async #open(request: PairingRequest, generation: number): Promise<void> {
        this.#opening = request;
        const identity = await this.deps().identityFor(request.device);
        const latest = this.#opening;
        if (generation !== this.#generation || latest?.req !== request.req) {
            return;
        }

        this.#opening = null;
        // The cancellation may have begun while the identity was read: the prompt is then never shown.
        if (this.deps().declines(latest.device)) {
            this.deps().reply(latest.req, { ok: false, reason: "canceled" });
            return;
        }

        const session: PromptSession = new PromptSession(latest, identity, {
            answer: (reply: Reply) => this.#answer(session, reply),
            cancelPairing: () => this.#cancelPairing(session),
        });
        this.#active = session;
        this.deps().slot().show(this.deps().render(session));
    }

    /** The one answer of the open prompt; a session that is no longer the open one answers nothing. */
    #answer(session: PromptSession, reply: Reply): void {
        if (this.#active !== session) {
            return;
        }

        this.deps().reply(session.request.req, reply);
        this.#close();
    }

    #cancelPairing(session: PromptSession): void {
        if (this.#active !== session) {
            return;
        }

        this.deps().cancelPairing(session.request.device);
    }

    #close(): void {
        if (this.#active === null) {
            return;
        }

        this.#active = null;
        this.deps().slot().close();
    }
}

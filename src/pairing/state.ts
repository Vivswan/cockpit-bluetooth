// What the provider knows, folded from the helper's lines and the page's own sends: where the helper stands, the
// phase of the opt-in that makes this session the default agent, our Pairs by device with their phase, the page
// messages still awaiting an answer, whether the page is in sight, and the notices to show. A pure reducer and
// pure decisions, so the page's whole behaviour toward the helper is checked without React or a helper process;
// state.test.ts runs arbitrary event sequences through them.

import cockpit from "cockpit";

import { N_ } from "../bluez/decode/util";
import { describeError } from "../bluez/errors";
import { deviceAddress } from "../bluez/object-path";
import type { ObjectPath } from "../bluez/types";
import type { HelperExit } from "./agent";
import type { HelperMessage } from "./protocol";

const _ = cockpit.gettext;
// Why the opt-in, or the helper's own start, can fail: AgentManager1 and helper errors, which share names with
// device outcomes but never their meaning.
const REGISTRATION_SENTENCES: ReadonlyMap<string, string> = new Map([
    ["org.bluez.Error.AlreadyExists", N_("A pairing agent is already registered for this session.")],
    ["org.bluez.Error.DoesNotExist", N_("Bluetooth no longer knows this session's pairing agent.")],
    ["org.bluez.Error.InvalidArguments", N_("Bluetooth did not accept this session as a pairing agent.")],
    ["org.bluez.Error.NotReady", N_("This session's pairing agent is not registered.")],
    ["org.bluez.Error.InProgress", N_("A change to who answers pairing requests is already in progress.")],
    ["org.freedesktop.DBus.Error.NameHasNoOwner", N_("The Bluetooth service is not running.")],
    ["org.freedesktop.DBus.Error.ServiceUnknown", N_("The Bluetooth service is not available.")],
]);

/**
 * Where the helper stands. `starting` until its `ready` names bluetoothd's owner (after a start, and again after
 * the owner left and returned); `unavailable` while the name has no owner; `failed` offers a retry.
 */
type HelperState =
    | { readonly kind: "starting" }
    | { readonly kind: "ready" }
    | { readonly kind: "unavailable" }
    | { readonly kind: "failed"; readonly message: string };

export type PairingState = HelperState["kind"];

/** The opt-in's phase: the two transitional ones last from the set-default sent until its answer. */
type AnswerHere = "off" | "claiming" | "on" | "dropping";

/**
 * How a Pair of ours reads: `pairing` until the device is bonded (`finishing`: the helper saw Device1.Paired or
 * Bonded turn true, so a cancel would now erase the bond) or a cancel is in flight or succeeded (`cancelling`:
 * bluetoothd ends the Pair, requests for the device are declined, a second cancel is a no-op).
 */
export type PairPhase = "pairing" | "finishing" | "cancelling";

/**
 * A page message the helper has not answered yet, by what the answer means; a cancel names the Pair it cancels, a
 * set-default says whether the page itself gave the opt-in up because it went out of sight, and which registration
 * epoch it was sent under (a claim granted under an earlier one is stale: the page gives it up).
 */
export type Sent =
    | { readonly kind: "pair"; readonly device: ObjectPath }
    | { readonly kind: "cancel"; readonly device: ObjectPath; readonly pairId: string }
    | { readonly kind: "set-default"; readonly on: boolean; readonly automatic?: boolean; readonly epoch: number };

/** What the page wants to do; `decide` says whether a message goes out for it. */
export type Intent =
    | { readonly kind: "pair"; readonly device: ObjectPath }
    | { readonly kind: "cancel"; readonly device: ObjectPath }
    | { readonly kind: "answer-here"; readonly on: boolean; readonly automatic?: boolean };

/** `send` the message; `refuse` with a notice saying why not; `ignore` without a word (nothing to do). */
export type Decision = "send" | "refuse" | "ignore";

type NoticeVariant = "success" | "info" | "warning" | "danger";

interface Notice {
    readonly id: number;
    readonly variant: NoticeVariant;
    readonly title: string;
    readonly detail: string;
}

/**
 * A Pair of ours the row stays busy for: the message id its outcome carries, the alias once read ("" until
 * then), whether the device is bonded, the cancel in flight for it (its message id), whether a cancel succeeded
 * (bluetoothd ends the Pair; no second one goes out) and whether the Pair's own outcome already arrived while a
 * cancel was still out. The entry goes when both have settled.
 */
export interface PairInFlight {
    readonly id: string;
    readonly alias: string;
    readonly bonded: boolean;
    readonly cancel: string | null;
    readonly cancelled: boolean;
    readonly ended: boolean;
}

export interface State {
    readonly helper: HelperState;
    /** The hello the running helper answers with `ready`, and with `error` when it cannot serve. */
    readonly helloId: string | null;
    /** True from the hello until its first answer; a later error for the id is stale and changes nothing. */
    readonly helloPending: boolean;
    readonly answerHere: AnswerHere;
    /**
     * The page went out of sight while it held the opt-in, or while a claim was on its way: it owes a drop until
     * one is sent, in sight again or not. A drop that failed stays as it is until the page hides again.
     */
    readonly dropOwed: boolean;
    /**
     * The registration epoch: it advances on every `ready` and every `released`, the events that end whatever the
     * page held. A set-default is bound to the epoch it was sent under.
     */
    readonly epoch: number;
    /** The helper granted a claim the page sent under an earlier epoch; the page gives it up as soon as it can. */
    readonly staleClaim: boolean;
    readonly pairs: ReadonlyMap<ObjectPath, PairInFlight>;
    readonly notices: readonly Notice[];
    readonly sent: ReadonlyMap<string, Sent>;
    readonly nextNotice: number;
}

export type Action =
    | { readonly type: "hello-sent"; readonly id: string }
    | { readonly type: "sent"; readonly id: string; readonly request: Sent }
    | { readonly type: "refused" }
    | { readonly type: "alias"; readonly id: string; readonly device: ObjectPath; readonly alias: string }
    | { readonly type: "visibility"; readonly hidden: boolean }
    | { readonly type: "helper"; readonly message: HelperMessage }
    | { readonly type: "exit"; readonly exit: HelperExit }
    | { readonly type: "notice"; readonly variant: NoticeVariant; readonly title: string; readonly detail?: string }
    | { readonly type: "dismiss"; readonly id: number };

interface Failure {
    readonly name: string;
    readonly message: string;
}

export const INITIAL_STATE: State = {
    helper: { kind: "starting" },
    helloId: null,
    helloPending: false,
    answerHere: "off",
    dropOwed: false,
    epoch: 0,
    staleClaim: false,
    pairs: new Map(),
    notices: [],
    sent: new Map(),
    nextNotice: 1,
};

export function pairPhase(pair: PairInFlight): PairPhase {
    if (pair.cancel !== null || pair.cancelled) {
        return "cancelling";
    }

    return pair.bonded ? "finishing" : "pairing";
}

/** Whether this session answers incoming requests: the opt-in held, or the one on its way. */
export function answersHere(state: State): boolean {
    return state.answerHere === "on" || state.answerHere === "claiming";
}

/** A set-default the helper has not answered yet, whatever phase the switch shows meanwhile. */
function setDefaultOutstanding(state: State): boolean {
    return [...state.sent.values()].some((request) => request.kind === "set-default");
}

/** The switch is busy while a set-default is outstanding, or a claim granted under an earlier epoch waits to be given up. */
export function answerHereBusy(state: State): boolean {
    return (
        state.answerHere === "claiming" ||
        state.answerHere === "dropping" ||
        setDefaultOutstanding(state) ||
        state.staleClaim
    );
}

/**
 * The opt-in is for a page in sight: a hide while it is held, or while a claim is on its way, owes one drop, sent
 * once the opt-in is held. A drop that failed stays a visible failure until the page hides again or the user acts.
 * A claim the helper granted under an earlier epoch is given up as soon as the helper is ready again.
 */
export function shouldDropClaim(state: State): boolean {
    if (state.staleClaim) {
        return state.helper.kind === "ready";
    }

    return state.answerHere === "on" && state.dropOwed;
}

/**
 * Whether a message goes out for an intent. Only a ready helper is sent anything; a Pair for a device already
 * busy, a cancel for a Pair not plainly pairing, and a switch flip that is not a change are ignored.
 */
export function decide(state: State, intent: Intent): Decision {
    switch (intent.kind) {
        case "pair":
            return decidePair(state, intent.device);
        case "cancel":
            return decideCancel(state, intent.device);
        case "answer-here":
            return decideAnswerHere(state, intent.on);
    }
}

function decidePair(state: State, device: ObjectPath): Decision {
    if (state.pairs.has(device)) {
        return "ignore";
    }

    return state.helper.kind === "ready" ? "send" : "refuse";
}

function decideCancel(state: State, device: ObjectPath): Decision {
    const pair = state.pairs.get(device);
    const cancellable = pair !== undefined && !pair.ended && pairPhase(pair) === "pairing";

    return cancellable && state.helper.kind === "ready" ? "send" : "ignore";
}

function decideAnswerHere(state: State, on: boolean): Decision {
    if (state.helper.kind !== "ready" || setDefaultOutstanding(state)) {
        return "ignore";
    }
    if (state.staleClaim) {
        return on ? "ignore" : "send";
    }

    return state.answerHere === (on ? "off" : "on") ? "send" : "ignore";
}

/** Whether a request bluetoothd asks about the device is declined unseen: our Pair with it is being cancelled. */
export function declines(state: State, device: string): boolean {
    const pair = state.pairs.get(device as ObjectPath);

    return pair !== undefined && pairPhase(pair) === "cancelling";
}

/** Why nothing was sent for an action the helper cannot take right now. */
function refusalSentence(helper: HelperState): string {
    if (helper.kind === "unavailable") {
        return _("The Bluetooth service is not running.");
    }

    return _("Pairing is not available right now.");
}

function registrationSentence(failure: Failure): string {
    const own = REGISTRATION_SENTENCES.get(failure.name);

    return own === undefined ? describeError(failure).sentence : _(own);
}

function withNotice(state: State, variant: NoticeVariant, title: string, detail = ""): State {
    const notice: Notice = { id: state.nextNotice, variant, title, detail };

    return { ...state, notices: [...state.notices, notice], nextNotice: state.nextNotice + 1 };
}

function withPair(state: State, device: ObjectPath, pair: PairInFlight): State {
    return { ...state, pairs: new Map(state.pairs).set(device, pair) };
}

function withoutPair(state: State, device: ObjectPath): State {
    const pairs = new Map(state.pairs);
    pairs.delete(device);

    return { ...state, pairs };
}

/** What a notice calls the device of a Pair: its alias once read, else the address its path carries. */
export function pairName(pair: Pick<PairInFlight, "alias">, device: ObjectPath): string {
    return pair.alias === "" ? deviceAddress(device) : pair.alias;
}

/** The outcome of one Pair; the row stays busy while a cancel for it is still out. */
function pairOutcome(state: State, id: string, device: ObjectPath, failure: Failure | null): State {
    const pair = state.pairs.get(device);
    if (pair === undefined || pair.id !== id) {
        return state;
    }

    const next = pair.cancel === null ? withoutPair(state, device) : withPair(state, device, { ...pair, ended: true });
    const name = pairName(pair, device);

    if (failure === null) {
        return withNotice(next, "success", cockpit.format(_("$0 paired."), name));
    }

    // An outcome the user caused or expects (cancelled, already paired, gone) is plain news, never an alarm.
    const described = describeError(failure);
    if (described.tier === "nothing-to-do") {
        return withNotice(next, "info", described.sentence);
    }

    return withNotice(next, "danger", described.sentence, described.detail);
}

/**
 * The outcome of one cancel, for the Pair it named. The Pair's entry goes once both have settled. A cancel that
 * succeeded leaves the Pair to end by bluetoothd's hand, cancelling still; a failed one leaves a still running
 * Pair cancellable again, and says why when there was something to cancel.
 */
function cancelOutcome(state: State, id: string, device: ObjectPath, pairId: string, failure: Failure | null): State {
    const pair = state.pairs.get(device);
    if (pair === undefined || pair.id !== pairId || pair.cancel !== id) {
        return state;
    }

    if (pair.ended) {
        return withoutPair(state, device);
    }
    if (failure === null) {
        return withPair(state, device, { ...pair, cancel: null, cancelled: true });
    }

    const next = withPair(state, device, { ...pair, cancel: null });

    const described = describeError(failure);
    if (described.tier === "nothing-to-do") {
        return next;
    }

    return withNotice(next, "danger", _("Could not cancel pairing"), described.sentence);
}

/**
 * The answer to a set-default moves the opt-in out of its transitional phase. A claim granted under an earlier
 * epoch (the owner left and returned, or bluetoothd released the agent, meanwhile, so the page shows the opt-in
 * off) is stale: the helper holds it, the page does not want it, so the page gives it up. Any other answer that
 * finds the phase already settled by something else changes nothing.
 */
function defaultOutcome(state: State, request: Sent & { kind: "set-default" }, failure: Failure | null): State {
    const on = request.on;
    const stale = request.epoch !== state.epoch || state.helper.kind !== "ready";
    if (stale) {
        // a stale grant is given up; a stale failure left nothing behind
        return on && failure === null ? { ...state, staleClaim: true } : state;
    }

    const expected: AnswerHere = on ? "claiming" : "dropping";
    if (state.answerHere !== expected) {
        return state;
    }

    if (failure === null) {
        return { ...state, answerHere: on ? "on" : "off" };
    }

    return withNotice(
        { ...state, answerHere: on ? "off" : "on", dropOwed: on ? false : state.dropOwed },
        "danger",
        _("Could not change who answers pairing requests"),
        registrationSentence(failure),
    );
}

function outcome(state: State, id: string, failure: Failure | null): State {
    const request = state.sent.get(id);
    if (request === undefined) {
        return state;
    }

    const sent = new Map(state.sent);
    sent.delete(id);
    const next = { ...state, sent };

    switch (request.kind) {
        case "pair":
            return pairOutcome(next, id, request.device, failure);
        case "cancel":
            return cancelOutcome(next, id, request.device, request.pairId, failure);
        case "set-default":
            return defaultOutcome(next, request, failure);
    }
}

/**
 * bluetoothd's name changed hands. Gone: the helper is unavailable and the opt-in with it (the daemon that granted
 * it is gone; the helper drops it too). Back: the helper is starting again until its `ready` names the owner.
 */
function onOwner(state: State, owner: string | null): State {
    if (state.helper.kind === "failed") {
        return state;
    }

    if (owner === null) {
        return { ...state, helper: { kind: "unavailable" }, answerHere: "off", dropOwed: false };
    }

    return state.helper.kind === "unavailable" ? { ...state, helper: { kind: "starting" } } : state;
}

/** A `ready`: the helper serves anew, and holds no opt-in until the page asks for one again under this epoch. */
function onReady(state: State, owner: string | null): State {
    return {
        ...state,
        helper: { kind: owner === null ? "unavailable" : "ready" },
        helloPending: false,
        answerHere: "off",
        dropOwed: false,
        epoch: state.epoch + 1,
    };
}

/** bluetoothd released the agent: the opt-in is over, and so is the epoch a claim on its way was sent under. */
function onReleased(state: State): State {
    const next: State = { ...state, answerHere: "off", dropOwed: false, epoch: state.epoch + 1 };
    if (state.answerHere === "off") {
        return next;
    }

    return withNotice(next, "warning", _("This session no longer answers pairing requests."));
}

function onPaired(state: State, id: string, device: ObjectPath): State {
    const pair = state.pairs.get(device);
    if (pair === undefined || pair.id !== id || pair.bonded) {
        return state;
    }

    return withPair(state, device, { ...pair, bonded: true });
}

function onError(state: State, id: string, failure: Failure): State {
    if (id === state.helloId) {
        if (!state.helloPending) {
            return state;
        }

        return { ...state, helper: { kind: "failed", message: registrationSentence(failure) }, helloPending: false };
    }

    return outcome(state, id, failure);
}

function onHelperMessage(state: State, message: HelperMessage): State {
    switch (message.type) {
        case "ready":
            return onReady(state, message.bluez_owner);
        case "result":
            return outcome(state, message.id, null);
        case "error":
            return onError(state, message.id, message);
        case "paired":
            return onPaired(state, message.id, message.device as ObjectPath);
        case "released":
            return onReleased(state);
        case "bluez":
            return onOwner(state, message.owner);
        default:
            return state;
    }
}

/** The helper is gone: nothing is registered, in flight or owed any more; a failure says why it ended. */
function onExit(state: State, exit: HelperExit): State {
    const helper: HelperState =
        exit.kind === "stopped" ? { kind: "starting" } : { kind: "failed", message: exit.message };

    return { ...INITIAL_STATE, helper, notices: state.notices, nextNotice: state.nextNotice };
}

/** Record a sent message; a second Pair for a busy device never displaces the one whose outcome frees the row. */
function sent(state: State, id: string, request: Sent): State {
    const next = { ...state, sent: new Map(state.sent).set(id, request) };

    switch (request.kind) {
        case "pair":
            if (state.pairs.has(request.device)) {
                return next;
            }

            return withPair(next, request.device, {
                id,
                alias: "",
                bonded: false,
                cancel: null,
                cancelled: false,
                ended: false,
            });
        case "cancel": {
            const pair = state.pairs.get(request.device);
            if (pair === undefined || pair.id !== request.pairId || pair.cancel !== null || pair.ended) {
                return next;
            }

            return withPair(next, request.device, { ...pair, cancel: id });
        }
        case "set-default":
            // Sent under an epoch that is already over, or to a helper no longer ready (a click that raced a release):
            // its answer is stale by construction, so the switch keeps its phase and only the record waits.
            if (request.epoch !== state.epoch || state.helper.kind !== "ready") {
                return next;
            }

            return {
                ...next,
                answerHere: request.on ? "claiming" : "dropping",
                dropOwed: false,
                staleClaim: request.on ? state.staleClaim : false,
            };
    }
}

/** The alias read for one Pair; a read started for an earlier Pair of the same device labels nothing. */
function withAlias(state: State, id: string, device: ObjectPath, alias: string): State {
    const pair = state.pairs.get(device);
    if (pair === undefined || pair.id !== id) {
        return state;
    }

    return withPair(state, device, { ...pair, alias });
}

/** The page went out of sight: with the opt-in held or on its way, a drop is owed; coming back owes nothing. */
function onVisibility(state: State, hidden: boolean): State {
    const held = state.answerHere === "on" || state.answerHere === "claiming";
    if (!hidden || !held || state.dropOwed) {
        return state;
    }

    return { ...state, dropOwed: true };
}

export function reduce(state: State, action: Action): State {
    switch (action.type) {
        case "hello-sent":
            return { ...state, helper: { kind: "starting" }, helloId: action.id, helloPending: true };
        case "sent":
            return sent(state, action.id, action.request);
        case "refused":
            return withNotice(state, "warning", refusalSentence(state.helper));
        case "alias":
            return withAlias(state, action.id, action.device, action.alias);
        case "visibility":
            return onVisibility(state, action.hidden);
        case "helper":
            return onHelperMessage(state, action.message);
        case "exit":
            return onExit(state, action.exit);
        case "notice":
            return withNotice(state, action.variant, action.title, action.detail);
        case "dismiss":
            return { ...state, notices: state.notices.filter((notice) => notice.id !== action.id) };
    }
}

// The page's own discovery intent as a reconciler over BlueZ's `Adapter1.Discovering`. The bar shows BlueZ's flag
// and our intent, never a reply: a reply only tells the reconciler to look again. Per adapter, `apply` keeps what we
// want and what BlueZ shows, and on every event it issues at most one D-Bus call to close the gap; scan-store.ts runs
// the call and feeds the reply back as an event. Every call is its own effect with its own id and the client it goes
// through, so nothing runs outside the reducer's view, and every call of an intent goes through its issuer, the one
// client that may hold a discovery client of ours, until it is released. A scan is BlueZ's default discovery: there is
// nothing to configure.

import type { ErrorDescription } from "../bluez/errors";
import type { ObjectPath } from "../bluez/types";

export const SCAN_DURATION_MS = 30000;
/** How long a failed or fruitless call holds the next one, unless Discovering or Powered changes first. */
export const GRACE_MS = 3000;
/** Starts per gap between the intent and Discovering; after the last one's grace the intent is given up. */
export const MAX_STARTS = 3;
/** Stops per intent or observation before the reconciler waits for the user or for something to change. */
export const MAX_STOPS = 3;

/** The two D-Bus calls. */
export type CallKind = "start" | "stop";

/** A client of the scan store, by the order it was opened in; the one a start went through is the one its stop uses. */
export type Generation = number;

/**
 * What the last failed call said; `error` is null when every start was answered ok and Discovering never moved.
 * A `final` error ended the intent and stays until the user acts; any other is retired once the intent is met.
 */
interface ScanError {
    readonly call: CallKind;
    readonly error: ErrorDescription | null;
    readonly final: boolean;
}

/** The call out right now: which, its id, the client it went through, and whether its intent has since moved on. */
interface InFlight {
    readonly kind: CallKind;
    readonly id: number;
    readonly sender: Generation;
    readonly stale: boolean;
}

/**
 * One adapter: what we want, what BlueZ shows, and the one call that may be out.
 *   desired      the user's intent; the user, the deadline, a give-up, unmount and adapter removal change it
 *   stopByUser   the current "not desired" is the user's: a stop's failure is theirs to see
 *   discovering  BlueZ's Discovering, as last observed
 *   powered      the adapter's Powered, as last observed; no start goes out while it is false
 *   issuer       the client that may hold a discovery client of ours, the one the last StartDiscovery went through;
 *                every call goes through it until it is released, the stop included; null when nothing of ours can be
 *                registered. Released by an ok stop, by a start reply that proves nothing is registered (AccessDenied,
 *                NotReady), by the close of that client, and with the entry when the adapter goes
 *   inFlight     the call out right now; a reply for any other call is dropped. A reply for a call whose intent moved
 *                on (`stale`) still records BlueZ's fact (our client gone after an ok stop) and is judged no further
 *   starts       attempts since the intent changed or Discovering met it: start replies, and starts a closing client
 *                took with it; capped at MAX_STARTS
 *   stops        stop calls since the intent changed, the observation did or the issuer was released; capped at
 *                MAX_STOPS
 *   stopRefused  AccessDenied answered a stop: no stop until the user acts
 *   graceUntil   no call before this performance.now() instant; cleared early when the observation changes
 *   deadline     when our scan ends by itself; set once Discovering is true while desired
 *   removed      the adapter object is gone; the entry stays only while a call is out or a client of ours may remain
 */
export interface AdapterScan {
    readonly desired: boolean;
    readonly stopByUser: boolean;
    readonly discovering: boolean;
    readonly powered: boolean;
    readonly issuer: Generation | null;
    readonly inFlight: InFlight | null;
    readonly starts: number;
    readonly stops: number;
    readonly stopRefused: boolean;
    readonly graceUntil: number | null;
    readonly deadline: number | null;
    readonly lastError: ScanError | null;
    readonly removed: boolean;
}

/**
 * Every adapter with an intent or a call; the next call id, which never repeats, so a reply matches one call; and the
 * client a start goes through when the intent has no issuer, counted up at every swap and at the close of the current
 * one.
 */
export interface ScanState {
    readonly entries: ReadonlyMap<ObjectPath, AdapterScan>;
    readonly calls: number;
    readonly sender: Generation;
}

export const INITIAL: ScanState = { entries: new Map(), calls: 0, sender: 0 };

/** What a reply means for the reconciler: look again, or wait for something else to change. */
export type Outcome =
    | { readonly result: "ok" }
    | { readonly result: "not-ready" | "denied" | "failed"; readonly error: ErrorDescription };

export type ScanEvent =
    | {
          readonly type: "desired-changed";
          readonly adapter: ObjectPath;
          readonly desired: boolean;
          readonly now: number;
      }
    | {
          readonly type: "adapter-changed";
          readonly adapter: ObjectPath;
          readonly discovering: boolean;
          readonly powered: boolean;
          readonly now: number;
      }
    | { readonly type: "adapter-removed"; readonly adapter: ObjectPath }
    | {
          readonly type: "reply";
          readonly adapter: ObjectPath;
          readonly id: number;
          readonly outcome: Outcome;
          readonly now: number;
      }
    | { readonly type: "tick"; readonly now: number }
    | { readonly type: "unmount"; readonly now: number }
    | { readonly type: "client-swap"; readonly now: number }
    | { readonly type: "client-close"; readonly sender: Generation; readonly now: number }
    | { readonly type: "dismiss"; readonly adapter: ObjectPath };

type ReplyEvent = Extract<ScanEvent, { type: "reply" }>;

/** A reply as scan-calls.ts produces it; the store stamps `now`. */
export type Reply = Omit<ReplyEvent, "now">;

/** One D-Bus call to make, through the client `sender` names. */
export interface ScanEffect {
    readonly effect: CallKind;
    readonly id: number;
    readonly adapter: ObjectPath;
    readonly sender: Generation;
}

export interface Step {
    readonly state: ScanState;
    readonly effects: readonly ScanEffect[];
}

/** What BlueZ shows for the adapter in the snapshot being rendered. */
export interface Seen {
    readonly discovering: boolean;
    readonly powered: boolean;
}

/** What the bar shows: BlueZ's Discovering and our intent; `ours` is `desired`. */
export type ScanDisplay =
    | { readonly kind: "idle" }
    | { readonly kind: "starting" }
    | { readonly kind: "scanning"; readonly ours: true; readonly secondsLeft: number }
    | { readonly kind: "scanning"; readonly ours: false }
    | { readonly kind: "stopping" };

type AdapterChanged = Extract<ScanEvent, { type: "adapter-changed" }>;

type Transition = (s: AdapterScan) => AdapterScan;

const IDLE: AdapterScan = {
    desired: false,
    stopByUser: false,
    discovering: false,
    powered: false,
    issuer: null,
    inFlight: null,
    starts: 0,
    stops: 0,
    stopRefused: false,
    graceUntil: null,
    deadline: null,
    lastError: null,
    removed: false,
};
const FIELDS = Object.keys(IDLE) as readonly (keyof AdapterScan)[];

function same(a: AdapterScan, b: AdapterScan): boolean {
    return FIELDS.every((field) => a[field] === b[field]);
}

/** A change of intent: the budgets and the last error start over, and a call still out no longer speaks for it. */
function want(s: AdapterScan, desired: boolean, now: number, byUser: boolean): AdapterScan {
    const deadline = desired && s.discovering ? now + SCAN_DURATION_MS : null;
    const inFlight = s.inFlight === null ? null : { ...s.inFlight, stale: true };
    return {
        ...s,
        desired,
        stopByUser: !desired && byUser,
        inFlight,
        starts: 0,
        stops: 0,
        stopRefused: false,
        graceUntil: null,
        lastError: byUser ? null : s.lastError,
        deadline,
    };
}

/** The last start's grace ran out with Discovering still false: the intent ends and the last word stays shown. */
function giveUp(s: AdapterScan): AdapterScan {
    const lastError = { ...(s.lastError ?? { call: "start" as const, error: null }), final: true };
    return { ...s, desired: false, stopByUser: false, deadline: null, lastError };
}

/** The grace is over, by time or by a changed observation; a spent start budget means giving up. */
function endGrace(s: AdapterScan): AdapterScan {
    const next = { ...s, graceUntil: null };
    return next.desired && !next.discovering && next.starts >= MAX_STARTS ? giveUp(next) : next;
}

/** An intent that is met carries no error from the way there. */
function settle(s: AdapterScan): AdapterScan {
    const stale = s.lastError !== null && !s.lastError.final && s.discovering === s.desired;
    return stale ? { ...s, lastError: null } : s;
}

function observe(s: AdapterScan, event: AdapterChanged): AdapterScan {
    const { discovering, powered, now } = event;
    let next: AdapterScan = { ...s, discovering, powered, removed: false };
    if (discovering !== s.discovering || powered !== s.powered) {
        next = { ...next, stops: 0 };
        if (next.graceUntil !== null) next = endGrace(next);
    }
    if (!discovering) next = { ...next, deadline: null };
    // the intent is met: a scan ran, so the next gap gets a fresh budget
    if (discovering && !s.discovering && s.desired) {
        next = { ...next, deadline: now + SCAN_DURATION_MS, starts: 0, graceUntil: null };
    }
    return settle(next);
}

/** An attempt ended without Discovering following: counted and held by a grace while the intent is still open. */
function attempted(s: AdapterScan, now: number): AdapterScan {
    const open = s.desired && !s.discovering;
    return open ? { ...s, starts: s.starts + 1, graceUntil: now + GRACE_MS } : s;
}

/**
 * The start's reply ends an attempt; met already, or gone, there is nothing to count. Two replies prove that nothing
 * of ours is registered, so the issuer is released without a stop: AccessDenied is the bus policy's refusal of this
 * sender (the message never reached BlueZ), and NotReady is BlueZ's first check, before any discovery client exists.
 * AccessDenied ends the intent; the next Scan, after access is gained, starts afresh through the current client.
 */
function answerStart(s: AdapterScan, outcome: Outcome, now: number): AdapterScan {
    const done = attempted(s, now);
    switch (outcome.result) {
        case "ok":
            return { ...done, lastError: null };
        case "failed":
            return { ...done, lastError: { call: "start", error: outcome.error, final: false } };
        case "not-ready":
            return { ...done, issuer: null, lastError: { call: "start", error: outcome.error, final: false } };
        case "denied": {
            const lastError = { call: "start" as const, error: outcome.error, final: true };
            const ended = { ...done, issuer: null, graceUntil: null, desired: false, deadline: null };
            return { ...ended, starts: MAX_STARTS, lastError };
        }
    }
}

/** A start reply that proves nothing of ours is registered through the issuer; see answerStart. */
function unregistered(outcome: Outcome): boolean {
    return outcome.result === "denied" || outcome.result === "not-ready";
}

// A final error is the user's to put away, and a stop the reconciler issued on its own has no user to tell.
function answerFailedStop(s: AdapterScan, outcome: Exclude<Outcome, { result: "ok" }>, now: number): AdapterScan {
    const told = (final: boolean): ScanError | null => {
        if (s.lastError?.final) return s.lastError;
        return s.stopByUser ? { call: "stop", error: outcome.error, final } : s.lastError;
    };
    if (outcome.result === "denied") return { ...s, stopRefused: true, lastError: told(true) };
    // the grace paces the next stop; after the last one of the budget there is none to pace, and the clock stops
    const graceUntil = s.stops < MAX_STOPS ? now + GRACE_MS : null;
    return { ...s, graceUntil, lastError: told(false) };
}

/** The stop's reply: an ok stop is a fact whatever the intent did meanwhile; a failure is judged only if not stale. */
function answerStop(freed: AdapterScan, stale: boolean, event: ReplyEvent): AdapterScan {
    if (event.outcome.result !== "ok") return stale ? freed : settle(answerFailedStop(freed, event.outcome, event.now));
    // the stop budget was the issuer's: whoever is next has their own
    const released: AdapterScan = { ...freed, issuer: null, stops: 0 };
    if (stale) return released;
    return settle({ ...released, lastError: released.lastError?.final ? released.lastError : null });
}

function answer(s: AdapterScan, event: ReplyEvent): AdapterScan {
    if (s.inFlight === null || s.inFlight.id !== event.id) return s;
    const { kind, stale } = s.inFlight;
    const freed: AdapterScan = { ...s, inFlight: null };
    if (kind === "stop") return answerStop(freed, stale, event);
    if (!stale) return settle(answerStart(freed, event.outcome, event.now));
    // a stale start's reply is judged no further, but the fact that nothing of ours is registered still stands
    return unregistered(event.outcome) ? { ...freed, issuer: null } : freed;
}

function tickOne(s: AdapterScan, now: number): AdapterScan {
    let next = s;
    if (next.deadline !== null && now >= next.deadline) next = want(next, false, now, false);
    if (next.graceUntil !== null && now >= next.graceUntil) next = endGrace(next);
    return next;
}

/**
 * Cockpit closed the issuer: its bridge's connection to BlueZ went, and BlueZ dropped the discovery client with it,
 * so there is nothing of ours left to stop through it, and a call still out gets no answer worth judging. A surviving
 * intent starts anew through the current client, with the gap's own start budget: a start the close took with it is
 * an attempt that failed, counted and paced like a refused one, so a channel that keeps closing is given up on.
 */
function closed(s: AdapterScan, now: number): AdapterScan {
    const out = s.inFlight !== null && !s.inFlight.stale ? s.inFlight : null;
    // the grace paces the next call of a live intent; with none wanted there is nothing left to pace
    const graceUntil = s.desired ? s.graceUntil : null;
    const freed: AdapterScan = { ...s, issuer: null, stops: 0, stopRefused: false, graceUntil };
    const lost = out?.kind === "start" ? attempted(freed, now) : freed;
    return settle(out === null ? lost : { ...lost, inFlight: { ...out, stale: true } });
}

/**
 * The one call that closes the gap between `desired` and `discovering`, if any may go out now. A start goes through
 * the existing issuer, else the current client, and a stop through the issuer: BlueZ sees one client of ours at a time.
 */
function reconcile(
    adapter: ObjectPath,
    s: AdapterScan,
    id: number,
    sender: Generation,
): [AdapterScan, ScanEffect | null] {
    if (s.inFlight !== null || s.graceUntil !== null) return [s, null];
    const out = (kind: CallKind, via: Generation, next: Partial<AdapterScan>): [AdapterScan, ScanEffect] => [
        { ...s, ...next, inFlight: { kind, id, sender: via, stale: false } },
        { effect: kind, id, adapter, sender: via },
    ];
    if (s.desired && s.powered && !s.discovering && s.starts < MAX_STARTS) {
        const issuer = s.issuer ?? sender;
        return out("start", issuer, { issuer });
    }
    if (!s.desired && s.issuer !== null && !s.stopRefused && s.stops < MAX_STOPS) {
        return out("stop", s.issuer, { stops: s.stops + 1 });
    }
    return [s, null];
}

function pending(s: AdapterScan): boolean {
    return s.inFlight !== null || s.issuer !== null;
}

/**
 * One adapter's step: its transition, then the reconcile. The entry is replaced, dropped once its adapter is gone
 * with nothing pending, or left as the same object when nothing changed.
 */
function place(
    state: ScanState,
    adapter: ObjectPath,
    before: AdapterScan,
    transition: Transition,
): { readonly state: ScanState; readonly effect: ScanEffect | null } {
    const [after, effect] = reconcile(adapter, transition(before), state.calls, state.sender);
    const entries = new Map(state.entries);
    if (after.removed && !pending(after)) {
        entries.delete(adapter);
        return { state: { ...state, entries }, effect: null };
    }
    if (same(before, after)) return { state, effect: null };
    entries.set(adapter, after);
    return { state: { ...state, entries, calls: effect === null ? state.calls : state.calls + 1 }, effect };
}

function applyOne(state: ScanState, adapter: ObjectPath, transition: Transition): Step {
    const placed = place(state, adapter, state.entries.get(adapter) ?? IDLE, transition);
    return { state: placed.state, effects: placed.effect === null ? [] : [placed.effect] };
}

function applyAll(state: ScanState, transition: Transition): Step {
    let next = state;
    const effects: ScanEffect[] = [];
    for (const [adapter, before] of state.entries) {
        const placed = place(next, adapter, before, transition);
        next = placed.state;
        if (placed.effect !== null) effects.push(placed.effect);
    }
    return { state: next, effects };
}

/** Advance every adapter the event touches, then reconcile it. An event that changes nothing returns `state` itself. */
export function apply(state: ScanState, event: ScanEvent): Step {
    switch (event.type) {
        case "desired-changed":
            return applyOne(state, event.adapter, (s) => want(s, event.desired, event.now, true));
        case "adapter-changed":
            return applyOne(state, event.adapter, (s) => observe(s, event));
        case "reply":
            return applyOne(state, event.adapter, (s) => answer(s, event));
        case "tick":
            return applyAll(state, (s) => tickOne(s, event.now));
        case "unmount":
            return applyAll(state, (s) => (s.desired ? want(s, false, event.now, false) : s));
        case "client-swap":
            // a start with no issuer goes through the next client from now on; what an older client holds stays its own
            return { state: { ...state, sender: state.sender + 1 }, effects: [] };
        case "client-close": {
            const next: ScanState = event.sender === state.sender ? { ...state, sender: state.sender + 1 } : state;
            return applyAll(next, (s) => (s.issuer === event.sender ? closed(s, event.now) : s));
        }
        case "dismiss": {
            // the user put the alert away; nothing else changes, so nothing is reconciled
            const entry = state.entries.get(event.adapter);
            if (entry === undefined || entry.lastError === null) return { state, effects: [] };
            const entries = new Map(state.entries);
            entries.set(event.adapter, { ...entry, lastError: null });
            return { state: { ...state, entries }, effects: [] };
        }
        case "adapter-removed": {
            // the intent goes with the adapter; a call on the wire or a client of ours keeps the entry until its reply
            // and the stop rule settle it. The call's intent is gone, so its reply reports facts and nothing else.
            const entry = state.entries.get(event.adapter);
            if (entry === undefined) return { state, effects: [] };
            const gone: AdapterScan = {
                ...entry,
                desired: false,
                stopByUser: false,
                discovering: false,
                powered: false,
                starts: 0,
                graceUntil: null,
                deadline: null,
                removed: true,
                inFlight:
                    entry.inFlight === null || entry.inFlight.stale
                        ? entry.inFlight
                        : { ...entry.inFlight, stale: true },
            };
            return applyOne(state, event.adapter, () => gone);
        }
    }
}

/** Whole seconds left before the deadline, never below zero. */
export function secondsLeft(deadline: number, now: number): number {
    return Math.max(0, Math.ceil((deadline - now) / 1000));
}

/**
 * The display for one adapter, from the snapshot being rendered and our intent.
 *
 * @param s - the reconciler's entry, or undefined before any intent
 * @param seen - the adapter's Discovering and Powered in the rendered snapshot
 * @param now - the clock reading of this render
 */
export function scanDisplay(s: AdapterScan | undefined, seen: Seen, now: number): ScanDisplay {
    if (seen.discovering) {
        if (s?.desired)
            return {
                kind: "scanning",
                ours: true,
                secondsLeft: secondsLeft(s.deadline ?? now + SCAN_DURATION_MS, now),
            };
        return s?.inFlight?.kind === "stop" ? { kind: "stopping" } : { kind: "scanning", ours: false };
    }
    if (s === undefined || !s.desired) return { kind: "idle" };
    // starting means a call is out, a grace holds the next one, or our scan runs by the last observation and this
    // render has not seen it yet; an intent that waits for nothing (the adapter is off) is idle, and the bar shows why
    const waits = s.inFlight !== null || s.graceUntil !== null || s.deadline !== null;
    return waits ? { kind: "starting" } : { kind: "idle" };
}

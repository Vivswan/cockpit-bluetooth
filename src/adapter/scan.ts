// The page's own discovery intent as a reconciler over BlueZ's `Adapter1.Discovering`. The bar shows BlueZ's flag
// and our intent, never a reply: a reply only tells the reconciler to look again. Per adapter, `apply` keeps what we
// want and what BlueZ shows, and on every event it issues at most one D-Bus call to close the gap; scan-store.ts runs
// the call and feeds the reply back as an event. Every call is its own effect with its own id and the client it goes
// through, so nothing runs outside the reducer's view. A scan is BlueZ's default discovery: there is nothing to
// configure.
//
// Two rules hold over every event, pinned by the walk in scan.test.ts: nothing is sent while the BlueZ store is not
// ready, and no call targets a bluetoothd other than the one the issuer registered with. They close two regressions:
// a StartDiscovery to a replacement daemon without a press, and a StopDiscovery to an unowned name, which would start
// the daemon. A retained issuer ends one of four ways: its cleanup stop under the same daemon, a replacement daemon,
// the adapter's removal, or its client's close. Between a channel loss and the next ready snapshot the daemon may keep
// our session: the accepted cost, since the user's Stop still works once ready, and closing the page closes the
// bridge connection, which ends the session.

import { dequal } from "dequal/lite";

import type { ErrorDescription } from "../bluez/errors";
import type { ObjectPath } from "../bluez/types";

/** How long a Scan from the page runs; the deadline is the page's own, BlueZ's discovery has none. */
export const SCAN_DURATION_MS = 300000;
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

/** The client a start went through, and the bluetoothd it registered with: a stop goes to that daemon alone. */
interface Issuer {
    readonly sender: Generation;
    readonly owner: string;
}

/**
 * What the last failed call said; `error` is null when every start was answered ok and Discovering never moved.
 * A `final` error ended the intent and stays until the user acts; any other is retired once the intent is met.
 */
interface ScanError {
    readonly call: CallKind;
    readonly error: ErrorDescription | null;
    readonly final: boolean;
}

/**
 * The call out right now: which, its id, the client it went through, and whose it still is. `current` speaks for the
 * intent; `stale`, its intent has moved on, so its reply records BlueZ's fact and is judged no further; `orphan`, the
 * entry it was made for is gone (the adapter or the daemon went), so its reply settles nothing either.
 */
interface InFlight {
    readonly kind: CallKind;
    readonly id: number;
    readonly sender: Generation;
    readonly status: "current" | "stale" | "orphan";
}

/**
 * One adapter: what we want, what BlueZ shows, and the one call that may be out.
 *   desired      the user's intent; the user, the deadline, a give-up, the power going, unmount and adapter removal
 *                change it
 *   stopByUser   the current "not desired" is the user's: a stop's failure is theirs to see
 *   discovering  BlueZ's Discovering, as last observed
 *   powered      the adapter's Powered, as last observed; an intent needs it true and ends when it goes
 *   issuer       the client that may hold a discovery client of ours, the one the last StartDiscovery went through,
 *                and the daemon it registered with; every call goes through it until it is released, the stop
 *                included; null when nothing of ours can be registered. Released by an ok stop, by a start reply that
 *                proves nothing is registered (AccessDenied, NotReady), by the close of that client, by the power
 *                going, by the adapter going, and by another daemon owning org.bluez
 *   inFlight     the call out right now; a reply for any other call is dropped
 *   starts       attempts since the intent changed or Discovering met it: start replies, and starts a closing client
 *                took with it; capped at MAX_STARTS
 *   stops        stop calls since the intent changed, the observation did or the issuer was released; capped at
 *                MAX_STOPS
 *   stopRefused  AccessDenied answered a stop: no stop until the user acts
 *   graceUntil   no call before this performance.now() instant; cleared early when the observation changes
 *   deadline     when our scan ends by itself; set once Discovering is true while desired
 *   removed      the adapter object is gone, or the daemon with it; the entry stays only while a call is out
 *   settling     an ok stop was answered and Discovering has not changed since: bluetoothd can reply before
 *                announcing Discovering false (5.50 adapter.c:1863 before 1869; 5.87 discovery_complete 1823 before
 *                2173), so the bar keeps "Stopping scan..." until a changed Discovering or Powered observation, or
 *                the tick
 */
export interface AdapterScan {
    readonly desired: boolean;
    readonly stopByUser: boolean;
    readonly discovering: boolean;
    readonly powered: boolean;
    readonly issuer: Issuer | null;
    readonly inFlight: InFlight | null;
    readonly starts: number;
    readonly stops: number;
    readonly stopRefused: boolean;
    readonly graceUntil: number | null;
    readonly deadline: number | null;
    readonly lastError: ScanError | null;
    readonly removed: boolean;
    readonly settling: boolean;
}

/**
 * Every adapter with an intent or a call; the next call id, which never repeats, so a reply matches one call; the
 * client a start goes through when the intent has no issuer, counted up at every swap and at the close of the current
 * one; the owner name of the bluetoothd the BlueZ store reads, null while it is not ready, when nothing is sent; and
 * the owner name last observed, kept across a loss, so a ready snapshot under another name is known as a replacement.
 */
export interface ScanState {
    readonly entries: ReadonlyMap<ObjectPath, AdapterScan>;
    readonly calls: number;
    readonly sender: Generation;
    readonly owner: string | null;
    readonly daemon: string | null;
}

export const INITIAL: ScanState = { entries: new Map(), calls: 0, sender: 0, owner: null, daemon: null };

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
          readonly owner: string;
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
    | { readonly type: "bluez-gone"; readonly now: number }
    | { readonly type: "bluez-lost"; readonly now: number }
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

/**
 * What the bar shows: BlueZ's Discovering and our part in it. `ours` is the page's intent, or a client of ours BlueZ
 * may still hold (a stop refused, failed or paced by its grace); `secondsLeft` is null once no deadline runs.
 */
export type ScanDisplay =
    | { readonly kind: "idle" }
    | { readonly kind: "starting" }
    | { readonly kind: "scanning"; readonly ours: true; readonly secondsLeft: number | null }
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
    settling: false,
};

/** The call out, if any, as one whose intent has moved on; one already stale or orphaned is kept as is. */
function staled(inFlight: InFlight | null): InFlight | null {
    if (inFlight === null || inFlight.status !== "current") return inFlight;
    return { ...inFlight, status: "stale" };
}

/** The call out, if any, as one that outlived the entry it was made for; an already orphaned one is kept as is. */
function orphaned(inFlight: InFlight | null): InFlight | null {
    if (inFlight === null || inFlight.status === "orphan") return inFlight;
    return { ...inFlight, status: "orphan" };
}

/** What survives an entry's adapter or daemon going: nothing but a call still out, an orphan until its reply. */
function cleared(s: AdapterScan): AdapterScan {
    return { ...IDLE, removed: true, inFlight: orphaned(s.inFlight) };
}

/** A change of intent: the budgets and the last error start over, and a call still out no longer speaks for it. */
function want(s: AdapterScan, desired: boolean, now: number, byUser: boolean): AdapterScan {
    const deadline = desired && s.discovering ? now + SCAN_DURATION_MS : null;
    const inFlight = staled(s.inFlight);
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

/** The user's Scan or Stop; a Scan while the adapter is off is refused, since it could wait only for the power. */
function pressed(s: AdapterScan, desired: boolean, now: number): AdapterScan {
    if (desired && !s.powered) return s;
    return want(s, desired, now, true);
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

/**
 * The adapter is off. bluetoothd frees every discovery client as it powers an adapter down (adapter_stop, 5.50:6246
 * and 5.87:7651), so nothing of ours is registered, a call still out gets no answer worth judging, and the scan the
 * user asked for is over, as at its deadline: the next one waits for their press, never for the power.
 */
function unpowered(s: AdapterScan, now: number): AdapterScan {
    const ended = s.desired ? want(s, false, now, false) : s;
    return { ...ended, issuer: null, inFlight: staled(ended.inFlight), stops: 0, stopRefused: false, graceUntil: null };
}

function observe(s: AdapterScan, event: AdapterChanged): AdapterScan {
    const { discovering, powered, now } = event;
    // a device or battery update replays the adapter's record unchanged: a settling entry keeps settling until the tick
    const changed = discovering !== s.discovering || powered !== s.powered;
    let next: AdapterScan = { ...s, discovering, powered, removed: false, settling: changed ? false : s.settling };
    if (!powered) next = unpowered(next, now);
    if (changed) {
        next = { ...next, stops: 0 };
        if (next.graceUntil !== null) next = endGrace(next);
    }
    if (!discovering) next = { ...next, deadline: null };
    // the intent is met: a scan ran, so the next gap gets a fresh budget
    if (discovering && !s.discovering && next.desired) {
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
function answerStop(freed: AdapterScan, call: InFlight, event: ReplyEvent): AdapterScan {
    const stale = call.status !== "current";
    if (event.outcome.result !== "ok") {
        return stale ? freed : settle(answerFailedStop(freed, event.outcome, event.now));
    }
    // the stop budget was the issuer's: whoever is next has their own; Discovering false is still to be seen, unless
    // the stop was a gone entry's: a replacement at the path has nothing of its own to settle
    const released: AdapterScan = { ...freed, issuer: null, stops: 0, settling: call.status !== "orphan" };
    if (stale) return released;
    return settle({ ...released, lastError: released.lastError?.final ? released.lastError : null });
}

function answer(s: AdapterScan, event: ReplyEvent): AdapterScan {
    if (s.inFlight === null || s.inFlight.id !== event.id) return s;
    const call = s.inFlight;
    const freed: AdapterScan = { ...s, inFlight: null };
    if (call.kind === "stop") return answerStop(freed, call, event);
    if (call.status === "current") return settle(answerStart(freed, event.outcome, event.now));
    // a stale start's reply is judged no further, but the fact that nothing of ours is registered still stands
    return unregistered(event.outcome) ? { ...freed, issuer: null } : freed;
}

function tickOne(s: AdapterScan, now: number): AdapterScan {
    let next = s.settling ? { ...s, settling: false } : s;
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
    const lostStart = s.inFlight !== null && s.inFlight.status === "current" && s.inFlight.kind === "start";
    // the grace paces the next call of a live intent; with none wanted there is nothing left to pace
    const graceUntil = s.desired ? s.graceUntil : null;
    const freed: AdapterScan = {
        ...s,
        issuer: null,
        inFlight: staled(s.inFlight),
        stops: 0,
        stopRefused: false,
        graceUntil,
    };
    return settle(lostStart ? attempted(freed, now) : freed);
}

/**
 * The one call that closes the gap between `desired` and `discovering`, if any may go out now: none while the BlueZ
 * store is not ready (`owner` null), and none to a daemon other than the issuer's. A start goes through the existing
 * issuer, else the current client, and a stop through the issuer: BlueZ sees one client of ours at a time.
 */
function reconcile(
    adapter: ObjectPath,
    s: AdapterScan,
    id: number,
    sender: Generation,
    owner: string | null,
): [AdapterScan, ScanEffect | null] {
    if (s.inFlight !== null || s.graceUntil !== null || owner === null) return [s, null];
    if (s.issuer !== null && s.issuer.owner !== owner) return [s, null];
    const out = (kind: CallKind, via: Generation, next: Partial<AdapterScan>): [AdapterScan, ScanEffect] => [
        { ...s, ...next, inFlight: { kind, id, sender: via, status: "current" } },
        { effect: kind, id, adapter, sender: via },
    ];
    if (s.desired && s.powered && !s.discovering && s.starts < MAX_STARTS) {
        const issuer = s.issuer ?? { sender, owner };
        return out("start", issuer.sender, { issuer });
    }
    if (!s.desired && s.issuer !== null && !s.stopRefused && s.stops < MAX_STOPS) {
        return out("stop", s.issuer.sender, { stops: s.stops + 1 });
    }
    return [s, null];
}

/**
 * One adapter's step: its transition, then the reconcile. The entry is replaced, dropped once its adapter is gone
 * with no call out, or left as the same object when nothing changed.
 */
function place(
    state: ScanState,
    adapter: ObjectPath,
    before: AdapterScan,
    transition: Transition,
): { readonly state: ScanState; readonly effect: ScanEffect | null } {
    const [after, effect] = reconcile(adapter, transition(before), state.calls, state.sender, state.owner);
    const entries = new Map(state.entries);
    if (after.removed && after.inFlight === null) {
        entries.delete(adapter);
        return { state: { ...state, entries }, effect: null };
    }
    if (dequal(before, after)) return { state, effect: null };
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

/** The store is not ready: nothing is sent until the next ready snapshot names an owner again. */
function unowned(state: ScanState): ScanState {
    return state.owner === null ? state : { ...state, owner: null };
}

/** Every entry rebuilt from IDLE, a call still out kept as an orphan until its reply; nothing is sent meanwhile. */
function forgotten(state: ScanState): Step {
    return applyAll(unowned(state), cleared);
}

/**
 * A ready observation. Under another bluetoothd than the one last observed it is a replacement: the old daemon's
 * sessions, errors and counts died with it, so every entry starts over before the observation.
 */
function observed(state: ScanState, event: AdapterChanged): Step {
    const kept = state.daemon !== null && state.daemon !== event.owner ? forgotten(state).state : state;
    const owned: ScanState =
        kept.owner === event.owner && kept.daemon === event.owner
            ? kept
            : { ...kept, owner: event.owner, daemon: event.owner };
    return applyOne(owned, event.adapter, (s) => observe(s, event));
}

/**
 * Nobody owns org.bluez: the daemon is gone and its sessions with it. Every intent ends and every issuer is released;
 * nothing is sent, since a call to the well-known name would start the daemon an administrator stopped. A call still
 * out is kept until its reply, which reports facts and nothing else.
 */
function gone(state: ScanState): Step {
    const { state: cleared, effects } = forgotten(state);
    return { state: cleared.daemon === null ? cleared : { ...cleared, daemon: null }, effects };
}

/** Advance every adapter the event touches, then reconcile it. An event that changes nothing returns `state` itself. */
export function apply(state: ScanState, event: ScanEvent): Step {
    switch (event.type) {
        case "desired-changed":
            // a Scan while the BlueZ store is not ready has nowhere to go
            if (event.desired && state.owner === null) return { state, effects: [] };
            return applyOne(state, event.adapter, (s) => pressed(s, event.desired, event.now));
        case "adapter-changed":
            return observed(state, event);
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
            return applyAll(next, (s) => (s.issuer?.sender === event.sender ? closed(s, event.now) : s));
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
            // the adapter takes everything of the path's with it: nothing of ours can be stopped through a gone path,
            // and a replacement at the same path owes nothing to the old one, its client, its error or its deadline.
            // A call on the wire keeps the entry until its reply, which reports facts and nothing else.
            const entry = state.entries.get(event.adapter);
            if (entry === undefined) return { state, effects: [] };
            return applyOne(state, event.adapter, () => cleared(entry));
        }
        case "bluez-gone":
            return gone(state);
        case "bluez-lost":
            // the read channel failed or reopened; the daemon may live and keep our session. Every intent ends in the
            // deadline's shape (no notice, no error written) and nothing is sent; the issuer stays, and the next ready
            // snapshot decides it: the same owner with the adapter present gets the cleanup stop then, any other
            // owner, or the adapter absent, releases it
            return applyAll(unowned(state), (s) => want(s, false, event.now, false));
    }
}

/**
 * Whole seconds left before the deadline, never below zero and never above the scan's length: a fractional clock
 * reading can put the difference a rounding hair past the whole length, which would round up to one second more.
 */
export function secondsLeft(deadline: number, now: number): number {
    const left = Math.min(Math.max(deadline - now, 0), SCAN_DURATION_MS);
    return Math.ceil(left / 1000);
}

/** Seconds as the countdown shows them, minutes and two-digit seconds: 300 is "5:00", 5 is "0:05". */
export function minutesAndSeconds(seconds: number): string {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * The display for one adapter, from the snapshot being rendered and our intent.
 *
 * @param s - the reconciler's entry, or undefined before any intent
 * @param seen - the adapter's Discovering and Powered in the rendered snapshot
 * @param now - the clock reading of this render
 */
export function scanDisplay(s: AdapterScan | undefined, seen: Seen, now: number): ScanDisplay {
    // an outside power-off shows Powered false a snapshot before Discovering follows: the scan is over, nobody's
    if (!seen.powered) return { kind: "idle" };
    if (seen.discovering) {
        if (s?.desired) {
            return {
                kind: "scanning",
                ours: true,
                secondsLeft: secondsLeft(s.deadline ?? now + SCAN_DURATION_MS, now),
            };
        }
        const call = s?.inFlight ?? null;
        // a stop of this entry's on the wire, or one answered before BlueZ announced Discovering false: still stopping
        if ((call?.kind === "stop" && call.status !== "orphan") || s?.settling) return { kind: "stopping" };
        // a client of ours BlueZ may still hold, its stop refused, failed or paced by its grace: the scan stays ours
        if (s !== undefined && s.issuer !== null) return { kind: "scanning", ours: true, secondsLeft: null };
        return { kind: "scanning", ours: false };
    }
    if (s === undefined || !s.desired) return { kind: "idle" };
    // a live intent always holds a call, a grace or its deadline (it needs power, and a spent budget gives up), so
    // the scan this render has not seen yet is starting
    return { kind: "starting" };
}

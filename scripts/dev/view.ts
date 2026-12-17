// The control panel's view: what panel.ts draws, computed from what the browser side knows; pure, so the gates and
// the texts are tested without a DOM.
import { basename } from "cockpit-path";

import type { Shown } from "./container";
import { isAction, type Row, sessionBlocker } from "./controls";
import type { Control, Device } from "./fake";
import type { PanelState } from "./panel";

// the bus reads the panel and the page make themselves (the state fetch's GetManagedObjects, the page's property
// reads, introspection): a mock-log line naming one changed nothing, so it is no reason to fetch the state again
const READS = new Set(["GetManagedObjects", "Get", "GetAll", "Introspect", "Ping", "GetMachineId"]);
// the fake's own bookkeeping on /org/bluez (20_pairing.py), changed by every bus event and agent answer and shown by
// nothing in the panel: a refresh on each would chase the panel's own reads
const BOOKKEEPING = /PropertiesChanged "org\.bluez\.Mock" \{"(?:OwnerChangesSeen|AgentCalls|LastAgentReply)": /;

/** A mock-log line as dbusmock writes it, `<seconds>.<ms> <method><args>`, parsed once for the display and the classifier: its seconds (none on a line without the stamp) and the text after them. */
export function mockLine(line: string): { readonly seconds: number | undefined; readonly text: string } {
    const stamped = /^(\d+)\.\d+ (.*)$/.exec(line);

    return stamped === null ? { seconds: undefined, text: line } : { seconds: Number(stamped[1]), text: stamped[2] ?? "" };
}

/** Whether a mock-log line's text (after its stamp, as `mockLine` gives it) is a reason to fetch the state again: anything but a read or the fake's bookkeeping is. */
export function refreshesOn(text: string): boolean {
    const method = /^\w+/.exec(text)?.[0] ?? "";

    return !READS.has(method) && !BOOKKEEPING.test(text);
}

/** A request the panel made: the server's answer, its body read when it could be (the status stands either way), or what failed before an answer came. */
type Fetched = { readonly kind: "answered"; readonly status: number; readonly ok: boolean; readonly body: string | undefined } | { readonly kind: "failed"; readonly reason: string };

const BODY_LOST = "the answer's body could not be read";

/** The one way the panel talks to its server: the request and its body read as one guarded operation, so nothing it does ends in an unhandled rejection. */
async function fetched(request: () => Promise<Pick<Response, "ok" | "status" | "text">>): Promise<Fetched> {
    let response: Pick<Response, "ok" | "status" | "text">;
    try {
        response = await request();
    } catch (error) {
        return { kind: "failed", reason: String(error) };
    }

    let body: string | undefined;
    try {
        body = await response.text();
    } catch {
        body = undefined;
    }

    return { kind: "answered", status: response.status, ok: response.ok, body };
}

/** What GET /api/state came to: a state, the session's end (503, the one answer routes.ts gives once the shutdown began), or a failure to show and try again. */
export type StateAnswer = { readonly kind: "state"; readonly state: PanelState } | { readonly kind: "ending" } | { readonly kind: "failure"; readonly line: string };

/** The state fetched: a body that fails to read or to parse is a failure like any other. */
export async function fetchState(get: () => Promise<Pick<Response, "ok" | "status" | "text">>): Promise<StateAnswer> {
    const got = await fetched(get);
    if (got.kind === "failed") {
        return { kind: "failure", line: `! state: ${got.reason}` };
    }

    // the status decides the end: routes.ts answers 503 to every /api request once the shutdown began, whatever the body
    if (got.status === 503) {
        return { kind: "ending" };
    }

    if (!got.ok || got.body === undefined) {
        return { kind: "failure", line: `! state: ${got.ok ? "" : `${got.status} `}${got.body ?? BODY_LOST}` };
    }

    try {
        return { kind: "state", state: JSON.parse(got.body) as PanelState };
    } catch (error) {
        return { kind: "failure", line: `! state: ${String(error)}` };
    }
}

/**
 * The view after a state answer: a state replaces the last one and clears what it supersedes (the phase announced,
 * the end); the session's end sets `ending`, which only a new state clears, a failure in between notwithstanding; a
 * failure changes nothing (it is shown and tried again).
 */
export function withAnswer<V extends View>(view: V, answer: StateAnswer): V {
    if (answer.kind === "state") {
        return { ...view, state: answer.state, pending: undefined, ending: false };
    }

    return answer.kind === "ending" ? { ...view, ending: true } : view;
}

/**
 * What a press came to: done; the session's end (503 is that verdict for every request, whatever the body); or a
 * failure to show, with the row's label (a request that failed before an answer is one too: whether the press was
 * applied, the state fetched next says).
 */
export type PressOutcome =
    | { readonly kind: "ok" }
    | { readonly kind: "ending"; readonly line: string }
    | { readonly kind: "failure"; readonly line: string };

export async function pressed(post: () => Promise<Pick<Response, "ok" | "status" | "text">>, label: string): Promise<PressOutcome> {
    const got = await fetched(post);
    if (got.kind === "failed") {
        return { kind: "failure", line: `! ${label}: ${got.reason}` };
    }

    if (got.status === 503) {
        return { kind: "ending", line: `! ${label}: ${got.body ?? "the session is ending"}` };
    }

    return got.ok ? { kind: "ok" } : { kind: "failure", line: `! ${label}: ${got.body ?? BODY_LOST}` };
}

/**
 * What the panel knows: the last state confirmed by GET /api/state (none before the first), the phase the socket
 * announced since it, whether the session answered its end, and the input values the developer set, by `inputKey`.
 */
export interface View {
    readonly state: PanelState | undefined;
    readonly pending: Shown | undefined;
    readonly ending: boolean;
    readonly inputs: ReadonlyMap<string, string>;
}

/** The header's two texts: the login line (empty before a state), and the session line: the phase now, the last state confirmed apart from it, the end. */
export function headerOf(view: View): { readonly login: string; readonly session: string } {
    const { state } = view;
    let confirmed: string | undefined;
    if (state !== undefined) {
        // the login is the same demo account either way; what differs is the access it gets (login.sh's group)
        confirmed = state.phase === "running" ? `session: ${state.user === "root" ? "administrator-capable" : "limited"}` : `container: ${state.phase}`;
    }

    let current = confirmed ?? "waiting for the session's state";
    if (view.pending !== undefined) {
        // the lifecycle's word is the phase now, with the words it is held with; the last state confirmed (its user may be an earlier session's) stays apart until a state replaces it
        const now = `container: ${view.pending.phase}${view.pending.reason === undefined ? "" : `: ${view.pending.reason}`}`;
        current = confirmed === undefined ? now : `${now}; last confirmed: ${confirmed}`;
    }

    return { login: state === undefined ? "" : `log in as ${state.login}`, session: `${current}${view.ending ? "; the session is ending" : ""}` };
}

/** A device as the panel names it, in the header's pick and over its block: its alias, then its path's last segment. */
export function deviceName(device: Device): string {
    return `${device.alias} (${basename(device.path)})`;
}

/** The Cockpit URL on the host the panel was reached by (a port forward and a direct visit both work); none before a confirmed state supplied the port. */
export function cockpitUrlOf(hostname: string, state: PanelState | undefined): string | undefined {
    return state === undefined ? undefined : `http://${hostname}:${state.cockpitPort}/bluetooth`;
}

/** Why the row cannot be pressed now: the session ending, a phase announced since the last state, the server's reason, or no device to pick; undefined when it can. */
export function blockerOf(view: View, row: Control): string | undefined {
    if (view.ending) {
        return "the session is ending";
    }

    if (view.pending !== undefined) {
        return pendingBlocker(view.pending, row);
    }

    if (row.disabled !== undefined) {
        return row.disabled;
    }

    if (row.device !== undefined && (view.state?.devices.length ?? 0) === 0) {
        return "no device to act on";
    }

    return undefined;
}

/**
 * The row's blocker while a lifecycle change announced since the last state is on its way: the session rows and a
 * reset follow the route's own table for what the lifecycle shows (the phase, whether a stop may be tried again), so
 * the panel never offers a press the route answers 409 to; any other row waits for the state, told why it is held.
 */
function pendingBlocker(pending: Shown, row: Control): string | undefined {
    const { phase, retryable, reason } = pending;
    const run = row.run;
    if (phase === "running") {
        // the stop alone enables: whether a restart is to the session running now, and what the other rows may do, is the fetched state's to say
        return isAction(run) && run.action === "stop-container" ? undefined : "the container is running now; its state is on its way";
    }

    if (isAction(run) && (run.action === "stop-container" || run.action === "restart-session")) {
        return sessionBlocker(phase, retryable, run.action);
    }

    if (isAction(run) && run.action === "reset-world" && retryable) {
        return undefined;
    }

    return `the container is ${phase} now${reason === undefined ? "" : `: ${reason}`}; its state is on its way`;
}

/** Where a row's input keeps the value the developer set: by row and input name, and by device for a row that repeats under each. */
export function inputKey(row: Pick<Row, "id">, name: string, device?: string): string {
    return device === undefined ? `${row.id} ${name}` : `${row.id} ${name} ${device}`;
}

/** The value the row's named input shows: the one the developer set, while the row still offers it, else the row's own (a slider's start, a pick's first option); none for an input the row lacks. */
export function inputValueOf(view: View, row: Control, name: string, device?: string): string | undefined {
    const input = row.inputs?.[name];
    if (input === undefined) {
        return undefined;
    }

    const set = view.inputs.get(inputKey(row, name, device));
    if (input.kind === "select") {
        return set !== undefined && input.options.includes(set) ? set : input.options[0];
    }

    return set ?? String(input.start);
}

/** The answer of a request, as the panel's fetch gives it. */
type Answer = Pick<Response, "ok" | "status" | "text">;

/** The panel a press draws on: the view as it is now, and how to show the next one with a line to log when there is one. */
export interface Pressable<V extends View> {
    readonly current: () => V;
    readonly show: (view: V, line: string | undefined) => void;
}

/**
 * A press, start to finish: the request; its answer shown when there is one to show (the session's end applied and
 * rendered before the state is awaited, so no fetch that hangs or fails keeps it off the screen); then the panel's
 * state refresh, once, which applies what it fetched by its own rules.
 */
export async function pressing<V extends View>(label: string, post: () => Promise<Answer>, refresh: () => Promise<unknown>, panel: Pressable<V>): Promise<void> {
    const outcome = await pressed(post, label);
    if (outcome.kind !== "ok") {
        panel.show(outcome.kind === "ending" ? withAnswer(panel.current(), { kind: "ending" }) : panel.current(), outcome.line);
    }

    await refresh();
}

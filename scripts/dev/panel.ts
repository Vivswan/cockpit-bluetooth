// The control panel's browser side: the table's rows as buttons, a click as one POST, the Cockpit page in a named
// window that every "built" event re-navigates, and the two live logs over one websocket.
import type { SessionUser } from "../../test/harness/container/session-user";
import type { Phase, Shown } from "./container";
import { basename } from "cockpit-path";
import { GROUPS } from "./controls";
import type { Control, Device } from "./fake";
import { Refresher } from "./refresh";
import { blockerOf, cockpitUrlOf, fetchState, headerOf, inputValueOf, mockLine, pressing, refreshesOn, withAnswer } from "./view";

const WINDOW_NAME = "cockpit-bluetooth-dev";
const MAX_LINES = 500;
const RECONNECT_MS = { first: 500, cap: 8000 };
const REFRESH_SOON_MS = 300;
/** What the panel shows before any state was confirmed: nothing to act on. */
const EMPTY_STATE: PanelState = { cockpitPort: 0, login: "", phase: "absent", user: undefined, rows: [], devices: [] };
// What view.ts draws from (state, pending, ending, inputs; its doc says what each is), plus the Cockpit window.
const view: { state: PanelState | undefined; cockpit: WindowProxy | null; pending: Shown | undefined; ending: boolean; inputs: Map<string, string> } = {
    state: undefined,
    cockpit: null,
    pending: undefined,
    ending: false,
    inputs: new Map(),
};

/** The state the rows and devices are drawn from: the last confirmed, else the empty one. */
function shown(): PanelState {
    return view.state ?? EMPTY_STATE;
}

/** What GET /api/state answers: the login as `user / password`; `user` is the session of a starting or running container. */
export interface PanelState {
    readonly cockpitPort: number;
    readonly login: string;
    readonly phase: Phase;
    readonly user: SessionUser | undefined;
    readonly rows: readonly Control[];
    readonly devices: readonly Device[];
}

/** What the websocket carries, server to panel. */
export type PanelEvent =
    | { readonly kind: "built" }
    | { readonly kind: "mock"; readonly line: string }
    | { readonly kind: "container"; readonly line: string }
    | { readonly kind: "call"; readonly line: string; readonly error: boolean }
    | ({ readonly kind: "session" } & Shown);

function byId<T extends HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

function openCockpit(): void {
    const url = cockpitUrlOf(location.hostname, view.state);
    if (url !== undefined) {
        view.cockpit = window.open(url, WINDOW_NAME);
    }
}

/** Setting a cross-origin window's location is the one navigation the browser allows its opener. */
function reloadCockpit(): void {
    const url = cockpitUrlOf(location.hostname, view.state);
    if (url !== undefined && view.cockpit !== null && !view.cockpit.closed) {
        view.cockpit.location.href = url;
    }
}

function renderHeader(): void {
    const header = headerOf(view);
    byId("login").textContent = header.login;
    byId("session").textContent = header.session;
    // the button opens nothing before a confirmed state supplied Cockpit's port (panel.html starts it disabled)
    byId<HTMLButtonElement>("open").disabled = cockpitUrlOf(location.hostname, view.state) === undefined;
}

function renderDevices(): void {
    const select = byId<HTMLSelectElement>("device");
    const picked = select.value;
    const options = shown().devices.map((device) => new Option(`${device.alias} (${basename(device.path)})`, device.path));
    select.replaceChildren(...options);

    if (shown().devices.some((device) => device.path === picked)) {
        select.value = picked;
    }
}

function inputElement(row: Control): HTMLInputElement | HTMLSelectElement | undefined {
    if (row.input === undefined) {
        return undefined;
    }

    // the value the developer set survives the re-render every refresh brings (view.ts keeps it by row ID)
    const value = inputValueOf(view, row) ?? "";
    if (row.input.kind === "select") {
        const select = document.createElement("select");
        select.replaceChildren(...row.input.options.map((option) => new Option(option)));
        select.value = value;
        return select;
    }

    const range = document.createElement("input");
    range.type = "range";
    range.min = String(row.input.min);
    range.max = String(row.input.max);
    range.value = value;
    return range;
}

function rowElement(row: Control): HTMLElement {
    const line = document.createElement("div");
    line.className = "row";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = row.label;
    const input = inputElement(row);
    const reason = blockerOf(view, row);
    line.append(button);

    if (input !== undefined) {
        const shown = document.createElement("output");
        shown.textContent = input.value;
        input.addEventListener("input", () => {
            shown.textContent = input.value;
            view.inputs.set(row.id, input.value);
        });
        line.append(input, shown);
    }

    if (reason !== undefined) {
        button.disabled = true;
        const note = document.createElement("small");
        note.textContent = reason;
        line.append(note);
    }

    button.addEventListener("click", () => void press(row, input?.value));

    return line;
}

function renderRows(): void {
    const sections = GROUPS.map((group) => {
        const section = document.createElement("section");
        const heading = document.createElement("h2");
        heading.textContent = group;
        section.append(heading, ...shown().rows.filter((row) => row.group === group).map(rowElement));
        return section;
    });
    byId("controls").replaceChildren(...sections);
}

function render(): void {
    renderHeader();
    renderDevices();
    renderRows();
}

// The state fetches: refresh.ts says when one runs and which answer counts; view.ts says what an answer does to the
// view; here, the view takes it and a failure's line is logged. The retries run only while the socket is open.
const refreshes = new Refresher(
    () => fetchState(() => fetch("/api/state")),
    (answer) => {
        Object.assign(view, withAnswer(view, answer));
        if (answer.kind === "failure") {
            appendLine("mock", answer.line, "error");
        }
        render();
    },
    window,
    { first: RECONNECT_MS.first, cap: RECONNECT_MS.cap, soon: REFRESH_SOON_MS },
);

/** One press: the row's id with the device picked and the input's value; the reply lands in the log over the socket. */
async function press(row: Control, value: string | undefined): Promise<void> {
    const body: Record<string, string> = {};
    if (row.device === true) {
        body.device = byId<HTMLSelectElement>("device").value;
    }

    if (value !== undefined) {
        body.value = value;
    }

    // one guarded request; whatever it came to, the state is fetched once after it (a refresh like any other, stale
    // once a newer one began), the press never repeated; the press's own answer is shown as it comes
    const post = () => fetch(`/api/call/${row.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    await pressing(row.label, post, () => refreshes.fetch(), {
        current: () => view,
        show: (next, line) => {
            if (line !== undefined) {
                appendLine("mock", line, "error");
            }
            Object.assign(view, next);
            render();
        },
    });
}

function appendLine(pane: "mock" | "container", text: string, className = ""): void {
    const pre = byId<HTMLPreElement>(pane);
    const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
    const span = document.createElement("span");
    span.className = className;
    span.textContent = `${text}\n`;
    pre.append(span);

    while (pre.childElementCount > MAX_LINES) {
        pre.firstElementChild?.remove();
    }

    if (atEnd) {
        pre.scrollTop = pre.scrollHeight;
    }
}

/** dbusmock stamps each call with epoch seconds; the panel shows the clock time instead. */
function withClock(record: ReturnType<typeof mockLine>, line: string): string {
    return record.seconds === undefined ? line : `${new Date(record.seconds * 1000).toLocaleTimeString()} ${record.text}`;
}

function handle(event: PanelEvent): void {
    switch (event.kind) {
        case "built":
            reloadCockpit();
            return;
        case "mock": {
            // parsed once: the clock from the stamp, the refresh from the method. A call the fake received from anyone
            // (Cockpit's Forget, a pairing) may have changed the world; the panel's own reads did not, and its own
            // presses refresh themselves
            const record = mockLine(event.line);
            appendLine("mock", withClock(record, event.line));
            if (refreshesOn(record.text)) {
                refreshes.soon();
            }
            return;
        }
        case "container":
            appendLine("container", event.line);
            return;
        case "call":
            appendLine("mock", event.line, event.error ? "error" : "call");
            return;
        case "session":
            // what the lifecycle shows now is the latest word, rendered at once; the state fetched then confirms or replaces it
            view.pending = { phase: event.phase, retryable: event.retryable, reason: event.reason };
            render();
            void refreshes.fetch();
            if (event.phase === "running") {
                reloadCockpit();
            }
            return;
    }
}

/** Keeps one socket open; a lost one is reopened after a delay that doubles up to the cap. */
function connect(delay: number): void {
    // The socket follows the page's scheme: wss behind https, ws on the plain loopback the dev script serves.
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/ws`);
    let next = Math.min(delay * 2, RECONNECT_MS.cap);
    socket.onopen = () => {
        next = RECONNECT_MS.first;
        refreshes.online = true;
        byId("mock").replaceChildren();
        byId("container").replaceChildren();
        // the server replays its log over the new socket; the state is fetched afresh too
        void refreshes.fetch();
    };
    socket.onmessage = (message) => handle(JSON.parse(String(message.data)) as PanelEvent);
    socket.onclose = () => {
        refreshes.online = false;
        setTimeout(() => connect(next), delay);
    };
}

byId("open").addEventListener("click", openCockpit);
connect(RECONNECT_MS.first);

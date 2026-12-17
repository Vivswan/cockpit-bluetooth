// The control panel's server side: the routes a browser and a probe hit (the page, its code, a static alive route,
// the state, a press), the event stream the sockets subscribe to, and which rows can be pressed now. Everything
// here acts on a `World` handed in, so a test drives the actual routes with injected dependencies.
import { EventEmitter } from "node:events";
import type { Server, ServerWebSocket } from "bun";

import { READY_TIMEOUT_MS } from "../../test/harness/container/engine";
import { describe } from "../../test/harness/describe";
import { type Actor, Refusal, call, runAction } from "./actions";
import type { HarnessContainer } from "./container";
import { CONTROLS, type Fill, isAction, sessionBlocker } from "./controls";
import { type Control, controlsOffered, defaultAgentIn, devicesIn, inventory, offeredMethods } from "./fake";
import type { PanelEvent, PanelState } from "./panel";
import type { Session } from "./session";

const TOPIC = "panel";

// a restart holds its request open for the whole readiness wait; Bun's default idle timeout of 10 s would cut it
const PANEL_IDLE_TIMEOUT_S = READY_TIMEOUT_MS / 1000 + 10;

const HISTORY_LINES = 500;

const LOGGED_KINDS = new Set<PanelEvent["kind"]>(["mock", "container", "call"]);

/** The panel's event stream: the last log lines for a panel that opens later, and `event` for the live sockets. */
export class Events extends EventEmitter<{ event: [string] }> {
    private readonly history: PanelEvent[] = [];

    publish(event: PanelEvent): void {
        if (LOGGED_KINDS.has(event.kind)) {
            this.history.push(event);
            if (this.history.length > HISTORY_LINES) {
                this.history.shift();
            }
        }

        this.emit("event", JSON.stringify(event));
    }

    replay(socket: ServerWebSocket<unknown>): void {
        for (const event of this.history) {
            socket.send(JSON.stringify(event));
        }
    }
}

/**
 * Everything the panel's routes act on: what the actions act on, the event stream, the panel's code; `controls` is
 * the table as the running fake can serve it, known once it answered; `startup` is pending until the URLs were
 * announced, and no row works before that.
 */
export interface World extends Actor {
    readonly harness: HarnessContainer;
    readonly session: Session;
    readonly events: Events;
    readonly cockpitPort: number;
    /** the login as the panel shows it, `user / password` */
    readonly login: string;
    /** the panel's page and its bundled code */
    readonly panelHtml: string;
    readonly panelJs: string;
    controls: readonly Control[];
    startup: "pending" | "done";
}

/**
 * Why a row cannot be pressed now, or undefined when it can: nothing before the start-up completed; a row the fake
 * cannot serve stays disabled; while the container is not running only the session rows work, and only when they can
 * do something; the session running now is not restarted into itself.
 */
function blockerNow(world: World, row: Control): string | undefined {
    const { phase, user } = world.harness;
    if (world.startup === "pending") {
        return "the session is starting";
    }

    if (row.disabled !== undefined) {
        return row.disabled;
    }

    const run = row.run;
    if (isAction(run) && run.action === "restart-session" && phase === "running" && run.user === user) {
        return "the session running now";
    }

    if (phase === "running") {
        return undefined;
    }

    if (isAction(run) && (run.action === "stop-container" || run.action === "restart-session")) {
        return sessionBlocker(phase, world.harness.retryable, run.action);
    }

    // a container held after a refusal (a failed start's cleanup, an engine that could not tell) can still be reset
    if (isAction(run) && run.action === "reset-world" && world.harness.retryable) {
        return undefined;
    }

    const reason = world.harness.reason;

    return reason === undefined ? `the container is ${phase}` : `the container is ${phase}: ${reason}`;
}

/** The table as the panel can press it now. */
function controlsNow(world: World): Control[] {
    return world.controls.map((row): Control => {
        const disabled = blockerNow(world, row);
        if (disabled === undefined) {
            return row;
        }

        return { ...row, disabled };
    });
}

/** The first name in `values` the row declares no input of: a placeholder the route derives from the device pick (device, adapter, hci, address), or any other, which must never reach a call. */
function undeclaredValue(row: Control, fill: Fill): string | undefined {
    const declared = new Set(Object.keys(row.inputs ?? {}));

    return Object.keys(fill.values ?? {}).find((name) => !declared.has(name));
}

async function press(world: World, id: string, fill: Fill): Promise<Response> {
    const row = controlsNow(world).find((control) => control.id === id);
    if (row === undefined) {
        return new Response(`no control ${id}`, { status: 404 });
    }

    if (row.disabled !== undefined) {
        return new Response(row.disabled, { status: 409 });
    }

    const stray = undeclaredValue(row, fill);
    if (stray !== undefined) {
        return new Response(`values names ${JSON.stringify(stray)}, which ${id} has no input of`, { status: 400 });
    }

    try {
        // the row carries its action; the narrowed `run` rides along, so the action row is the one the row describes
        const { run } = row;
        if (isAction(run)) {
            await runAction(world, { ...row, run });
        } else {
            await call(world, run, fill);
        }
    } catch (error) {
        // a refusal is the press's answer, in the action's words
        if (error instanceof Refusal) {
            return new Response(error.message, { status: 409 });
        }

        // anything else failed on the way: the calls pane carries the failure, the answer says only that it failed
        world.publish({ kind: "call", line: `! ${describe(error)}`, error: true });
        return new Response(`${id} failed; the calls pane has the error`, { status: 500 });
    }

    return new Response("ok");
}

/** The request's media type, lower-cased, without its parameters; "" when the header is absent. */
function mediaType(request: Request): string {
    return (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
}

/** The press's body, or undefined when it is not a JSON object. */
async function fillOf(request: Request): Promise<Fill | undefined> {
    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return undefined;
    }

    if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return undefined;
    }

    return body as Fill;
}

/** The state the panel draws from; the fake's objects are read once, while a container runs (none while org.bluez is off the bus). */
async function stateOf(world: World): Promise<PanelState> {
    const objects = world.harness.phase === "running" ? await inventory(world.exec) : undefined;

    return {
        cockpitPort: world.cockpitPort,
        login: world.login,
        phase: world.harness.phase,
        user: world.harness.user,
        rows: controlsNow(world),
        devices: devicesIn(objects ?? {}),
        defaultAgent: defaultAgentIn(objects),
    };
}

export async function route(world: World, request: Request, server: Pick<Server<undefined>, "upgrade">): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
        if (server.upgrade(request)) {
            return undefined;
        }

        return new Response("not a websocket request", { status: 400 });
    }

    if (url.pathname === "/") {
        return new Response(Bun.file(world.panelHtml));
    }

    // the probe another session makes before it starts: static, so a busy engine never reads as a free port
    if (url.pathname === "/alive") {
        return new Response("ok");
    }

    if (url.pathname === "/panel.js") {
        return new Response(world.panelJs, { headers: { "content-type": "text/javascript" } });
    }

    // once the shutdown began no command starts: it would outlive the session
    if (url.pathname.startsWith("/api/") && world.session.shutdown !== undefined) {
        return new Response("the session is ending", { status: 503 });
    }

    if (url.pathname === "/api/state") {
        return Response.json(await stateOf(world));
    }

    const pressed = /^\/api\/call\/([\w-]+)$/.exec(url.pathname);
    if (pressed !== null && request.method === "POST") {
        // A page on another site can send a form or text POST to this loopback server without asking; a JSON content
        // type, like any type outside the form kinds, makes the browser ask first, and this server answers no preflight.
        if (mediaType(request) !== "application/json") {
            return new Response("a press carries application/json", { status: 415 });
        }
        const fill = await fillOf(request);
        if (fill === undefined) {
            return new Response("the body is a JSON object: {device?, values?}", { status: 400 });
        }

        return press(world, pressed[1], fill);
    }

    return new Response("not found", { status: 404 });
}

/** The panel on the loopback; every event goes to the sockets subscribed to the one topic. */
export function servePanel(world: World, port: number): Server<undefined> {
    const server = Bun.serve({
        port,
        hostname: "127.0.0.1",
        idleTimeout: PANEL_IDLE_TIMEOUT_S,
        fetch: (request, bunServer) => route(world, request, bunServer),
        websocket: {
            open(socket) {
                world.events.replay(socket);
                socket.subscribe(TOPIC);
            },
            // the panel sends nothing over the socket: a click is a POST
            message: () => undefined,
        },
    });
    world.events.on("event", (text) => server.publish(TOPIC, text));

    return server;
}

/** The table as the running fake serves it, found by a bus listing in the container; the session's end wins over one that stalls. */
export async function discoverControls(world: World): Promise<number | undefined> {
    const found = await world.session.untilDone(offeredMethods(world.exec, CONTROLS));
    if ("ended" in found) {
        return found.ended;
    }

    world.controls = controlsOffered(CONTROLS, found.value);

    return undefined;
}

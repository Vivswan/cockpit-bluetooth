// One document for the whole unit run, bun's documented happy-dom setup, loaded through bunfig.toml's preload. A file
// registering its own DOM cannot give it back whole: happy-dom's unregister removes the string-keyed globals alone,
// and React's act flag has no owner to clear it, so the next file inherits both.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// happy-dom supplies the document and its DOM; the runtime stays Bun's. Registration also replaces these globals with
// happy-dom's own: Bun checks AbortSignal and Response by identity (Bun.spawn refuses happy-dom's signal, Bun.serve
// its Response), and happy-dom's clearTimeout ends its timer through a task manager that schedules one more 1 ms
// timer, so under jest.useFakeTimers a cleared timer stays counted until the clock moves. Their descriptors are
// taken before the registration and put back after it. Event, EventTarget, CustomEvent and navigator stay
// happy-dom's, the document's own.
const RUNTIME = [
    "AbortController",
    "AbortSignal",
    "Blob",
    "clearInterval",
    "clearTimeout",
    "DOMException",
    "fetch",
    "File",
    "FormData",
    "Headers",
    "queueMicrotask",
    "Request",
    "Response",
    "setInterval",
    "setTimeout",
    "TransformStream",
    "URL",
    "WebSocket",
    "WritableStream",
] as const;
const kept = RUNTIME.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);

GlobalRegistrator.register();
for (const [name, descriptor] of kept) {
    if (descriptor !== undefined) Object.defineProperty(globalThis, name, descriptor);
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

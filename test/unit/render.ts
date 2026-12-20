// A React tree mounted into the document for a component test, on the happy-dom document test/unit/dom.ts registers:
// the host the tree renders into, a way to render into the same root again, and the take-down of both when the
// `using` binding leaves scope, an assertion's throw included. Renders run under React's act, so effects have run
// before the test reads the markup.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

/** A mounted tree: its host in the document and a re-render into the same root; disposal unmounts the tree and removes the host. */
export class Rendered implements Disposable {
    readonly host: HTMLElement;

    readonly #root: Root;

    constructor(element: ReactNode) {
        this.host = document.createElement("div");
        document.body.append(this.host);
        this.#root = createRoot(this.host);
        this.render(element);
    }

    /** Renders `element` into the same root. */
    render(element: ReactNode): void {
        act(() => this.#root.render(element));
    }

    [Symbol.dispose](): void {
        act(() => this.#root.unmount());
        this.host.remove();
    }
}

/** Renders `element` into a fresh host appended to the document; take it with `using`. */
export function renderInto(element: ReactNode): Rendered {
    return new Rendered(element);
}

// What the harness unit tests share: a client that ends when told, as the attached engine client does when its
// container stops, and a file in a scratch directory of its own that goes with the test, a failed write included.
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Attached } from "../../harness/attached";

/** How a fake client behaves: whether SIGTERM ends it, and whether its `exited` rejects instead of ever settling. */
interface Behaviour {
    readonly leaves?: boolean;
    readonly exitedRejects?: string;
}

/** A client that ends when `end` is called; one that `leaves` ends on SIGTERM too. */
export function fakeClient({ leaves = true, exitedRejects }: Behaviour = {}): { client: Attached; end: (code: number) => void } {
    const { promise, resolve: settle, reject } = Promise.withResolvers<number>();
    // a rejection nobody awaited yet must not surface as unhandled before the one listener attaches to it
    promise.catch(() => undefined);
    if (exitedRejects !== undefined) reject(new Error(exitedRejects));
    const state = { exitCode: null as number | null, signalCode: null as string | null };
    const end = (code: number): void => {
        state.exitCode = code;
        settle(code);
    };
    const client: Attached = {
        get exitCode() {
            return state.exitCode;
        },
        get signalCode() {
            return state.signalCode;
        },
        exited: promise,
        kill: () => {
            if (leaves) end(143);
        },
    };

    return { client, end };
}

/** A file `name` holding `content` in a scratch directory of its own, disposed with the test; disposal is bound before the write, so a failed write leaves nothing. */
export function scratchFile(name: string, content: string): { readonly path: string } & Disposable {
    const scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-harness-"));
    const fixture = { path: join(scratch.path, name), [Symbol.dispose]: () => scratch[Symbol.dispose]() };
    try {
        writeFileSync(fixture.path, content);
    } catch (error) {
        fixture[Symbol.dispose]();
        throw error;
    }

    return fixture;
}

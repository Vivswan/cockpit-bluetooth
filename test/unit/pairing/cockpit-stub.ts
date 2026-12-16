// The `cockpit` module for unit tests of the page side: gettext and format as the page uses them, and a spawn
// that hands out fake processes the test drives. Call installCockpitStub() before importing a module that
// imports cockpit; the import must be dynamic, since static imports run before any statement.

import { mock } from "bun:test";

/** One spawned process as the test sees it: what the page wrote (data and the stream flag), and the callbacks to feed. */
export interface FakeProcess {
    readonly inputs: [string | null, boolean][];
    stream: (data: string) => number;
    done: (rest: string) => void;
    fail: (error: Error, rest?: string) => void;
}

export const processes: FakeProcess[] = [];

function format(template: string, ...args: unknown[]): string {
    return template.replace(/\$(\d)/g, (_match, index: string) => String(args[Number(index)]));
}

function spawn(): unknown {
    const process: FakeProcess = {
        inputs: [],
        stream: () => 0,
        done: () => undefined,
        fail: () => undefined,
    };
    processes.push(process);
    const handle = {
        stream(callback: (data: string) => number) {
            process.stream = callback;
            return handle;
        },
        done(callback: (rest: string) => void) {
            process.done = callback;
            return handle;
        },
        fail(callback: (error: Error, rest?: string) => void) {
            process.fail = callback;
            return handle;
        },
        input(data: string | null, stream: boolean) {
            process.inputs.push([data, stream]);
            return handle;
        },
        close: () => undefined,
    };

    return handle;
}

export function installCockpitStub(): void {
    mock.module("cockpit", () => ({
        default: { gettext: (text: string) => text, format, spawn },
        BasicError: class BasicError extends Error {},
    }));
}

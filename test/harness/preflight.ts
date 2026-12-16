/// <reference types="bun" />
// What a harness run does before it starts a container: refuses a port something holds, and removes the containers
// an earlier run of its own kind and port left behind (a SIGKILL, a lost host), never a live run's. Two guards keep a
// second invocation on one checkout, kind and port from taking the first's container: the port guard runs before the
// sweep, and the sweep spares a container whose owner process is alive. The sweep reaches labelled containers only:
// an orphan that still listens on the port keeps it until a removal by hand, since the port guard refuses first and
// cannot tell who listens. The sweep is two commands, since docker has no `rm --filter`; the ids between them are
// what this process listed a moment before.

import type { Run } from "./attached";
import { CHECKOUT_ID, CHECKOUT_LABEL, type Engine, OWNER_LABEL, type RunLabels } from "./container/engine";
import { describe } from "./describe";
import { failed, ok, parse, type Reading } from "./reading";

/**
 * Whether nothing on the host answers the port: a refused connection is free; an accepted one is held by a listener
 * the probe cannot identify, and the failure offers this checkout's container listing as a diagnostic, which may not
 * show it; any other failure of the probe says nothing about who holds the port.
 */
export async function portFree(port: number, engine: Engine): Promise<Reading<string>> {
    try {
        const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
        socket.end();
        const list = `${engine} ps --all --filter label=${CHECKOUT_LABEL}=${CHECKOUT_ID}`;

        return failed(`port ${port} in use on the host: an unidentified listener holds it; \`${list}\` lists this checkout's containers, which may not show it`);
    } catch (error) {
        const code = (error as { code?: string }).code;
        return code === "ECONNREFUSED" ? ok("free") : failed(`port ${port}: ${describe(error)}`);
    }
}

/** Whether the process is alive: a signal 0 reaches it, or is refused for a process that is not ours. */
function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as { code?: string }).code === "EPERM";
    }
}

/**
 * Removes this checkout's leftover containers of `labels`' kind and port: those whose owner process is gone, read
 * from the owner label beside each id in the listing; one whose owner is alive is a live run's and stays, counted.
 * "none" or "removed <n>", with the live ones named; a listing or a removal that failed is the failure as it is.
 */
export function sweep(engine: Engine, labels: RunLabels, run: Run, timeoutMs: number, isAlive: (pid: number) => boolean = alive): Reading<string> {
    const format = `{{.ID}} {{.Label "${OWNER_LABEL}"}}`;
    const listed = run(engine, ["ps", "--all", "--filter", labels.filter, "--format", format], timeoutMs);

    return parse(listed, (output) => {
        const orphans: string[] = [];
        let live = 0;
        for (const line of output.stdout.split("\n").filter((text) => text !== "")) {
            const [id = "", owner = ""] = line.split(" ");
            const pid = Number(owner);
            if (owner !== "" && Number.isInteger(pid) && isAlive(pid)) {
                live += 1;
                continue;
            }

            orphans.push(id);
        }

        const kept = live === 0 ? "" : `, ${live} of a live run kept`;
        if (orphans.length === 0) return `none${kept}`;

        return parse(run(engine, ["rm", "--force", ...orphans], timeoutMs), () => `removed ${orphans.length}${kept}`);
    });
}

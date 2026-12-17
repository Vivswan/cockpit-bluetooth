/// <reference types="bun" />
// A poll over a container that must stay up, for the package runner's rows: settle.ts's `settle`, with the client's
// end refusing every reading. The end is read through attached.ts's accessor alone, before the poll and after the
// reading the poll accepted, so a reading taken while the client was leaving (a synchronous command that outlived it)
// never passes; the poll's own ticks stop at the first one after the end was recorded.

import { type Attached, type End, endedOf, endLine, endOf, logTail } from "../attached";
import { failed, type Reading } from "../reading";
import { settle } from "../settle";

/** What a poll attends to: the client whose end refuses the readings, its name and log for the failure, what the readings wait for, and the poll's bound and pace. */
export interface Attended {
    readonly client: Attached;
    readonly clientName: string;
    readonly log: string;
    /** What the readings wait for, named in the failure: "the token was served". */
    readonly before: string;
    readonly timeoutMs: number;
    readonly intervalMs: number;
}

/** The failure a recorded end makes of the row: the end's line, what it came before, and the log's tail. */
function left<T>({ clientName, before, log }: Attended, end: End): Reading<T> {
    return failed(`${endLine(clientName, end)} before ${before}; log: ${logTail(log)}`);
}

/**
 * Polls `read` as `settle` does, under the client's end: one recorded before the poll, or by the time the poll
 * accepted a reading, refuses the row whatever the reading says; the poll's ticks stop at the first one after the one
 * listener's notice.
 */
export async function settleAttached<T>(attended: Attended, read: () => Reading<T>, accept: (value: T) => boolean): Promise<Reading<T>> {
    const { client, timeoutMs, intervalMs } = attended;
    const earlier = await endOf(client);
    if (earlier !== null) return left(attended, earlier);

    // the listener's notice alone; the end itself is read through endOf once the poll returned
    let noticed = false;
    void endedOf(client).then(() => {
        noticed = true;
    });
    const settled = await settle(() => (noticed ? failed<T>("the client left before the reading") : read()), accept, timeoutMs, intervalMs);
    const end = await endOf(client);
    if (end !== null) return left(attended, end);

    return settled;
}

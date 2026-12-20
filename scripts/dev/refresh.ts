// The panel's state fetches, scheduled: the newest fetch wins (an older one's answer is dropped), one fetch for a
// burst of mock lines, and after a failed fetch a retry under a delay that doubles up to the cap, one timer at a
// time: any later fetch cancels it, a state that landed resets the delay. The clock is a parameter, so a test drives it.
import type { StateAnswer } from "./view";

/** The timers the schedule runs on: the window's in the panel, a test's otherwise. */
export interface Clock<T> {
    readonly setTimeout: (run: () => void, ms: number) => T;
    readonly clearTimeout: (timer: T) => void;
}

/** The schedule's delays: a retry's first and largest, and how long a burst of mock lines is gathered for. */
export interface Delays {
    readonly first: number;
    readonly cap: number;
    readonly soon: number;
}

/**
 * Tries a failed fetch again only while `online`, the socket open.
 * Going offline cancels a retry waiting, and the reopened socket fetches afresh.
 */
export class Refresher<T> {
    private connected = false;

    private count = 0;

    private retryMs: number;

    private retry: T | undefined;

    private due: T | undefined;

    constructor(
        private readonly get: () => Promise<StateAnswer>,
        private readonly apply: (answer: StateAnswer) => void,
        private readonly clock: Clock<T>,
        private readonly delays: Delays,
    ) {
        this.retryMs = delays.first;
    }

    get online(): boolean {
        return this.connected;
    }

    set online(value: boolean) {
        this.connected = value;
        if (!value) {
            this.cancelRetry();
        }
    }

    /**
     * A fetch now: its answer applied unless a newer fetch began meanwhile (undefined then, nothing applied). A
     * failure is tried again later, under this schedule's one timer; a state resets the delay to the first.
     */
    async fetch(): Promise<StateAnswer | undefined> {
        this.cancelRetry();
        this.count += 1;
        const started = this.count;
        const answer = await this.get();
        if (started !== this.count) {
            return undefined;
        }

        this.apply(answer);
        if (answer.kind === "failure") {
            this.retryLater();
        } else if (answer.kind === "state") {
            this.retryMs = this.delays.first;
        }

        return answer;
    }

    /** One fetch soon, for a burst of mock lines: a second call while one is due adds nothing. */
    soon(): void {
        if (this.due !== undefined) {
            return;
        }

        this.due = this.clock.setTimeout(() => {
            this.due = undefined;
            void this.fetch();
        }, this.delays.soon);
    }

    private retryLater(): void {
        if (!this.online) {
            return;
        }

        this.retry = this.clock.setTimeout(() => {
            this.retry = undefined;
            void this.fetch();
        }, this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, this.delays.cap);
    }

    private cancelRetry(): void {
        if (this.retry !== undefined) {
            this.clock.clearTimeout(this.retry);
            this.retry = undefined;
        }
    }
}

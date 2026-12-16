// The host between the helper's lines and the one open prompt, read as one ordered trace: a repeated display
// before the identity arrived still opens as that display, a cancel while the identity loads ends the prompt,
// callbacks may change under an open prompt, our own pairing is cancelled before the prompt answers, a request
// about a device being cancelled is declined unseen, a prompt that closed acts no more, and a new helper's "r1"
// never takes the old helper's identity.

import { describe, expect, test } from "bun:test";
import { PromptHost, type PromptHostDeps, type PromptSession } from "../../../../src/pairing/prompts/host";
import type { DeviceIdentity } from "../../../../src/pairing/prompts/identity";
import type { HelperMessage, PairingRequest } from "../../../../src/pairing/protocol";

const DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_03";
const OTHER = "/org/bluez/hci0/dev_00_11_22_33_44_04";
const IDENTITY: DeviceIdentity = {
    alias: "Test phone",
    address: "00:11:22:33:44:03",
    adapterAlias: "Workshop computer",
    adapterAddress: "00:11:22:00:00:01",
};
const OLD_IDENTITY: DeviceIdentity = { ...IDENTITY, alias: "Old phone" };

function display(req: string, entered: number, incoming = true): PairingRequest {
    return { type: "request", req, kind: "display-passkey", device: DEVICE, incoming, passkey: 42817, entered };
}

function confirm(req: string, device = DEVICE, incoming = true): PairingRequest {
    return { type: "request", req, kind: "confirm", device, incoming, passkey: 42817, deadline_ms: 55000 };
}

function cancelled(req: string): HelperMessage {
    return { type: "request-cancelled", req };
}

/**
 * A host over fakes. Every call the host makes lands in one trace, in order; `render` returns the session and
 * `show` records it, so an opening counts only when the slot was told to show it. Identity reads resolve one at
 * a time, oldest first, when the test says so. The deps object can be swapped, as a re-render does, and the
 * devices being cancelled can be set.
 */
function harness() {
    const trace: string[] = [];
    const shown: PromptSession[] = [];
    const pending: ((identity: DeviceIdentity) => void)[] = [];
    const cancelling = new Set<string>();
    let tag = "first";
    const deps = (): PromptHostDeps => {
        const owner = tag;
        return {
            reply: (req, reply) => trace.push(`reply ${req} ${reply.ok ? "ok" : reply.reason}`),
            cancelPairing: (device) => trace.push(`cancel ${device} via ${owner}`),
            declines: (device) => cancelling.has(device),
            slot: () => ({
                show: (dialog) => {
                    const session = dialog as PromptSession;
                    shown.push(session);
                    trace.push(`show ${session.request.req}`);
                },
                close: () => trace.push("close"),
            }),
            identityFor: () =>
                new Promise<DeviceIdentity>((resolve) => {
                    pending.push(resolve);
                }),
            render: (session) => session,
            ended: () => trace.push("ended"),
        };
    };
    const host = new PromptHost(deps);
    const deliver = (message: HelperMessage, generation = 1): void => host.onMessage(message, generation);
    const settle = async (identity = IDENTITY): Promise<void> => {
        pending.shift()?.(identity);
        await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const swapDeps = (next: string): void => {
        tag = next;
    };

    return { host, trace, shown, cancelling, deliver, settle, swapDeps };
}

describe("PromptHost opening", () => {
    test("a repeated display before the identity arrived opens once, at its latest update, with no refusal", async () => {
        const h = harness();

        h.deliver(display("r1", 0));
        h.deliver(display("r1", 1));
        await h.settle();
        expect(h.shown.map((session) => session.request)).toEqual([display("r1", 1)]);

        let notified = 0;
        h.shown[0]?.subscribe(() => notified++);
        h.deliver(display("r1", 3));

        expect(h.trace).toEqual(["show r1"]);
        expect(h.shown[0]?.request).toEqual(display("r1", 3));
        expect([h.shown[0]?.version, notified]).toEqual([1, 1]);
    });

    test("a different request while one is open or opening is refused; the first keeps its prompt", async () => {
        const h = harness();

        h.deliver(confirm("r1"));
        h.deliver(confirm("r2", OTHER));
        await h.settle();
        h.deliver(confirm("r3"));

        expect(h.trace).toEqual(["reply r2 rejected", "show r1", "reply r3 rejected"]);
    });

    test("a request about a device whose pairing is being cancelled is declined as cancelled, never opened", async () => {
        const h = harness();
        h.cancelling.add(DEVICE);

        h.deliver(confirm("r1", DEVICE, false));
        h.deliver(display("r2", 0, false));
        await h.settle();
        h.cancelling.delete(DEVICE);
        h.deliver(confirm("r3", DEVICE, false));
        await h.settle();

        expect(h.trace).toEqual(["reply r1 canceled", "reply r2 canceled", "show r3"]);
        expect(h.shown.map((session) => session.request.req)).toEqual(["r3"]);
    });

    test("a cancel while the identity loads, or after the prompt opened, ends it once and says so", async () => {
        const h = harness();

        h.deliver(confirm("r1"));
        h.deliver(cancelled("r1"));
        await h.settle();
        expect(h.trace).toEqual(["ended"]);

        h.deliver(confirm("r2"));
        await h.settle();
        h.deliver(cancelled("r2"));
        h.deliver(cancelled("r2"));

        expect(h.trace).toEqual(["ended", "show r2", "close", "ended"]);
    });

    test("a prompt behind our own Pair ends with that Pair without a word; its outcome is the page's news", async () => {
        const h = harness();

        h.deliver(display("r1", 0, false));
        await h.settle();
        h.deliver(cancelled("r1"));

        expect(h.trace).toEqual(["show r1", "close"]);
    });

    test("a cancellation that began while the identity was read declines the prompt and opens nothing", async () => {
        const h = harness();

        h.deliver(display("r1", 0, false));
        h.cancelling.add(DEVICE);
        await h.settle();

        expect(h.trace).toEqual(["reply r1 canceled"]);
        expect(h.shown).toEqual([]);

        h.cancelling.delete(DEVICE);
        h.deliver(confirm("r2", DEVICE, false));
        await h.settle();
        expect(h.trace).toEqual(["reply r1 canceled", "show r2"]);
    });
});

describe("PromptHost answering", () => {
    test("the host survives the page swapping its callbacks mid-prompt and uses the newest ones", async () => {
        const h = harness();

        h.deliver(confirm("r1", DEVICE, false));
        h.swapDeps("second");
        await h.settle();
        h.swapDeps("third");
        h.shown[0]?.dismiss();

        expect(h.trace).toEqual(["show r1", `cancel ${DEVICE} via third`, "reply r1 canceled", "close"]);
    });

    test("behind our own Pair, dismiss and acknowledge cancel the pairing before they answer; incoming ones only answer", async () => {
        const h = harness();

        h.deliver(confirm("r1", DEVICE, false));
        await h.settle();
        h.shown[0]?.dismiss();
        h.shown[0]?.answer({ ok: true });
        expect(h.trace).toEqual(["show r1", `cancel ${DEVICE} via first`, "reply r1 canceled", "close"]);

        h.trace.length = 0;
        h.deliver(display("r2", 0, false));
        await h.settle();
        h.shown[1]?.acknowledge();
        expect(h.trace).toEqual(["show r2", `cancel ${DEVICE} via first`, "reply r2 ok", "close"]);

        h.trace.length = 0;
        h.deliver(confirm("r3"));
        await h.settle();
        h.shown[2]?.dismiss();
        expect(h.trace).toEqual(["show r3", "reply r3 canceled", "close"]);

        h.trace.length = 0;
        h.deliver(display("r4", 0));
        await h.settle();
        h.shown[3]?.acknowledge();
        expect(h.trace).toEqual(["show r4", "reply r4 ok", "close"]);
    });

    test("a prompt that closed, or was replaced, does nothing when clicked late: no cancel, no reply", async () => {
        const h = harness();

        h.deliver(confirm("r1", DEVICE, false));
        await h.settle();
        h.deliver(cancelled("r1"));
        expect(h.trace).toEqual(["show r1", "close"]);

        h.trace.length = 0;
        h.shown[0]?.dismiss();
        h.shown[0]?.acknowledge();
        h.shown[0]?.answer({ ok: true });
        expect(h.trace).toEqual([]);

        h.deliver(display("r2", 0, false));
        await h.settle();
        h.shown[0]?.acknowledge();
        expect(h.trace).toEqual(["show r2"]);

        h.shown[1]?.acknowledge();
        h.shown[1]?.acknowledge();
        expect(h.trace).toEqual(["show r2", `cancel ${DEVICE} via first`, "reply r2 ok", "close"]);
    });
});

describe("PromptHost generations", () => {
    test("a new helper's r1 never takes the old helper's identity, and its first line closes what the old one left", async () => {
        const h = harness();

        h.deliver(confirm("r1", OTHER, false), 1);
        h.host.reset();
        h.deliver(confirm("r1", DEVICE, false), 2);
        await h.settle(OLD_IDENTITY);
        expect(h.shown).toEqual([]);

        await h.settle(IDENTITY);
        expect(h.shown.map((session) => [session.request.device, session.identity.alias])).toEqual([
            [DEVICE, "Test phone"],
        ]);

        h.shown[0]?.dismiss();
        expect(h.trace).toEqual(["show r1", `cancel ${DEVICE} via first`, "reply r1 canceled", "close"]);

        h.trace.length = 0;
        h.deliver(confirm("r2"), 2);
        await h.settle();
        h.deliver({ type: "result", id: "m9" }, 3);
        expect(h.trace).toEqual(["show r2", "close"]);

        // the old generation's prompt is closed for good
        h.shown[1]?.dismiss();
        expect(h.trace).toEqual(["show r2", "close"]);
    });
});

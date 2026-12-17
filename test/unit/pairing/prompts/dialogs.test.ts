// What drifts silently, none of it caught by a type: a prompt placed unlike the page's other dialogs (Cockpit's open
// at the top of the frame), a footer whose Reject comes before the affirmative answer, an address set in the
// proportional face beside the monospace addresses everywhere else, and the service a request names left as a bare
// UUID line instead of a labelled row.
import { afterEach, describe, expect, mock, test } from "bun:test";

import type { DeviceIdentity } from "../../../../src/pairing/prompts/identity";
import type { PairingRequest } from "../../../../src/pairing/protocol";
import { installCockpitStub } from "../cockpit-stub";

installCockpitStub();
// the dialog reads the pairing context for the devices whose pairing is finishing; none is here
mock.module("../../../../src/pairing/pairing", () => ({ usePairing: () => ({ finishing: new Set() }) }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PairingDialog } = await import("../../../../src/pairing/prompts/dialogs");
const { PromptSession } = await import("../../../../src/pairing/prompts/host");

const DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_03";
const AUDIO_SINK = "0000110b-0000-1000-8000-00805f9b34fb";
const MONOSPACE = "pf-v6-u-font-family-monospace";
const IDENTITY: DeviceIdentity = {
    alias: "Test phone",
    address: "00:11:22:33:44:03",
    adapterAlias: "Workshop computer",
    adapterAddress: "00:11:22:00:00:01",
};
const INCOMING = { type: "request", req: "r1", device: DEVICE, incoming: true } as const;
const DEADLINE = { deadline_ms: 55000 } as const;
const IDENTITY_ROWS = ["Device address", "Adapter"];

/** One prompt kind as bluetoothd raises it for an incoming request, and the footer and rows it must show. */
interface Prompt<K extends PairingRequest["kind"]> {
    readonly request: Extract<PairingRequest, { readonly kind: K }>;
    /** The footer's buttons by data-action, the affirmative answer first. */
    readonly footer: readonly string[];
    readonly rows: readonly string[];
}

// one entry per kind the protocol knows, each request of its key's kind: the type holds the table to the seven
const PROMPTS: { readonly [K in PairingRequest["kind"]]: Prompt<K> } = {
    "request-pin": { request: { ...INCOMING, kind: "request-pin", ...DEADLINE }, footer: ["submit", "cancel"], rows: IDENTITY_ROWS },
    "request-passkey": { request: { ...INCOMING, kind: "request-passkey", ...DEADLINE }, footer: ["submit", "cancel"], rows: IDENTITY_ROWS },
    confirm: { request: { ...INCOMING, kind: "confirm", passkey: 42817, ...DEADLINE }, footer: ["confirm", "reject"], rows: IDENTITY_ROWS },
    authorize: { request: { ...INCOMING, kind: "authorize", ...DEADLINE }, footer: ["confirm", "reject"], rows: IDENTITY_ROWS },
    "authorize-service": {
        request: { ...INCOMING, kind: "authorize-service", uuid: AUDIO_SINK, ...DEADLINE },
        footer: ["confirm", "reject"],
        rows: [...IDENTITY_ROWS, "Service"],
    },
    "display-passkey": { request: { ...INCOMING, kind: "display-passkey", passkey: 123456, entered: 3 }, footer: ["cancel"], rows: IDENTITY_ROWS },
    "display-pin": { request: { ...INCOMING, kind: "display-pin", pin: "0042" }, footer: ["cancel"], rows: IDENTITY_ROWS },
};
const EACH_PROMPT = Object.values(PROMPTS).map((prompt) => [prompt.request.kind, prompt] as const);

/** What the open prompt shows, read from the document the Modal portals into. */
interface Shown {
    readonly atTop: boolean;
    readonly footer: readonly (string | null)[];
    readonly firstIsPrimary: boolean;
    readonly rows: readonly string[];
    /** every address in the rows, with whether it is set in the monospace face */
    readonly addresses: readonly (readonly [text: string, monospace: boolean])[];
}

function shown(): Shown {
    const box = document.querySelector('[data-testid="pairing-dialog"]');
    const buttons = [...document.querySelectorAll(".pf-v6-c-modal-box__footer button")];
    const list = document.querySelector(".pf-v6-c-description-list");

    return {
        atTop: box?.classList.contains("pf-m-align-top") ?? false,
        footer: buttons.map((button) => button.getAttribute("data-action")),
        firstIsPrimary: buttons[0]?.classList.contains("pf-m-primary") ?? false,
        rows: [...(list?.querySelectorAll("dt") ?? [])].map((term) => term.textContent ?? ""),
        addresses: [...(list?.querySelectorAll("bdi") ?? [])].map((address) => [
            address.textContent ?? "",
            address.classList.contains(MONOSPACE),
        ]),
    };
}

const mounted: { readonly root: { unmount: () => void }; readonly host: HTMLElement }[] = [];

// each prompt's host leaves the shared document with its root, so no test reads another's dialog
afterEach(() => {
    for (const { root, host } of mounted.splice(0)) {
        act(() => root.unmount());
        host.remove();
    }
});

async function open(request: PairingRequest): Promise<Shown> {
    const session = new PromptSession(request, IDENTITY, { answer: () => undefined, cancelPairing: () => undefined });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
        root.render(createElement(PairingDialog, { session }));
    });

    return shown();
}

describe("PairingDialog", () => {
    test.each(EACH_PROMPT)("%s opens at the top, answers first, and sets every address in monospace", async (_kind, prompt) => {
        expect(await open(prompt.request)).toEqual({
            atTop: true,
            footer: prompt.footer,
            firstIsPrimary: true,
            rows: prompt.rows,
            addresses: [
                [IDENTITY.address, true],
                [IDENTITY.adapterAddress, true],
            ],
        });
    });

    test("the service row names the service the UUID stands for, then the UUID itself as code", async () => {
        await open({ ...INCOMING, kind: "authorize-service", uuid: AUDIO_SINK, ...DEADLINE });
        const service = [...document.querySelectorAll(".pf-v6-c-description-list__group")].find(
            (group) => group.querySelector("dt")?.textContent === "Service",
        );
        const uuid = service?.querySelector('[data-testid="pairing-uuid"]');

        expect(service?.querySelector("dd")?.textContent).toBe(`Audio Sink${AUDIO_SINK}`);
        expect([uuid?.tagName, uuid?.textContent]).toEqual(["CODE", AUDIO_SINK]);
    });
});

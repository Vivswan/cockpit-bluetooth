// Owns this page session's pairing helper: our own Pair calls, the prompts bluetoothd asks, and what the page
// says about them. usePairing() is the contract with the device list; PairingProvider renders prompts and notices.

import {
    Alert,
    AlertActionCloseButton,
    AlertActionLink,
    AlertGroup,
} from "@patternfly/react-core/dist/esm/components/Alert/index.js";
import cockpit from "cockpit";
import { useDialogs, WithDialogs } from "dialogs";
import type { JSX, ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";

import type { ObjectPath } from "../bluez/types";
import { PairingAgent } from "./agent";
import { PairingDialog } from "./prompts/dialogs";
import { PromptHost } from "./prompts/host";
import { type DeviceIdentity, readIdentity } from "./prompts/identity";
import {
    type Action,
    answerHereBusy,
    answersHere,
    decide,
    declines,
    INITIAL_STATE,
    type Intent,
    type PairInFlight,
    type PairPhase,
    type PairingState,
    pairName,
    pairPhase,
    reduce,
    type Sent,
    type State,
    shouldDropClaim,
} from "./state";

const _ = cockpit.gettext;
const BLUEZ = "org.bluez";
const IDENTITY_TIMEOUT_MS = 5000;
const NOTICE_TIMEOUT_MS = 8000;

/** The devices whose Pair of ours is in the phase. */
function inPhase(pairs: ReadonlyMap<ObjectPath, PairInFlight>, phase: PairPhase): ReadonlySet<ObjectPath> {
    return new Set([...pairs].filter(([, pair]) => pairPhase(pair) === phase).map(([device]) => device));
}

/** What the device list gets from usePairing(). */
interface Pairing {
    /** Start pairing with the device through this session's agent; the outcome shows as a notice. */
    pair(devicePath: ObjectPath): void;

    /** Cancel our own pairing with the device; nothing happens once the device is bonded or a cancel is in flight. */
    cancel(devicePath: ObjectPath): void;

    /** Devices with a Pair of ours in flight. */
    readonly busy: ReadonlySet<ObjectPath>;

    /** Devices bonded while their Pair still finishes: nothing is left to cancel. */
    readonly finishing: ReadonlySet<ObjectPath>;

    /** Devices with a cancel on its way or done, whose Pair bluetoothd ends: nothing is left to cancel. */
    readonly cancelling: ReadonlySet<ObjectPath>;

    /** Whether this session holds the opt-in that makes it the default agent, so incoming requests prompt here. */
    readonly answerHere: boolean;

    setAnswerHere(on: boolean): void;

    /** True while a setAnswerHere change waits on bluetoothd. */
    readonly answerHereBusy: boolean;

    /** Where the helper stands. */
    readonly state: PairingState;

    /** Start the helper again after it failed. */
    retry(): void;
}

/** The page-side callbacks the prompt host reads on each use, so the host itself never changes. */
interface PromptCallbacks {
    readonly identityFor: (device: string) => Promise<DeviceIdentity>;
    readonly cancelPairing: (device: ObjectPath) => void;
    readonly declines: (device: string) => boolean;
    readonly ended: () => void;
}

interface PromptsProps extends PromptCallbacks {
    readonly agent: PairingAgent;
}

interface StatusProps {
    readonly state: State;
    readonly onRetry: () => void;
}

interface ProgressProps {
    readonly device: ObjectPath;
    readonly pair: PairInFlight;
    readonly onCancel: (device: ObjectPath) => void;
}

interface NoticesProps {
    readonly state: State;
    readonly onDismiss: (id: number) => void;
    readonly onCancel: (device: ObjectPath) => void;
    readonly onRetry: () => void;
}

interface Runtime {
    readonly state: State;
    readonly value: Pairing;
    readonly agent: PairingAgent;
    readonly identityFor: (device: string) => Promise<DeviceIdentity>;
    readonly ended: () => void;
    readonly dismiss: (id: number) => void;
}

const PairingContext = createContext<Pairing | null>(null);

/**
 * The prompts live inside their own WithDialogs, so the page's other dialogs are never in their way. The host is
 * built once per helper and reads the Dialogs object and the page's callbacks through refs, written after each
 * commit, so no re-render replaces it: a request in the same chunk as `ready` opens like any other, and an open
 * prompt outlives every readiness change.
 */
function PairingPrompts({ agent, identityFor, cancelPairing, declines: declined, ended }: PromptsProps): null {
    const current = useDialogs();
    const dialogs = useRef(current);
    const callbacks = useRef<PromptCallbacks>({ identityFor, cancelPairing, declines: declined, ended });
    useLayoutEffect(() => {
        dialogs.current = current;
        callbacks.current = { identityFor, cancelPairing, declines: declined, ended };
    });
    const host = useMemo(
        () =>
            new PromptHost(() => ({
                reply: (req, reply) => agent.reply(req, reply),
                // Agent1 names the device by its object path; the helper passes it on as a string.
                cancelPairing: (device) => callbacks.current.cancelPairing(device as ObjectPath),
                declines: (device) => callbacks.current.declines(device),
                slot: () => dialogs.current,
                identityFor: (device) => callbacks.current.identityFor(device),
                render: (session) => <PairingDialog session={session} />,
                ended: () => callbacks.current.ended(),
            })),
        [agent],
    );

    useEffect(() => {
        const offMessage = agent.on("message", (message, generation) => host.onMessage(message, generation));
        const offExit = agent.on("exit", () => host.reset());

        return () => {
            offMessage();
            offExit();
            host.reset();
        };
    }, [agent, host]);

    return null;
}

/** The helper failed: why, and the way back. */
function StatusNotice({ state, onRetry }: StatusProps): JSX.Element | null {
    if (state.helper.kind !== "failed") {
        return null;
    }

    return (
        <Alert
            variant="danger"
            title={_("Pairing is unavailable")}
            data-testid="pairing-failed"
            actionLinks={
                <AlertActionLink data-testid="pairing-retry" onClick={onRetry}>
                    {_("Try again")}
                </AlertActionLink>
            }
        >
            {state.helper.message}
        </Alert>
    );
}

/** One Pair of ours: cancellable while it plainly runs; once the device is bonded, only the finish is left. */
function ProgressNotice({ device, pair, onCancel }: ProgressProps): JSX.Element {
    const name = pairName(pair, device);
    const phase = pairPhase(pair);
    const body = {
        pairing: null,
        cancelling: _("Cancelling..."),
        finishing: _("Paired. Finishing..."),
    }[phase];

    return (
        <Alert
            variant="info"
            title={cockpit.format(_("Pairing with $0..."), name)}
            data-testid="pairing-progress"
            data-device={device}
            data-phase={phase}
            actionLinks={
                phase === "pairing" ? (
                    <AlertActionLink data-action="cancel-pairing" onClick={() => onCancel(device)}>
                        {_("Cancel pairing")}
                    </AlertActionLink>
                ) : null
            }
        >
            {body}
        </Alert>
    );
}

function PairingNotices({ state, onDismiss, onCancel, onRetry }: NoticesProps): JSX.Element {
    return (
        <AlertGroup isToast isLiveRegion>
            <StatusNotice state={state} onRetry={onRetry} />
            {[...state.pairs].map(([device, pair]) => (
                <ProgressNotice key={device} device={device} pair={pair} onCancel={onCancel} />
            ))}
            {state.notices.map((notice) => (
                <Alert
                    key={notice.id}
                    variant={notice.variant}
                    title={notice.title}
                    timeout={notice.variant === "danger" ? false : NOTICE_TIMEOUT_MS}
                    onTimeout={() => onDismiss(notice.id)}
                    data-testid="pairing-notice"
                    data-variant={notice.variant}
                    actionClose={<AlertActionCloseButton onClose={() => onDismiss(notice.id)} />}
                >
                    {notice.detail === "" ? null : notice.detail}
                </Alert>
            ))}
        </AlertGroup>
    );
}

/** One D-Bus client, opened on first use and closed with the component, so a remount opens a fresh one. */
function useIdentityReader(): (device: string) => Promise<DeviceIdentity> {
    const client = useRef<cockpit.DBusClient | null>(null);

    useEffect(
        () => () => {
            client.current?.close();
            client.current = null;
        },
        [],
    );

    return useCallback((device: string) => {
        client.current ??= cockpit.dbus(BLUEZ, { bus: "system" });
        const bus = client.current;

        return readIdentity(
            (path, iface, method, args) => bus.call(path, iface, method, [...args], { timeout: IDENTITY_TIMEOUT_MS }),
            device,
        );
    }, []);
}

/** Starts the helper with the component, feeds its lines and exit to the reducer, and stops it on unload. */
function useHelperLink(agent: PairingAgent, dispatch: (action: Action) => void, launch: () => void): void {
    useEffect(() => {
        const offMessage = agent.on("message", (message) => {
            if (message.type === "log" && (message.level === "warn" || message.level === "error")) {
                console.warn("pairing helper:", message.text);
            }
            dispatch({ type: "helper", message });
        });
        const offExit = agent.on("exit", (exit) => dispatch({ type: "exit", exit }));
        launch();
        const stop = () => agent.shutdown();
        window.addEventListener("pagehide", stop);

        return () => {
            window.removeEventListener("pagehide", stop);
            agent.shutdown();
            offMessage();
            offExit();
        };
    }, [agent, dispatch, launch]);
}

/** Tells the reducer whether the page is out of sight: the tab in the background, or the shell showing another page. */
function useVisibility(dispatch: (action: Action) => void): void {
    useEffect(() => {
        const update = () => dispatch({ type: "visibility", hidden: cockpit.hidden });
        update();
        cockpit.addEventListener("visibilitychange", update);

        return () => cockpit.removeEventListener("visibilitychange", update);
    }, [dispatch]);
}

interface Actions {
    readonly launch: () => void;
    readonly pair: (device: ObjectPath) => void;
    readonly cancel: (device: ObjectPath) => void;
    readonly setAnswerHere: (on: boolean, automatic?: boolean) => void;
}

/**
 * The page's actions on the helper. Each acts as the state decides: send the message and record it, say why
 * nothing was sent, or do nothing. The record is what the row's busy state and the switch's phase come from.
 */
function usePairingActions(
    agent: PairingAgent,
    state: State,
    dispatch: (action: Action) => void,
    identityFor: (device: string) => Promise<DeviceIdentity>,
): Actions {
    /** Start the helper and say hello; the hello id is what `ready` and `error` answer. Nothing while it runs. */
    const launch = useCallback(() => {
        if (agent.running) {
            return;
        }

        agent.start();
        const id = agent.hello();
        if (id !== null) {
            dispatch({ type: "hello-sent", id });
        }
    }, [agent, dispatch]);

    const act = useCallback(
        (intent: Intent, send: () => string | null, request: Sent): string | null => {
            const decision = decide(state, intent);
            if (decision === "ignore") {
                return null;
            }

            const id = decision === "send" ? send() : null;
            if (id === null) {
                dispatch({ type: "refused" });
                return null;
            }

            dispatch({ type: "sent", id, request });
            return id;
        },
        [state, dispatch],
    );

    const pair = useCallback(
        (device: ObjectPath) => {
            const id = act({ kind: "pair", device }, () => agent.pair(device), { kind: "pair", device });
            if (id !== null) {
                void identityFor(device).then((identity) =>
                    dispatch({ type: "alias", id, device, alias: identity.alias }),
                );
            }
        },
        [act, agent, dispatch, identityFor],
    );

    const cancel = useCallback(
        (device: ObjectPath) => {
            const pairId = state.pairs.get(device)?.id ?? "";
            act({ kind: "cancel", device }, () => agent.cancel(device), { kind: "cancel", device, pairId });
        },
        [act, agent, state.pairs],
    );

    const setAnswerHere = useCallback(
        (on: boolean, automatic = false) => {
            const request: Sent = { kind: "set-default", on, automatic, epoch: state.epoch };
            act({ kind: "answer-here", on, automatic }, () => agent.setDefault(on), request);
        },
        [act, agent, state.epoch],
    );

    return { launch, pair, cancel, setAnswerHere };
}

/** The helper, its state and the actions on it, for the provider below. */
function usePairingRuntime(): Runtime {
    const agent = useMemo(() => new PairingAgent(), []);
    const [state, dispatch] = useReducer(reduce, INITIAL_STATE);
    const identityFor = useIdentityReader();
    const ended = useCallback(() => dispatch({ type: "notice", variant: "info", title: _("Request ended") }), []);
    const dismiss = useCallback((id: number) => dispatch({ type: "dismiss", id }), []);
    const { launch, pair, cancel, setAnswerHere } = usePairingActions(agent, state, dispatch, identityFor);

    useHelperLink(agent, dispatch, launch);
    useVisibility(dispatch);

    // The opt-in is for a page the user is looking at: out of sight, this session gives it up, once per spell; a
    // claim the helper granted under an earlier registration epoch is given up too.
    useEffect(() => {
        if (shouldDropClaim(state)) {
            setAnswerHere(false, true);
        }
    }, [state, setAnswerHere]);

    const busy = useMemo(() => new Set(state.pairs.keys()), [state.pairs]);
    const finishing = useMemo(() => inPhase(state.pairs, "finishing"), [state.pairs]);
    const cancelling = useMemo(() => inPhase(state.pairs, "cancelling"), [state.pairs]);
    const value = useMemo<Pairing>(
        () => ({
            pair,
            cancel,
            busy,
            finishing,
            cancelling,
            answerHere: answersHere(state),
            setAnswerHere,
            answerHereBusy: answerHereBusy(state),
            state: state.helper.kind,
            retry: launch,
        }),
        [pair, cancel, busy, finishing, setAnswerHere, state, launch],
    );

    return { state, value, agent, identityFor, ended, dismiss };
}

/**
 * Runs one pairing helper for the page session; mount it once above the device list.
 *
 * The opt-in made with "Answer pairing requests here" ends when the page is hidden or unloads; a pairing
 * started here goes on while the page is hidden.
 */
export function PairingProvider({ children }: { readonly children: ReactNode }): JSX.Element {
    const { state, value, agent, identityFor, ended, dismiss } = usePairingRuntime();
    const declined = useCallback((device: string) => declines(state, device), [state]);

    return (
        <PairingContext.Provider value={value}>
            {children}
            <WithDialogs>
                <PairingPrompts
                    agent={agent}
                    identityFor={identityFor}
                    cancelPairing={value.cancel}
                    declines={declined}
                    ended={ended}
                />
            </WithDialogs>
            <PairingNotices state={state} onDismiss={dismiss} onCancel={value.cancel} onRetry={value.retry} />
        </PairingContext.Provider>
    );
}

/**
 * The pairing actions and state for the device list.
 *
 * @throws {Error} when no PairingProvider is above the caller
 */
export function usePairing(): Pairing {
    const value = useContext(PairingContext);
    if (value === null) {
        throw new Error("usePairing needs a PairingProvider above it");
    }

    return value;
}

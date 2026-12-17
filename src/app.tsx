// The page: one host state at a time, then the adapter card and the device list.
//   loading | lost | denied | no-service | no-adapter | ready (with the radio switched off as a banner)

import { Alert, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert/index.js";
import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page/index.js";
import { Title } from "@patternfly/react-core/dist/esm/components/Title/index.js";
import { Stack, StackItem } from "@patternfly/react-core/dist/esm/layouts/Stack/index.js";
import cockpit from "cockpit";
import { EmptyStatePanel } from "cockpit-components-empty-state";
import { useDialogs } from "dialogs";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SuperuserButton } from "superuser-dialogs";

import { AdapterCard, defaultAdapter } from "./adapter/adapter-card";
import { ScanBar, useScan } from "./adapter/scan-bar";
import { type Bluez, useBluez } from "./bluez/client";
import { describeError } from "./bluez/errors";
import type { Adapter1, ObjectPath } from "./bluez/types";
import { type DetailsSelection, DeviceDetails } from "./devices/details/drawer";
import { DeviceList, radioModeOf } from "./devices/device-list";
import { focusFell, landFocus, PAGE_TITLE_ID } from "./devices/focus";
import { installBluez, useInstallAvailable } from "./host/install";
import { type RadioReading, type RadioState, type SoftBlocked, unblockRadio, useRadioState } from "./host/rfkill";
import { type BluetoothService, useBluetoothService, viewServiceLogs } from "./host/service";
import { type HostState, hostState, type ServiceOffer } from "./host/state";
import { AnswerHereSwitch } from "./pairing/answer-here";
import { PairingProvider, usePairing } from "./pairing/pairing";
import { ActionAlert, useAction } from "./ui/action-alert";

const _ = cockpit.gettext;

function radioSwitchedOff(adapter: Adapter1, radio: RadioState | null): boolean {
    if (adapter.PowerState === "off-blocked") return true;
    return radio !== null && (radio.kind === "soft-blocked" || radio.kind === "hard-blocked");
}

function logsLink(): JSX.Element {
    return (
        <Button variant="link" onClick={viewServiceLogs} data-action="view-logs">
            {_("View logs")}
        </Button>
    );
}

interface OfferProps {
    readonly offer: ServiceOffer;
    readonly busy: boolean;
    readonly installAvailable: boolean | null;
    readonly onStart: () => void;
    readonly onInstall: () => void;
    readonly onCheck: () => void;
}

function OfferPanel({ offer, busy, installAvailable, onStart, onInstall, onCheck }: OfferProps): JSX.Element {
    const unavailable = (title: string, paragraph: string): JSX.Element => (
        <EmptyStatePanel
            title={title}
            paragraph={paragraph}
            action={_("Check again")}
            onAction={onCheck}
            secondary={logsLink()}
        />
    );

    switch (offer) {
        case "checking":
            return <EmptyStatePanel loading title={_("Checking the Bluetooth service...")} />;
        case "starting":
            return <EmptyStatePanel loading title={_("Starting the Bluetooth service...")} />;
        case "stopping":
            return <EmptyStatePanel loading title={_("Bluetooth service is stopping...")} />;
        case "start":
            return (
                <EmptyStatePanel
                    title={_("Bluetooth service is stopped")}
                    paragraph={_("Start the service to manage Bluetooth on this computer.")}
                    action={_("Start Bluetooth service")}
                    isActionInProgress={busy}
                    onAction={onStart}
                    secondary={logsLink()}
                />
            );
        case "install":
            return (
                <EmptyStatePanel
                    title={_("Bluetooth support is not installed")}
                    paragraph={_("Install the bluez package to manage Bluetooth on this computer.")}
                    {...(installAvailable === true && { action: _("Install Bluetooth support"), onAction: onInstall })}
                    isActionInProgress={busy}
                    secondary={logsLink()}
                />
            );
        case "masked":
            return (
                <EmptyStatePanel
                    title={_("The Bluetooth service is disabled by system policy.")}
                    secondary={logsLink()}
                />
            );
        case "unreachable":
            return unavailable(
                _("The Bluetooth service could not be checked."),
                _("systemd did not answer about bluetooth.service."),
            );
        case "broken":
            return unavailable(
                _("The Bluetooth service cannot load."),
                _("Its systemd unit has an error; the logs say which."),
            );
        case "unanswering":
            return unavailable(
                _("The Bluetooth service is unavailable."),
                _("The service reports running, but it does not answer on the bus."),
            );
    }
}

function NoService({
    offer,
    bluez,
    service,
}: {
    readonly offer: ServiceOffer;
    readonly bluez: Pick<Bluez, "reopen">;
    readonly service: Pick<BluetoothService, "start" | "reload">;
}): JSX.Element {
    const action = useAction();
    const [last, setLast] = useState<"start" | "install">("start");
    const installAvailable = useInstallAvailable(offer === "install");

    const attempt = async (what: "start" | "install", task: () => Promise<void>): Promise<void> => {
        setLast(what);
        const outcome = await action.run(task);
        if (outcome.kind === "idle") bluez.reopen();
    };
    const startService = (): Promise<void> => attempt("start", service.start);
    const install = (): Promise<void> => attempt("install", installBluez);

    return (
        <>
            <OfferPanel
                offer={offer}
                busy={action.state.kind === "busy"}
                installAvailable={installAvailable}
                onStart={() => void startService()}
                onInstall={() => void install()}
                onCheck={() => {
                    bluez.reopen();
                    service.reload();
                }}
            />
            <ActionAlert
                action={action}
                label={_("Bluetooth service")}
                onRetry={() => void (last === "install" ? install() : startService())}
            />
        </>
    );
}

function HostPanel({
    state,
    bluez,
    service,
}: {
    readonly state: Exclude<HostState, { kind: "ready" }>;
    readonly bluez: Pick<Bluez, "reopen">;
    readonly service: Pick<BluetoothService, "start" | "reload">;
}): JSX.Element {
    switch (state.kind) {
        case "loading":
            return <EmptyStatePanel loading title={_("Loading Bluetooth...")} />;
        case "lost":
            return (
                <EmptyStatePanel
                    title={_("Connection to this computer was lost.")}
                    paragraph={describeError(state.error).detail}
                    action={_("Check again")}
                    onAction={() => bluez.reopen()}
                />
            );
        case "denied":
            return (
                <EmptyStatePanel
                    title={_("You don't have permission to manage Bluetooth.")}
                    paragraph={describeError(state.error).detail}
                    action={<SuperuserButton />}
                    secondary={
                        <Button variant="link" onClick={() => bluez.reopen()}>
                            {_("Check again")}
                        </Button>
                    }
                />
            );
        case "no-service":
            return <NoService offer={state.offer} bluez={bluez} service={service} />;
        case "no-adapter":
            return (
                <EmptyStatePanel
                    title={_("No Bluetooth adapter found")}
                    paragraph={_("Connect an adapter to this computer.")}
                    action={_("Check again")}
                    onAction={() => bluez.reopen()}
                    secondary={logsLink()}
                />
            );
    }
}

interface ReadyProps {
    readonly bluez: Bluez;
    readonly adapter: ObjectPath;
    readonly onSelect: (path: ObjectPath) => void;
}

/** The details selection, under the adapter whose list it came from. */
interface Selection extends DetailsSelection {
    readonly adapter: ObjectPath;
}

/**
 * The banner for a switched-off radio; a software block gets Unblock, which runs `rfkill unblock` as root. The caller
 * keys it by adapter and switch index, so the soft reading here is always the switch that was attempted: a failure
 * and its Try again belong to it, and clear once the reading is no longer a software block.
 */
function RadioOffBanner({ radio }: { readonly radio: RadioReading }): JSX.Element {
    const unblock = useAction();
    const soft = radio.radio?.kind === "soft-blocked" ? radio.radio : null;
    if (soft === null && unblock.state.kind === "failed") unblock.dismiss();

    // bluetoothd powers the adapter on after the unblock; the switch itself is read again at once.
    const lift = async (switched: SoftBlocked): Promise<void> => {
        const outcome = await unblock.run(() => unblockRadio(switched));
        if (outcome.kind === "idle") radio.reload();
    };

    return (
        <>
            <Alert
                isInline
                variant="warning"
                title={_("Radio switched off by a hardware or software switch.")}
                actionLinks={
                    <>
                        {soft !== null && (
                            <AlertActionLink
                                onClick={() => void lift(soft)}
                                isDisabled={unblock.state.kind === "busy"}
                                data-action="unblock"
                            >
                                {_("Unblock")}
                            </AlertActionLink>
                        )}
                        <AlertActionLink onClick={radio.reload}>{_("Check again")}</AlertActionLink>
                    </>
                }
                data-testid="radio-off"
            />
            <ActionAlert
                action={unblock}
                label={_("Unblock")}
                {...(soft !== null && { onRetry: () => void lift(soft) })}
            />
        </>
    );
}

/** The adapter card and the device list, with this session's pairing agent behind the rows' Pair. */
function ReadyContent({ bluez, adapter, onSelect }: ReadyProps): JSX.Element {
    const record = bluez.adapters.get(adapter);
    const powered = record?.Powered ?? false;
    const radio = useRadioState(adapter, powered);
    const scan = useScan(bluez.adapters, adapter);
    const pairing = usePairing();
    const [details, setDetails] = useState<Selection | null>(null);
    const closeDetails = useCallback(() => setDetails(null), []);
    // The selection is scoped to the effective adapter, chosen or defaulted: another adapter's list starts without one.
    if (details !== null && details.adapter !== adapter) setDetails(null);

    if (record === undefined) {
        return <EmptyStatePanel loading title={_("Loading Bluetooth...")} />;
    }

    const radioOff = radioSwitchedOff(record, radio.radio);
    const radioMode = radioModeOf(powered, radioOff);
    const radioActions = radioMode === "on";
    const switchIndex = radio.radio !== null && radio.radio.kind !== "no-switch" ? radio.radio.index : "none";
    const shown = details !== null && details.adapter === adapter ? details : null;
    const connectedDevices = [...bluez.devices.values()].filter(
        (device) => device.Adapter === adapter && device.Connected,
    ).length;

    return (
        <div data-testid="host-state" data-state={radioOff ? "radio-off" : "ready"}>
            <DeviceDetails
                selection={shown}
                radioActions={radioActions}
                pairing={shown !== null && pairing.busy.has(shown.path)}
                onClose={closeDetails}
            >
                <Stack hasGutter>
                    <StackItem>
                        <AdapterCard
                            adapters={bluez.adapters}
                            selected={adapter}
                            onSelect={onSelect}
                            connectedDevices={connectedDevices}
                            radioBlocked={radioOff}
                            beforePowerOff={scan.stop}
                            pairableExtra={<AnswerHereSwitch />}
                            bluez={bluez}
                        />
                    </StackItem>
                    {radioOff && (
                        <StackItem>
                            <RadioOffBanner key={`${adapter} ${switchIndex}`} radio={radio} />
                        </StackItem>
                    )}
                    <StackItem>
                        <DeviceList
                            devices={bluez.devices}
                            batteries={bluez.batteries}
                            adapter={adapter}
                            radio={radioMode}
                            scanning={scan.display.kind === "scanning" && scan.display.ours}
                            scanBar={<ScanBar scan={scan} powered={radioActions} />}
                            pairingBusy={pairing.busy}
                            pairingFinishing={pairing.finishing}
                            pairingCancelling={pairing.cancelling}
                            onPair={pairing.pair}
                            onCancelPairing={pairing.cancel}
                            onDetails={(path, opener) => setDetails({ adapter, path, opener })}
                            bluez={bluez}
                        />
                    </StackItem>
                </Stack>
            </DeviceDetails>
        </div>
    );
}

/** The ready state: the pairing helper runs while bluetoothd and an adapter exist, and stops with them. */
function ReadyPage(props: ReadyProps): JSX.Element {
    return (
        <PairingProvider>
            <ReadyContent {...props} />
        </PairingProvider>
    );
}

function BluetoothPage(): JSX.Element {
    const bluez = useBluez();
    const service = useBluetoothService();
    const dialogs = useDialogs();
    const [chosen, setChosen] = useState<ObjectPath | null>(null);
    const adapter = chosen !== null && bluez.adapters.has(chosen) ? chosen : defaultAdapter(bluez.adapters);
    const state = hostState(bluez.connection, service.unit, adapter);
    const ready = state.kind === "ready";
    const wasReady = useRef(false);
    const dialogWasOpen = useRef(false);
    const panel = useRef<HTMLDivElement>(null);

    // Leaving the ready page unmounts the card, the list and the drawer at once; a focus that was in them has fallen
    // to the body by now.
    useLayoutEffect(() => {
        if (wasReady.current && !ready && focusFell()) landFocus(false, panel.current);
        wasReady.current = ready;
    }, [ready]);

    // After every dialog close, wherever the focus went: the modal hands it to the opener, which may have left with
    // its list meanwhile, whatever the page shows now. A row still there has paid its own return before this runs.
    // The dialog host hands out a new Dialogs per render, so this sees every open and close.
    useEffect(() => {
        const open = dialogs.isActive();
        if (dialogWasOpen.current && !open && focusFell()) landFocus(ready, panel.current);
        dialogWasOpen.current = open;
    }, [dialogs, ready]);

    if (state.kind === "ready") {
        return <ReadyPage bluez={bluez} adapter={state.adapter} onSelect={setChosen} />;
    }

    return (
        <div ref={panel} data-testid="host-state" data-state={state.kind}>
            <HostPanel state={state} bluez={bluez} service={service} />
        </div>
    );
}

/** The whole page; the entry mounts it under Cockpit's dialog host. */
export function App(): JSX.Element {
    return (
        <Page className="pf-m-no-sidebar bluetooth-page">
            <PageSection hasBodyWrapper={false}>
                <Title headingLevel="h1" id={PAGE_TITLE_ID} tabIndex={-1}>
                    {_("Bluetooth")}
                </Title>
            </PageSection>
            <PageSection hasBodyWrapper={false}>
                <BluetoothPage />
            </PageSection>
        </Page>
    );
}

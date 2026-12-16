// The details drawer beside the device list: the identity rows of model.ts, the services with a connect and a
// disconnect on those BlueZ drives one at a time, and the wake switch where BlueZ offers the property. The device
// is read from useBluez() by path, so a change BlueZ sends while the drawer is open shows at once. When the drawer
// closes and the focus fell with its contents, it comes back to the control that opened the details, else to the
// list's search field; a focus held elsewhere stays, and the page's own rule lands it when the ready page leaves.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import {
    DescriptionList,
    DescriptionListDescription,
    DescriptionListGroup,
    DescriptionListTerm,
} from "@patternfly/react-core/dist/esm/components/DescriptionList/index.js";
import {
    Drawer,
    DrawerActions,
    DrawerCloseButton,
    DrawerContent,
    DrawerContentBody,
    DrawerHead,
    DrawerPanelBody,
    DrawerPanelContent,
} from "@patternfly/react-core/dist/esm/components/Drawer/index.js";
import { List, ListItem } from "@patternfly/react-core/dist/esm/components/List/index.js";
import { Switch } from "@patternfly/react-core/dist/esm/components/Switch/index.js";
import { Title } from "@patternfly/react-core/dist/esm/components/Title/index.js";
import { Truncate } from "@patternfly/react-core/dist/esm/components/Truncate/index.js";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex/index.js";
import cockpit from "cockpit";
import { type JSX, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { type Bluez, DEVICE_IFACE, useBluez } from "../../bluez/client";
import { deviceName } from "../../bluez/decode/alias";
import type { ErrorDescription } from "../../bluez/errors";
import type { Battery1, Device1, ObjectPath } from "../../bluez/types";
import { ActionAlert, ErrorAlert, useAction } from "../../ui/action-alert";
import { keepFocus } from "../focus";
import { detailRows, type ProfileMethod, profileOutcome, profiles, type Service, services } from "./model";

const _ = cockpit.gettext;

// The page's own bound on a profile connect, which waits on the remote device.
const PROFILE_CALL_TIMEOUT_MS = 30000;
const TITLE_ID = "device-details-title";
const WAKE_SWITCH_ID = "device-details-wake";

/** A device and the control, from its click or key handler, that asked for its details; the focus returns there on close. */
export interface DetailsSelection {
    readonly path: ObjectPath;
    readonly opener: Element;
}

export interface DeviceDetailsProps {
    /** The device whose details show and the control that opened them; null keeps the drawer closed. */
    readonly selection: DetailsSelection | null;

    /** The adapter is powered and its radio on, as the list reads it; the profile actions are disabled otherwise. */
    readonly radioActions: boolean;

    /** The shown device is pairing from this page: its actions wait for the Pair to settle, as the row's do. */
    readonly pairing: boolean;

    /** Called from the close button, and when the shown device leaves BlueZ. */
    readonly onClose: () => void;

    /** What the drawer sits beside: the device list. */
    readonly children: ReactNode;
}

interface PanelProps {
    readonly path: ObjectPath;
    readonly device: Device1;
    readonly battery: Battery1 | undefined;
    readonly radioActions: boolean;
    readonly pairing: boolean;
    readonly onClose: () => void;
}

interface ServiceRowProps {
    readonly path: ObjectPath;
    readonly service: Service;
    /** Whether BlueZ connects this service on its own, so the row carries Connect and Disconnect. */
    readonly connectable: boolean;
    /** Connect and Disconnect may run: the radio is on and the device is not pairing. */
    readonly actionable: boolean;
    readonly call: Bluez["call"];
}

interface ProfileActionsProps {
    readonly path: ObjectPath;
    readonly service: Service;
    readonly actionable: boolean;
    readonly call: Bluez["call"];
}

/** The last Connect or Disconnect of a service row, with the plain answer bluetoothd gave it, if any. */
interface Attempt {
    readonly method: ProfileMethod;
    readonly answer: ErrorDescription | null;
}

interface WakeSwitchProps {
    readonly path: ObjectPath;
    readonly allowed: boolean;
    readonly pairing: boolean;
    readonly setProperty: Bluez["setProperty"];
}

/** The Connect and Disconnect of one service through one action, so a retry re-runs what was attempted last. */
function ProfileActions({ path, service, actionable, call }: ProfileActionsProps): JSX.Element {
    const action = useAction();
    const [attempt, setAttempt] = useState<Attempt | null>(null);
    // BlueZ answers NotReady while the adapter is unpowered or its radio off, and a device that is pairing is not to
    // be driven meanwhile: the list offers no action then, and nor does the drawer.
    const disabled = action.state.kind === "busy" || !actionable;
    const shown = service.name ?? service.uuid;
    const labels: Readonly<Record<ProfileMethod, string>> = {
        ConnectProfile: cockpit.format(_("Connect $0"), shown),
        DisconnectProfile: cockpit.format(_("Disconnect $0"), shown),
    };

    const run = (method: ProfileMethod) => {
        setAttempt({ method, answer: null });
        action.run(async () => {
            try {
                await call(path, DEVICE_IFACE, method, [service.uuid], PROFILE_CALL_TIMEOUT_MS);
            } catch (ex) {
                const outcome = profileOutcome(method, ex);
                if (outcome === null) throw ex;
                if (outcome.kind === "unavailable") setAttempt({ method, answer: outcome.answer });
            }
        });
    };

    return (
        <>
            <Button
                variant="secondary"
                size="sm"
                isDisabled={disabled}
                onClick={() => run("ConnectProfile")}
                aria-label={cockpit.format(_("Connect $0, $1"), shown, service.uuid)}
                data-action="connect-profile"
                data-uuid={service.uuid}
            >
                {_("Connect")}
            </Button>
            <Button
                variant="secondary"
                size="sm"
                isDisabled={disabled}
                onClick={() => run("DisconnectProfile")}
                aria-label={cockpit.format(_("Disconnect $0, $1"), shown, service.uuid)}
                data-action="disconnect-profile"
                data-uuid={service.uuid}
            >
                {_("Disconnect")}
            </Button>
            {attempt && (
                <ActionAlert
                    action={action}
                    label={labels[attempt.method]}
                    {...(actionable && { onRetry: () => run(attempt.method) })}
                />
            )}
            {attempt?.answer && (
                <ErrorAlert
                    error={attempt.answer}
                    label={labels[attempt.method]}
                    onDismiss={() => setAttempt({ method: attempt.method, answer: null })}
                />
            )}
        </>
    );
}

function ServiceRow({ path, service, connectable, actionable, call }: ServiceRowProps): JSX.Element {
    return (
        <ListItem>
            <Flex alignItems={{ default: "alignItemsCenter" }} spaceItems={{ default: "spaceItemsSm" }}>
                <FlexItem grow={{ default: "grow" }}>
                    {service.name ?? <Truncate content={service.uuid} maxCharsDisplayed={8} />}
                </FlexItem>
                {connectable && <ProfileActions path={path} service={service} actionable={actionable} call={call} />}
            </Flex>
        </ListItem>
    );
}

function WakeSwitch({ path, allowed, pairing, setProperty }: WakeSwitchProps): JSX.Element {
    const action = useAction();
    const write = (checked: boolean) => setProperty(path, DEVICE_IFACE, "WakeAllowed", cockpit.variant("b", checked));

    return (
        <>
            <Switch
                id={WAKE_SWITCH_ID}
                label={_("May wake this computer from sleep")}
                isChecked={allowed}
                isDisabled={action.state.kind === "busy" || pairing}
                onChange={(_event, checked) => action.run(() => write(checked))}
                data-action="wake-allowed"
            />
            <ActionAlert action={action} label={_("Change wake permission")} />
        </>
    );
}

function DetailsPanel({ path, device, battery, radioActions, pairing, onClose }: PanelProps): JSX.Element {
    const { call, setProperty } = useBluez();
    const rows = detailRows(device, battery);
    const offered = services(device);
    const connectable = new Set(profiles(offered).map(({ uuid }) => uuid));

    // The title takes focus when a device's details open. PatternFly's onExpand waits for a transition that a
    // reduced-motion setting never runs, so the effect does it; the panel is keyed by path, so it runs per device.
    useEffect(() => {
        document.getElementById(TITLE_ID)?.focus();
    }, []);

    return (
        <>
            <DrawerHead>
                <Title headingLevel="h2" id={TITLE_ID} tabIndex={-1}>
                    {deviceName(device) ?? _("Unnamed device")}
                </Title>
                <DrawerActions>
                    <DrawerCloseButton onClose={onClose} aria-label={_("Close details")} />
                </DrawerActions>
            </DrawerHead>
            <DrawerPanelBody>
                <DescriptionList isCompact isHorizontal>
                    {rows.map(({ term, value }) => (
                        <DescriptionListGroup key={term}>
                            <DescriptionListTerm>{term}</DescriptionListTerm>
                            <DescriptionListDescription>{value}</DescriptionListDescription>
                        </DescriptionListGroup>
                    ))}
                </DescriptionList>
            </DrawerPanelBody>
            <DrawerPanelBody>
                <Title headingLevel="h3" size="md">
                    {_("Services")}
                </Title>
                {offered.length === 0 ? (
                    <p>{_("No services known yet.")}</p>
                ) : (
                    <List isPlain>
                        {offered.map((service) => (
                            <ServiceRow
                                key={service.uuid}
                                path={path}
                                service={service}
                                connectable={connectable.has(service.uuid)}
                                actionable={radioActions && !pairing}
                                call={call}
                            />
                        ))}
                    </List>
                )}
            </DrawerPanelBody>
            {device.WakeAllowed !== undefined && (
                <DrawerPanelBody>
                    <WakeSwitch path={path} allowed={device.WakeAllowed} pairing={pairing} setProperty={setProperty} />
                </DrawerPanelBody>
            )}
        </>
    );
}

/** The drawer around the device list; `selection` names the device whose details show, null keeps it closed. */
export function DeviceDetails({
    selection,
    radioActions,
    pairing,
    onClose,
    children,
}: DeviceDetailsProps): JSX.Element {
    const { devices, batteries } = useBluez();
    const device = selection === null ? undefined : devices.get(selection.path);
    const shown = selection !== null && device !== undefined ? { path: selection.path, device } : null;
    const open = shown !== null;
    // The selection shown last, kept until the drawer closes: its opener is where the focus returns.
    const previous = useRef<DetailsSelection | null>(null);

    // The selection outlives its device when BlueZ removes it; its owner hears so here and clears it.
    useEffect(() => {
        if (selection !== null && device === undefined) onClose();
    }, [selection, device, onClose]);

    // One transition from open to closed, whatever closed it (the close button, the device leaving, another adapter):
    // the panel's contents are gone by now, so a focus that was in them has fallen to the body, and goes back to the
    // opener if it is still there, else to the search field; a control elsewhere that holds the focus keeps it.
    useLayoutEffect(() => {
        if (open) {
            previous.current = selection;
            return;
        }
        const closedFrom = previous.current;
        previous.current = null;
        if (closedFrom === null) return;
        const active = document.activeElement;
        if (active === null || active === document.body) keepFocus(closedFrom.opener);
    }, [open, selection]);

    // The panel element stays mounted, so PatternFly animates it open; its contents are keyed by path, so another
    // device starts with no action state of the last.
    return (
        <Drawer isExpanded={shown !== null}>
            <DrawerContent
                panelContent={
                    <DrawerPanelContent data-testid="device-details" widths={{ default: "width_33" }}>
                        {shown && (
                            <DetailsPanel
                                key={shown.path}
                                path={shown.path}
                                device={shown.device}
                                battery={batteries.get(shown.path)}
                                radioActions={radioActions}
                                pairing={pairing}
                                onClose={onClose}
                            />
                        )}
                    </DrawerPanelContent>
                }
            >
                <DrawerContentBody>{children}</DrawerContentBody>
            </DrawerContent>
        </Drawer>
    );
}

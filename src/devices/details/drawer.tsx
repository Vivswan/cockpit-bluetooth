// The details drawer beside the device list. The device is read from useBluez() by path, so a change BlueZ sends
// while the drawer is open shows at once. When the drawer closes and the focus fell with its contents, it comes back
// to the control that opened the details, else to the list's search field; a focus held elsewhere stays.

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
import { DropdownItem } from "@patternfly/react-core/dist/esm/components/Dropdown/index.js";
import { ExpandableSection } from "@patternfly/react-core/dist/esm/components/ExpandableSection/index.js";
import { List, ListItem } from "@patternfly/react-core/dist/esm/components/List/index.js";
import { Switch } from "@patternfly/react-core/dist/esm/components/Switch/index.js";
import { Title } from "@patternfly/react-core/dist/esm/components/Title/index.js";
import { Truncate } from "@patternfly/react-core/dist/esm/components/Truncate/index.js";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex/index.js";
import cockpit from "cockpit";
import { type JSX, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { type Bluez, DEVICE_IFACE, useBluez } from "../../bluez/client";
import { shownName } from "../../bluez/decode/alias";
import { N_ } from "../../bluez/decode/util";
import type { ErrorDescription } from "../../bluez/errors";
import type { Battery1, Device1, ObjectPath } from "../../bluez/types";
import { type Action, ActionAlert, ErrorAlert, useAction } from "../../ui/action-alert";
import { RowMenu } from "../../ui/row-menu";
import { TruncatedText } from "../../ui/truncated-text";
import { keepFocus } from "../focus";

import { detailRows, type ProfileMethod, profileOutcome, profiles, type Service, services } from "./model";

const _ = cockpit.gettext;

// The page's own bound on a profile connect, which waits on the remote device.
const PROFILE_CALL_TIMEOUT_MS = 30000;
const TITLE_ID = "device-details-title";
const WAKE_SWITCH_ID = "device-details-wake";
// How each profile method shows in a service row; the label and the name are formats over the service as shown.
const PROFILE_METHODS: Readonly<Record<ProfileMethod, ProfileMethodView>> = {
    ConnectProfile: {
        text: N_("Connect"),
        action: "connect-profile",
        other: "DisconnectProfile",
        label: N_("Connect $0"),
        name: N_("Connect $0, $1"),
    },
    DisconnectProfile: {
        text: N_("Disconnect"),
        action: "disconnect-profile",
        other: "ConnectProfile",
        label: N_("Disconnect $0"),
        name: N_("Disconnect $0, $1"),
    },
};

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

/** One profile method as a service row shows it. */
interface ProfileMethodView {
    /** The button's or the menu item's text. */
    readonly text: string;

    /** The control's data-action, what the tests read. */
    readonly action: string;

    /** The method the row offers in its menu when this one leads. */
    readonly other: ProfileMethod;

    /** The alert's label, over the service as shown. */
    readonly label: string;

    /** The button's accessible name, over the service as shown and its UUID. */
    readonly name: string;
}

interface ServicesSectionProps {
    readonly path: ObjectPath;
    readonly device: Device1;
    /** Connect and Disconnect may run: the radio is on and the device is not pairing. */
    readonly actionable: boolean;
    readonly call: Bluez["call"];
}

interface ProfileRowProps {
    readonly path: ObjectPath;
    readonly service: Service;
    /** The device's own Connected: BlueZ keeps no state per service, so it picks which method the row's button leads with. */
    readonly connected: boolean;
    readonly actionable: boolean;
    readonly call: Bluez["call"];
}

/** The last Connect or Disconnect of a service row, with the plain answer bluetoothd gave it, if any. */
interface Attempt {
    readonly method: ProfileMethod;
    readonly answer: ErrorDescription | null;
}

/** One service's profile calls: the action they run through, the last attempt, the way to start or repeat one, and the way to close it. */
interface ProfileCall {
    readonly action: Action;
    readonly attempt: Attempt | null;
    readonly run: (method: ProfileMethod) => void;
    readonly dismiss: () => void;
}

interface WakeSwitchProps {
    readonly path: ObjectPath;
    readonly allowed: boolean;
    readonly pairing: boolean;
    readonly setProperty: Bluez["setProperty"];
}

/** The title element the tooltip hangs on: in the panel while the tooltip renders; the body stands in otherwise. */
function titleElement(): HTMLElement {
    return document.getElementById(TITLE_ID) ?? document.body;
}

function serviceLabel(service: Service): ReactNode {
    return service.name ?? <Truncate content={service.uuid} maxCharsDisplayed={8} />;
}

/** The Connect and Disconnect of one service through one action, so a retry re-runs what was attempted last. */
function useProfileCall(path: ObjectPath, service: Service, call: Bluez["call"]): ProfileCall {
    const action = useAction();
    const [attempt, setAttempt] = useState<Attempt | null>(null);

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
    const dismiss = () => setAttempt(null);

    return { action, attempt, run, dismiss };
}

/** One service BlueZ connects on its own: a button for the method its device's state asks for, the other in a menu. */
function ProfileRow({ path, service, connected, actionable, call }: ProfileRowProps): JSX.Element {
    const { action, attempt, run, dismiss } = useProfileCall(path, service, call);
    // BlueZ answers NotReady while the adapter is unpowered or its radio off, and a device that is pairing is not to
    // be driven meanwhile: the list offers no action then, and nor does the drawer.
    const disabled = action.state.kind === "busy" || !actionable;
    const shown = service.name ?? service.uuid;
    const lead: ProfileMethod = connected ? "DisconnectProfile" : "ConnectProfile";
    const other = PROFILE_METHODS[lead].other;
    const alertLabel = (method: ProfileMethod): string => cockpit.format(_(PROFILE_METHODS[method].label), shown);

    return (
        <ListItem>
            <Flex alignItems={{ default: "alignItemsCenter" }} justifyContent={{ default: "justifyContentFlexEnd" }}>
                <FlexItem grow={{ default: "grow" }}>{serviceLabel(service)}</FlexItem>
                <FlexItem>
                    <Button
                        variant="secondary"
                        size="sm"
                        isDisabled={disabled}
                        onClick={() => run(lead)}
                        aria-label={cockpit.format(_(PROFILE_METHODS[lead].name), shown, service.uuid)}
                        data-action={PROFILE_METHODS[lead].action}
                        data-uuid={service.uuid}
                    >
                        {_(PROFILE_METHODS[lead].text)}
                    </Button>
                </FlexItem>
                <FlexItem>
                    <RowMenu label={cockpit.format(_("More actions for $0"), shown)} uuid={service.uuid} size="sm">
                        <DropdownItem
                            isDisabled={disabled}
                            onClick={() => run(other)}
                            data-action={PROFILE_METHODS[other].action}
                            data-uuid={service.uuid}
                        >
                            {_(PROFILE_METHODS[other].text)}
                        </DropdownItem>
                    </RowMenu>
                </FlexItem>
            </Flex>
            {attempt && (
                <ActionAlert
                    action={action}
                    label={alertLabel(attempt.method)}
                    {...(actionable && { onRetry: () => run(attempt.method) })}
                />
            )}
            {attempt?.answer && (
                <ErrorAlert error={attempt.answer} label={alertLabel(attempt.method)} onDismiss={dismiss} />
            )}
        </ListItem>
    );
}

/**
 * The services BlueZ resolved, as a list, and under Advanced one action per service BlueZ connects one at a time:
 * the owner's call, since BlueZ reports no state per service and the device's own Connect already tries the profiles
 * flagged for automatic connection. The panel is keyed by device path, so Advanced folds again for another device
 * and on every open.
 */
function ServicesSection({ path, device, actionable, call }: ServicesSectionProps): JSX.Element {
    const offered = services(device);
    const connectable = profiles(offered);
    const [advanced, setAdvanced] = useState(false);

    return (
        <>
            <Title headingLevel="h3" size="md">
                {_("Services")}
            </Title>
            {offered.length === 0 ? (
                <p>{_("No services known yet.")}</p>
            ) : (
                <List isPlain data-testid="service-list">
                    {offered.map((service) => (
                        <ListItem key={service.uuid}>{serviceLabel(service)}</ListItem>
                    ))}
                </List>
            )}
            {connectable.length > 0 && (
                <ExpandableSection
                    toggleText={_("Advanced")}
                    isExpanded={advanced}
                    onToggle={(_event, expanded) => setAdvanced(expanded)}
                    isIndented
                    data-testid="service-actions"
                >
                    <p className="pf-v6-u-mb-sm" data-testid="service-actions-note">
                        {_(
                            "Connect or disconnect one service alone. Connecting the device automatically tries to connect supported services. Some services may need to be connected separately.",
                        )}
                    </p>
                    <List isPlain>
                        {connectable.map((service) => (
                            <ProfileRow
                                key={service.uuid}
                                path={path}
                                service={service}
                                connected={device.Connected}
                                actionable={actionable}
                                call={call}
                            />
                        ))}
                    </List>
                </ExpandableSection>
            )}
        </>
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

/**
 * The title's hover, which shows its tooltip: on while the pointer is over the title; off when it leaves, when Escape
 * is pressed, or when the title loses the focus it holds since the open.
 */
function useTitleHover(): {
    readonly hovered: boolean;
    readonly onMouseEnter: () => void;
    readonly onMouseLeave: () => void;
    readonly onBlur: () => void;
} {
    const [hovered, setHovered] = useState(false);
    useEffect(() => {
        if (!hovered) return;
        const dismiss = (event: KeyboardEvent): void => {
            if (event.key === "Escape") setHovered(false);
        };
        document.addEventListener("keydown", dismiss);

        return () => document.removeEventListener("keydown", dismiss);
    }, [hovered]);
    const hide = (): void => setHovered(false);

    return { hovered, onMouseEnter: () => setHovered(true), onMouseLeave: hide, onBlur: hide };
}

function DetailsPanel({ path, device, battery, radioActions, pairing, onClose }: PanelProps): JSX.Element {
    const { call, setProperty } = useBluez();
    const rows = detailRows(device, battery);
    const title = useTitleHover();

    // The title takes focus when a device's details open. PatternFly's onExpand waits for a transition that a
    // reduced-motion setting never runs, so the effect does it; the panel is keyed by path, so it runs per device.
    useEffect(() => {
        document.getElementById(TITLE_ID)?.focus();
    }, []);

    return (
        <>
            <DrawerHead>
                {/* Focused on every open: no key opens the tooltip; the pointer does; Escape or a blur closes it. */}
                <Title
                    headingLevel="h2"
                    id={TITLE_ID}
                    tabIndex={-1}
                    onMouseEnter={title.onMouseEnter}
                    onMouseLeave={title.onMouseLeave}
                    onBlur={title.onBlur}
                >
                    <TruncatedText
                        text={shownName(device)}
                        tooltip={{ triggerRef: titleElement, trigger: "manual", isVisible: title.hovered }}
                    />
                </Title>
                <DrawerActions>
                    <DrawerCloseButton onClose={onClose} aria-label={_("Close details")} />
                </DrawerActions>
            </DrawerHead>
            <DrawerPanelBody>
                <DescriptionList isCompact isHorizontal>
                    {rows.map(({ term, value, monospace }) => (
                        <DescriptionListGroup key={term}>
                            <DescriptionListTerm>{term}</DescriptionListTerm>
                            <DescriptionListDescription
                                {...(monospace && { className: "pf-v6-u-font-family-monospace" })}
                            >
                                {value}
                            </DescriptionListDescription>
                        </DescriptionListGroup>
                    ))}
                </DescriptionList>
            </DrawerPanelBody>
            <DrawerPanelBody>
                <ServicesSection path={path} device={device} actionable={radioActions && !pairing} call={call} />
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
    // device starts with no action state of the last, and with Advanced folded. Inline, the panel takes its width from
    // the list from PatternFly's md width up, the same width under which the table stacks; narrower, it overlays.
    return (
        <Drawer isExpanded={shown !== null} isInline>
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

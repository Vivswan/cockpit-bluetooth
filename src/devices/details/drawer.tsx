// The details drawer beside the device list: the identity rows of model.ts, the services with a connect and a
// disconnect on those BlueZ drives one at a time, and the wake switch where BlueZ offers the property. The device
// is read from useBluez() by path, so a change BlueZ sends while the drawer is open shows at once.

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
import { type JSX, type ReactNode, useEffect, useState } from "react";

import { type Bluez, DEVICE_IFACE, useBluez } from "../../bluez/client";
import { deviceName } from "../../bluez/decode/alias";
import type { ErrorDescription } from "../../bluez/errors";
import type { Battery1, Device1, ObjectPath } from "../../bluez/types";
import { ActionAlert, ErrorAlert, useAction } from "../../ui/action-alert";
import { type ProfileMethod, type Service, detailRows, profileOutcome, profiles, services } from "./model";

const _ = cockpit.gettext;

// The page's own bound on a profile connect, which waits on the remote device.
const PROFILE_CALL_TIMEOUT_MS = 30000;
const TITLE_ID = "device-details-title";
const WAKE_SWITCH_ID = "device-details-wake";

export interface DeviceDetailsProps {
    /** The device whose details show; null keeps the drawer closed. */
    readonly path: ObjectPath | null;

    /** Called from the close button, and when the shown device leaves BlueZ. */
    readonly onClose: () => void;

    /** What the drawer sits beside: the device list. */
    readonly children: ReactNode;
}

interface PanelProps {
    readonly path: ObjectPath;
    readonly device: Device1;
    readonly battery: Battery1 | undefined;
    readonly onClose: () => void;
}

interface ServiceRowProps {
    readonly path: ObjectPath;
    readonly service: Service;
    /** Whether BlueZ connects this service on its own, so the row carries Connect and Disconnect. */
    readonly connectable: boolean;
    readonly call: Bluez["call"];
}

interface ProfileActionsProps {
    readonly path: ObjectPath;
    readonly service: Service;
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
    readonly setProperty: Bluez["setProperty"];
}

/** The Connect and Disconnect of one service through one action, so a retry re-runs what was attempted last. */
function ProfileActions({ path, service, call }: ProfileActionsProps): JSX.Element {
    const action = useAction();
    const [attempt, setAttempt] = useState<Attempt | null>(null);
    const busy = action.state.kind === "busy";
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
                isDisabled={busy}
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
                isDisabled={busy}
                onClick={() => run("DisconnectProfile")}
                aria-label={cockpit.format(_("Disconnect $0, $1"), shown, service.uuid)}
                data-action="disconnect-profile"
                data-uuid={service.uuid}
            >
                {_("Disconnect")}
            </Button>
            {attempt && (
                <ActionAlert action={action} label={labels[attempt.method]} onRetry={() => run(attempt.method)} />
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

function ServiceRow({ path, service, connectable, call }: ServiceRowProps): JSX.Element {
    return (
        <ListItem>
            <Flex alignItems={{ default: "alignItemsCenter" }} spaceItems={{ default: "spaceItemsSm" }}>
                <FlexItem grow={{ default: "grow" }}>
                    {service.name ?? <Truncate content={service.uuid} maxCharsDisplayed={8} />}
                </FlexItem>
                {connectable && <ProfileActions path={path} service={service} call={call} />}
            </Flex>
        </ListItem>
    );
}

function WakeSwitch({ path, allowed, setProperty }: WakeSwitchProps): JSX.Element {
    const action = useAction();
    const write = (checked: boolean) => setProperty(path, DEVICE_IFACE, "WakeAllowed", cockpit.variant("b", checked));

    return (
        <>
            <Switch
                id={WAKE_SWITCH_ID}
                label={_("May wake this computer from sleep")}
                isChecked={allowed}
                isDisabled={action.state.kind === "busy"}
                onChange={(_event, checked) => action.run(() => write(checked))}
                data-action="wake-allowed"
            />
            <ActionAlert action={action} label={_("Change wake permission")} />
        </>
    );
}

function DetailsPanel({ path, device, battery, onClose }: PanelProps): JSX.Element {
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
                                call={call}
                            />
                        ))}
                    </List>
                )}
            </DrawerPanelBody>
            {device.WakeAllowed !== undefined && (
                <DrawerPanelBody>
                    <WakeSwitch path={path} allowed={device.WakeAllowed} setProperty={setProperty} />
                </DrawerPanelBody>
            )}
        </>
    );
}

/** The drawer around the device list; `path` names the device whose details show, null keeps it closed. */
export function DeviceDetails({ path, onClose, children }: DeviceDetailsProps): JSX.Element {
    const { devices, batteries } = useBluez();
    const device = path === null ? undefined : devices.get(path);

    // The selection outlives its device when BlueZ removes it; its owner hears so here and clears it.
    useEffect(() => {
        if (path !== null && device === undefined) onClose();
    }, [path, device, onClose]);

    const shown = path !== null && device !== undefined ? { path, device } : null;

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

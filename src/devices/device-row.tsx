// One device row: name with its kind and address, status, battery, signal, the main action and the menu.
// A failed action shows in a second row under it, where Try again repeats exactly the attempt that failed.
// Pair and Cancel pairing are raised to the page and never called here: BlueZ routes Pair to the agent of the
// connection that called it, and only the pairing helper has an agent.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Divider } from "@patternfly/react-core/dist/esm/components/Divider/index.js";
import { DropdownItem } from "@patternfly/react-core/dist/esm/components/Dropdown/index.js";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex/index.js";
import { Td, type TdProps, Tr } from "@patternfly/react-table/dist/esm/components/Table/index.js";
import cockpit from "cockpit";
import { type Dialogs, useDialogs } from "dialogs";
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

import { ADAPTER_IFACE, type Bluez, DEVICE_IFACE } from "../bluez/client";
import { shownName } from "../bluez/decode/alias";
import { deviceKind } from "../bluez/decode/kind";
import { N_ } from "../bluez/decode/util";
import type { Battery1, Device1, ObjectPath } from "../bluez/types";
import { ErrorAlert } from "../ui/action-alert";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { NameDialog } from "../ui/name-dialog";
import { RowMenu } from "../ui/row-menu";
import { TruncatedText } from "../ui/truncated-text";
import type { DeviceActionState, DeviceActions } from "./device-actions";
import { focusReturns, keepFocus } from "./focus";
import { KindBadge } from "./kind-badge";
import { type MainAction, mainAction, type RowContext, type StatusWords, statusWords } from "./row-state";

const _ = cockpit.gettext;
const CONNECTION_TIMEOUT_MS = 60000;
const HIDDEN_WHEN_STACKED: NonNullable<TdProps["visibility"]> = ["hidden", "visibleOnMd"];
const MAIN_ACTION_LABELS: Readonly<Record<MainAction, string>> = {
    details: N_("Details"),
    "cancel-pairing": N_("Cancel pairing"),
    unblock: N_("Unblock"),
    disconnect: N_("Disconnect"),
    connect: N_("Connect"),
    pair: N_("Pair"),
};

/** Which optional columns the group's table shows; every row of a table renders the same cells. */
export interface RowColumns {
    readonly battery: boolean;
    readonly signal: boolean;
}

export interface DeviceRowProps {
    readonly path: ObjectPath;
    readonly device: Device1;
    readonly battery: Battery1 | undefined;
    readonly columns: RowColumns;

    /** The adapter is powered and its radio on; otherwise the main button is Details, and the menu keeps its items. */
    readonly radioActions: boolean;

    /** This page started pairing this device and it has not ended; the row offers Cancel pairing. */
    readonly pairingBusy: boolean;
    /** The device is bonded and the pairing only finishes: the row says so and offers no cancel. */
    readonly pairingFinishing: boolean;
    /** A cancel is on its way or done and bluetoothd ends the pairing: the row says so and offers no second cancel. */
    readonly pairingCancelling: boolean;

    readonly onPair: (path: ObjectPath) => void;
    readonly onCancelPairing: (path: ObjectPath) => void;
    /** `opener` is the control that asked, where the focus returns once the details close. */
    readonly onDetails: (path: ObjectPath, opener: Element) => void;

    /** The device's action as the list keeps it, and the way to run, repeat and dismiss one. */
    readonly action: DeviceActionState;
    readonly actions: Pick<DeviceActions, "run" | "retry" | "dismiss">;

    readonly bluez: Pick<Bluez, "call" | "setProperty">;
}

type RowViewProps = Pick<
    DeviceRowProps,
    "path" | "device" | "battery" | "columns" | "onDetails" | "action" | "actions"
> & {
    readonly row: RefObject<HTMLTableRowElement>;
    readonly failure: RefObject<HTMLTableRowElement>;
    readonly menuBox: RefObject<HTMLDivElement>;
    readonly name: string;
    readonly status: StatusWords;
    readonly main: MainAction;
    readonly menu: readonly JSX.Element[];
    readonly onMain: () => void;
};

/** The row's calls to BlueZ: the flags and the connection through the list's action, and the three that ask first. */
interface RowCalls {
    readonly setFlag: (what: string, property: "Trusted" | "Blocked", value: boolean) => Promise<void>;
    readonly callDevice: (what: string, method: "Connect" | "Disconnect") => Promise<void>;
    readonly block: () => Promise<void>;
    readonly rename: () => Promise<void>;
    readonly forget: () => Promise<void>;
}

/** How many cells a row has: Device, Status and the actions, plus the optional columns the table shows. */
function columnCount(columns: RowColumns): number {
    return 3 + Number(columns.battery) + Number(columns.signal);
}

/**
 * A Battery or Signal cell, sized to its content so neither its header nor a reading wraps or truncates beside a long
 * name. Under the stacked layout a cell with no reading is hidden: its label alone would stand beside nothing.
 */
function OptionalCell({
    label,
    value,
    testId,
}: {
    readonly label: string;
    readonly value: string | null;
    readonly testId: string;
}): JSX.Element {
    return (
        <Td
            dataLabel={label}
            modifier="fitContent"
            {...(value === null && { visibility: HIDDEN_WHEN_STACKED })}
            data-testid={testId}
        >
            {value}
        </Td>
    );
}

/** A dialog's sentence, with the address under it unless the address is the name the dialog's title shows already. */
function addressBody(device: Device1, name: string, sentence: string): JSX.Element {
    return (
        <>
            <p>{sentence}</p>
            {name !== device.Address && <p className="pf-v6-u-font-family-monospace">{device.Address}</p>}
        </>
    );
}

function confirmBlock(dialogs: Dialogs, device: Device1, name: string): Promise<boolean> {
    return dialogs.run(ConfirmDialog, {
        title: cockpit.format(_("Block $0?"), name),
        body: addressBody(
            device,
            name,
            _("Incoming connections from this device will be rejected and its drivers may detach."),
        ),
        confirmLabel: _("Block"),
        destructive: true,
    });
}

function confirmForget(dialogs: Dialogs, device: Device1, name: string): Promise<boolean> {
    return dialogs.run(ConfirmDialog, {
        title: cockpit.format(_("Forget $0?"), name),
        body: addressBody(
            device,
            name,
            _("This removes its pairing and saved settings from this computer, so you may need to pair again."),
        ),
        confirmLabel: _("Forget"),
        destructive: true,
    });
}

/** Ask for a new alias; resolves the alias, "" for the device's own name, or null when the user cancelled. */
async function askAlias(dialogs: Dialogs, device: Device1, name: string): Promise<string | null> {
    const choice = await dialogs.run(NameDialog, {
        title: cockpit.format(_("Rename $0"), name),
        help: _("Only this computer uses this name."),
        current: device.Alias,
        resetLabel: _("Use device name"),
    });

    if (choice.kind === "cancel") return null;
    return choice.kind === "name" ? choice.value : "";
}

/**
 * The Device cell: the name link, the kind badge, the address. The address line's dedupe goes by the displayed text
 * alone. The row wraps: the badge follows the name while the pair fits and drops under it otherwise, and a name wider
 * than the cell alone shrinks to one cut line, since its clipping span has no minimum width.
 */
function NameCell({
    path,
    device,
    name,
    onDetails,
}: Pick<RowViewProps, "path" | "device" | "name" | "onDetails">): JSX.Element {
    const link = useRef<HTMLButtonElement>(null);
    const address = (
        <span className="pf-v6-u-font-family-monospace" data-testid="device-address">
            {device.Address}
        </span>
    );

    return (
        <Td dataLabel={_("Device")}>
            <Flex alignItems={{ default: "alignItemsCenter" }} className="device-title">
                <FlexItem>
                    <Button
                        ref={link}
                        variant="link"
                        isInline
                        onClick={(event) => onDetails(path, event.currentTarget)}
                        data-testid="device-name"
                    >
                        {name === device.Address ? (
                            address
                        ) : (
                            <TruncatedText text={name} tooltip={{ triggerRef: link }} />
                        )}
                    </Button>
                </FlexItem>
                <FlexItem>
                    <KindBadge kind={deviceKind(device)} />
                </FlexItem>
            </Flex>
            {name !== device.Address && <div className="pf-v6-u-text-color-subtle">{address}</div>}
        </Td>
    );
}

/**
 * The actions cell: the main button and the menu. The button holds the labels a row shows at rest, the one in force
 * shown, so every idle row's button is as wide as the widest of them; Cancel pairing joins only while the row offers
 * it, and the button takes its width for that time, since sizing every button to it leaves the paired table no room
 * beside the open drawer at 1280.
 */
function ActionsCell({
    busy,
    main,
    onMain,
    name,
    menuRef,
    menu,
}: Pick<RowViewProps, "main" | "onMain" | "name" | "menu"> & {
    readonly busy: boolean;
    readonly menuRef: RefObject<HTMLDivElement>;
}): JSX.Element {
    return (
        <Td isActionCell>
            <Flex flexWrap={{ default: "nowrap" }} justifyContent={{ default: "justifyContentFlexEnd" }}>
                <FlexItem>
                    <Button variant="secondary" isDisabled={busy} onClick={onMain} data-action={main}>
                        <span className="main-action">
                            {Object.entries(MAIN_ACTION_LABELS)
                                .filter(([action]) => action === main || action !== "cancel-pairing")
                                .map(([action, label]) => (
                                    <span key={action} {...(action !== main && { "aria-hidden": true })}>
                                        {_(label)}
                                    </span>
                                ))}
                        </span>
                    </Button>
                </FlexItem>
                <FlexItem>
                    <RowMenu label={cockpit.format(_("Actions for $0"), name)} menuRef={menuRef}>
                        {menu}
                    </RowMenu>
                </FlexItem>
            </Flex>
        </Td>
    );
}

function RowView({
    row,
    failure,
    menuBox: menuRef,
    path,
    device,
    battery,
    columns,
    onDetails,
    action,
    actions,
    name,
    status,
    main,
    menu,
    onMain,
}: RowViewProps): JSX.Element {
    const busy = action.kind === "busy";

    return (
        <>
            <Tr
                ref={row}
                data-testid="device-row"
                data-address={device.Address}
                data-path={path}
                data-paired={String(device.Paired)}
                data-connected={String(device.Connected)}
                data-trusted={String(device.Trusted)}
                data-blocked={String(device.Blocked)}
            >
                <NameCell path={path} device={device} name={name} onDetails={onDetails} />
                <Td dataLabel={_("Status")} data-testid="device-status">
                    <div>{status.primary}</div>
                    {status.secondary !== null && <div className="pf-v6-u-text-color-subtle">{status.secondary}</div>}
                </Td>
                {columns.battery && (
                    <OptionalCell
                        label={_("Battery")}
                        value={battery?.Percentage === undefined ? null : cockpit.format(_("$0%"), battery.Percentage)}
                        testId="device-battery"
                    />
                )}
                {columns.signal && (
                    <OptionalCell
                        label={_("Signal")}
                        value={device.RSSI === undefined ? null : cockpit.format(_("$0 dBm"), device.RSSI)}
                        testId="device-signal"
                    />
                )}
                <ActionsCell busy={busy} main={main} onMain={onMain} name={name} menuRef={menuRef} menu={menu} />
            </Tr>
            {action.kind === "failed" && (
                <Tr ref={failure}>
                    <Td colSpan={columnCount(columns)}>
                        <ErrorAlert
                            error={action.error}
                            label={action.attempt.label}
                            onRetry={() => actions.retry(path)}
                            onDismiss={() => actions.dismiss(path)}
                        />
                    </Td>
                </Tr>
            )}
        </>
    );
}

/**
 * The keyboard focus must not fall to the document with the row. A row that unmounts under the focus (Forget
 * succeeded, or the device went while its menu was open) hands it to the search field while its elements, the
 * portaled menu included, are still in the document. A dialog the row opens owes the focus a return, recorded
 * before the dialog shows; it is paid once the dialog host has rendered without a dialog, to the toggle if this row
 * is still there (its own effect), else to the search field (the list's).
 */
function useRowFocus(path: ObjectPath): {
    readonly row: RefObject<HTMLTableRowElement>;
    readonly failure: RefObject<HTMLTableRowElement>;
    readonly menu: RefObject<HTMLDivElement>;
    readonly ask: <T>(open: () => Promise<T>) => Promise<T>;
} {
    const dialogs = useDialogs();
    const row = useRef<HTMLTableRowElement>(null);
    const failure = useRef<HTMLTableRowElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    useLayoutEffect(
        () => () => {
            const active = document.activeElement;
            if (active === null) return;
            if ([row, failure, menu].some((part) => part.current?.contains(active) === true)) keepFocus(null);
        },
        [],
    );
    useEffect(() => {
        if (!dialogs.isActive()) focusReturns.pay(path, row.current?.querySelector('[data-action="menu"]') ?? null);
    }, [dialogs, path]);
    const ask = <T,>(open: () => Promise<T>): Promise<T> => {
        focusReturns.owe(path);
        return open();
    };

    return { row, failure, menu, ask };
}

/**
 * The row's calls to BlueZ. Every attempt is a closed call, the same path, method and value whenever the list repeats
 * it; Block, Rename and Forget ask first through `ask`, which books the focus's return.
 */
function rowCalls(
    { path, device, actions, bluez }: Pick<DeviceRowProps, "path" | "device" | "actions" | "bluez">,
    name: string,
    dialogs: Dialogs,
    ask: <T>(open: () => Promise<T>) => Promise<T>,
): RowCalls {
    const run = (what: string, task: () => Promise<unknown>): Promise<void> =>
        actions.run(path, { label: cockpit.format(_("$0 $1"), what, name), task });
    const setFlag = (what: string, property: "Trusted" | "Blocked", value: boolean): Promise<void> =>
        run(what, () => bluez.setProperty(path, DEVICE_IFACE, property, cockpit.variant("b", value)));
    const callDevice = (what: string, method: "Connect" | "Disconnect"): Promise<void> =>
        run(what, () => bluez.call(path, DEVICE_IFACE, method, [], CONNECTION_TIMEOUT_MS));

    const block = async (): Promise<void> => {
        if (device.Blocked) {
            await setFlag(_("Unblock"), "Blocked", false);
        } else if (await ask(() => confirmBlock(dialogs, device, name))) {
            await setFlag(_("Block"), "Blocked", true);
        }
    };
    const rename = async (): Promise<void> => {
        const alias = await ask(() => askAlias(dialogs, device, name));
        if (alias !== null)
            await run(_("Rename"), () => bluez.setProperty(path, DEVICE_IFACE, "Alias", cockpit.variant("s", alias)));
    };
    const forget = async (): Promise<void> => {
        if (await ask(() => confirmForget(dialogs, device, name))) {
            await run(_("Forget"), () =>
                bluez.call(device.Adapter, ADAPTER_IFACE, "RemoveDevice", [path], CONNECTION_TIMEOUT_MS),
            );
        }
    };

    return { setFlag, callDevice, block, rename, forget };
}

/** The kebab menu's items, a function of their own so the row stays under the function cap. */
function rowMenuItems(device: Device1, busy: boolean, calls: RowCalls, onDetails: () => void): readonly JSX.Element[] {
    return [
        <DropdownItem key="details" onClick={() => onDetails()} data-action="details">
            {_("Details")}
        </DropdownItem>,
        <DropdownItem
            key="trust"
            isDisabled={busy}
            onClick={() => void calls.setFlag(device.Trusted ? _("Untrust") : _("Trust"), "Trusted", !device.Trusted)}
            data-action="trust"
        >
            {device.Trusted ? _("Untrust") : _("Trust")}
        </DropdownItem>,
        <DropdownItem key="block" isDisabled={busy} onClick={() => void calls.block()} data-action="block">
            {device.Blocked ? _("Unblock") : _("Block")}
        </DropdownItem>,
        <DropdownItem key="rename" isDisabled={busy} onClick={() => void calls.rename()} data-action="rename">
            {_("Rename")}
        </DropdownItem>,
        <Divider key="divider" />,
        <DropdownItem key="forget" isDanger isDisabled={busy} onClick={() => void calls.forget()} data-action="forget">
            {_("Forget")}
        </DropdownItem>,
    ];
}

/** One device's rows in its group's table body: its own, and a second for its failure alert when there is one. */
export function DeviceRow(props: DeviceRowProps): JSX.Element {
    const { path, device, radioActions, pairingBusy, pairingFinishing, pairingCancelling } = props;
    const { onPair, onCancelPairing, onDetails, actions, bluez } = props;
    const dialogs = useDialogs();
    const name = shownName(device);
    const context: RowContext = { radioActions, pairingHere: pairingBusy, pairingFinishing, pairingCancelling };
    const main = mainAction(device, context);
    const busy = props.action.kind === "busy";
    const { row, failure, menu: menuRef, ask } = useRowFocus(path);
    const calls = rowCalls({ path, device, actions, bluez }, name, dialogs, ask);

    // The main Details button is its own return; the menu's item is gone once the menu closes, so its return is the
    // row's menu toggle, as a dialog's is.
    const detailsFrom = (control: Element | null): void => {
        onDetails(path, control ?? row.current?.querySelector('[data-action="menu"]') ?? document.body);
    };
    const mainHandlers: Readonly<Record<MainAction, () => unknown>> = {
        details: () => detailsFrom(row.current?.querySelector('[data-action="details"]') ?? null),
        "cancel-pairing": () => onCancelPairing(path),
        pair: () => onPair(path),
        unblock: () => calls.setFlag(_("Unblock"), "Blocked", false),
        connect: () => calls.callDevice(_("Connect"), "Connect"),
        disconnect: () => calls.callDevice(_("Disconnect"), "Disconnect"),
    };

    return (
        <RowView
            row={row}
            failure={failure}
            menuBox={menuRef}
            path={path}
            device={device}
            battery={props.battery}
            columns={props.columns}
            onDetails={onDetails}
            action={props.action}
            actions={actions}
            name={name}
            status={statusWords(device, context)}
            main={main}
            menu={rowMenuItems(device, busy, calls, () => detailsFrom(null))}
            onMain={() => void mainHandlers[main]()}
        />
    );
}

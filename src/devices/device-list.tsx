// The device list: the toolbar (search, hide unnamed, the scan bar) and one table of the Paired and Unpaired groups,
// each a row group under one set of columns: Battery when any device reports one, Signal while scanning. The list is
// one element, so a details drawer can wrap it; a row's Details and its pairing requests go to the page through the
// props below.

import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card/index.js";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox/index.js";
import { SearchInput } from "@patternfly/react-core/dist/esm/components/SearchInput/index.js";
import { Toolbar, ToolbarContent, ToolbarItem } from "@patternfly/react-core/dist/esm/components/Toolbar/index.js";
import { Table, Tbody, Th, Thead, Tr } from "@patternfly/react-table/dist/esm/components/Table/index.js";
import cockpit from "cockpit";
import { EmptyStatePanel } from "cockpit-components-empty-state";
import { useDialogs } from "dialogs";
import { type ReactNode, useEffect, useState } from "react";

import type { Bluez } from "../bluez/client";
import type { Battery1, Device1, ObjectPath } from "../bluez/types";
import { type DeviceActions, useDeviceActions } from "./device-actions";
import { type DeviceEntry, type DeviceGroups, groupDevices } from "./device-filter";
import { columnCount, DeviceRow, type RowColumns } from "./device-row";
import { focusReturns, SEARCH_INPUT_ID } from "./focus";

const _ = cockpit.gettext;
const NO_PATHS: ReadonlySet<ObjectPath> = new Set();
const ignore = (): void => undefined;
const SEARCH_WIDTH = "17rem";
const NO_DEVICES_YET: Readonly<Record<RadioMode, string>> = {
    on: _("Put a device in pairing mode near this computer."),
    "powered-off": _("Turn Bluetooth on to find devices."),
    "switched-off": _("Switch the radio on to find devices."),
};

/** The adapter's radio as the list sees it: on, powered off by its Power switch, or switched off by rfkill. */
export type RadioMode = "on" | "powered-off" | "switched-off";

/** What a row asks the page for; the page wires each one, and until it does, the request does nothing. */
interface RowRequests {
    /** Devices pairing from this page right now: their row shows Cancel pairing instead of Pair. */
    readonly pairingBusy: ReadonlySet<ObjectPath>;
    /** Those of them already bonded, whose pairing only finishes: their row offers no cancel. */
    readonly pairingFinishing: ReadonlySet<ObjectPath>;
    /** Those with a cancel on its way or done, which bluetoothd ends: their row offers no second cancel. */
    readonly pairingCancelling: ReadonlySet<ObjectPath>;
    readonly onPair: (path: ObjectPath) => void;
    readonly onCancelPairing: (path: ObjectPath) => void;
}

export interface DeviceListProps extends Partial<RowRequests> {
    readonly devices: ReadonlyMap<ObjectPath, Device1>;
    /** Opens the device's details; `opener` is the control that asked, where the focus returns after. */
    readonly onDetails: (path: ObjectPath, opener: Element) => void;
    readonly batteries: ReadonlyMap<ObjectPath, Battery1>;
    readonly adapter: ObjectPath;

    /** Rows offer their actions while the radio is on; otherwise the empty state names what turns it on. */
    readonly radio: RadioMode;

    /** The page's own scan is running: the Signal column shows while readings exist. */
    readonly scanning: boolean;

    /** The scan bar, placed at the end of the card header. */
    readonly scanBar: ReactNode;

    readonly bluez: Pick<Bluez, "call" | "setProperty">;
}

/** What the list hands every row, whichever group it sits in. */
interface RowShared extends RowRequests, Pick<DeviceListProps, "batteries" | "bluez" | "onDetails"> {
    readonly actions: DeviceActions;
    readonly columns: RowColumns;
    readonly radioActions: boolean;
}

interface DeviceGroupProps extends RowShared {
    readonly group: "paired" | "unpaired";
    readonly title: string;
    readonly entries: readonly DeviceEntry[];
}

interface DeviceTableProps extends RowShared {
    readonly groups: Pick<DeviceGroups, "paired" | "unpaired">;
}

/**
 * The radio as the list names it, from the adapter's Powered and the rfkill reading: a switched-off radio powers the
 * adapter off too, and the switch is what to name then.
 */
export function radioModeOf(powered: boolean, switchedOff: boolean): RadioMode {
    if (switchedOff) return "switched-off";
    return powered ? "on" : "powered-off";
}

/**
 * One group as a row group: a label row with the group's name and count, heading the rows under it, then its
 * devices. The label is a Th in the group's Tbody, not a cell of the table head: under PatternFly's grid breakpoint
 * the head is hidden, and the stacked rows would lose the group names.
 */
function DeviceGroup({
    group,
    title,
    entries,
    columns,
    batteries,
    radioActions,
    bluez,
    actions,
    pairingBusy,
    pairingFinishing,
    pairingCancelling,
    onPair,
    onCancelPairing,
    onDetails,
}: DeviceGroupProps): JSX.Element {
    return (
        <Tbody data-testid="device-group" data-group={group}>
            <Tr>
                <Th
                    scope="rowgroup"
                    colSpan={columnCount(columns)}
                    className="pf-v6-u-font-weight-bold"
                    data-testid="group-count"
                    data-count={entries.length}
                >
                    {cockpit.format(_("$0 ($1)"), title, entries.length)}
                </Th>
            </Tr>
            {entries.map(({ path, device }) => (
                <DeviceRow
                    key={path}
                    path={path}
                    device={device}
                    battery={batteries.get(path)}
                    columns={columns}
                    radioActions={radioActions}
                    pairingBusy={pairingBusy.has(path)}
                    pairingFinishing={pairingFinishing.has(path)}
                    pairingCancelling={pairingCancelling.has(path)}
                    onPair={onPair}
                    onCancelPairing={onCancelPairing}
                    onDetails={onDetails}
                    action={actions.state(path)}
                    actions={actions}
                    bluez={bluez}
                />
            ))}
        </Tbody>
    );
}

/**
 * Both groups in one table: they share one column grid, so their Status cells and action buttons line up whatever
 * each group holds. PatternFly's Table directly rather than Cockpit's ListingTable: the only second row ListingTable
 * gives an entry is the expandable one, and a device's failure row shows unconditionally under its row. ListingTable
 * stays the choice where it fits.
 */
function DeviceTable({ groups, ...shared }: DeviceTableProps): JSX.Element {
    const { columns } = shared;

    return (
        <Table aria-label={_("Devices")} variant="compact" data-testid="device-table">
            <Thead>
                <Tr>
                    <Th>{_("Device")}</Th>
                    <Th>{_("Status")}</Th>
                    {columns.battery && <Th modifier="fitContent">{_("Battery")}</Th>}
                    {columns.signal && <Th modifier="fitContent">{_("Signal")}</Th>}
                    <Th screenReaderText={_("Actions")} />
                </Tr>
            </Thead>
            {groups.paired.length > 0 && (
                <DeviceGroup group="paired" title={_("Paired")} entries={groups.paired} {...shared} />
            )}
            {groups.unpaired.length > 0 && (
                <DeviceGroup group="unpaired" title={_("Unpaired")} entries={groups.unpaired} {...shared} />
            )}
        </Table>
    );
}

/** The card with the toolbar and the two groups. */
export function DeviceList({
    devices,
    batteries,
    adapter,
    radio,
    scanning,
    scanBar,
    bluez,
    pairingBusy = NO_PATHS,
    pairingFinishing = NO_PATHS,
    pairingCancelling = NO_PATHS,
    onPair = ignore,
    onCancelPairing = ignore,
    onDetails,
}: DeviceListProps): JSX.Element {
    const [search, setSearch] = useState("");
    const [hideUnnamed, setHideUnnamed] = useState(true);
    const actions = useDeviceActions(devices);
    // a row's dialog closed with the row gone: the focus comes to the search field once the host has rendered
    // without a dialog; a return is owed only while this list is mounted
    const dialogs = useDialogs();
    useEffect(() => {
        focusReturns.openScope();
        return focusReturns.closeScope;
    }, []);
    useEffect(() => {
        if (!dialogs.isActive()) focusReturns.payOrphan();
    }, [dialogs]);

    const groups = groupDevices(devices, adapter, { search, hideUnnamed });
    const shown = [...groups.paired, ...groups.unpaired];
    const columns: RowColumns = {
        battery: shown.some(({ path }) => batteries.get(path)?.Percentage !== undefined),
        signal: scanning && shown.some(({ device }) => device.RSSI !== undefined),
    };
    const known = [...devices.values()].some((device) => device.Adapter === adapter);
    const filtering = search.trim() !== "" || groups.hiddenUnnamed > 0;
    const radioActions = radio === "on";

    let hideLabel = _("Hide unnamed devices");
    if (groups.hiddenUnnamed > 0) {
        hideLabel = cockpit.format(_("Hide unnamed devices ($0 hidden)"), groups.hiddenUnnamed);
    }

    let body: ReactNode;
    if (!known) {
        body = (
            <EmptyStatePanel
                title={_("No devices yet")}
                paragraph={NO_DEVICES_YET[radio]}
                headingLevel="h3"
            />
        );
    } else if (shown.length === 0 && filtering) {
        body = (
            <EmptyStatePanel
                title={_("No devices match your filters")}
                headingLevel="h3"
                action={_("Clear filters")}
                onAction={() => {
                    setSearch("");
                    setHideUnnamed(false);
                }}
            />
        );
    } else {
        const requests = { pairingBusy, pairingFinishing, pairingCancelling, onPair, onCancelPairing };
        body = (
            <DeviceTable
                groups={groups}
                columns={columns}
                batteries={batteries}
                radioActions={radioActions}
                bluez={bluez}
                actions={actions}
                onDetails={onDetails}
                {...requests}
            />
        );
    }

    return (
        <Card className="ct-card" data-testid="device-list">
            <CardHeader actions={{ actions: scanBar }}>
                <CardTitle>{cockpit.format(_("Devices ($0)"), shown.length)}</CardTitle>
            </CardHeader>
            <CardBody>
                <Toolbar inset={{ default: "insetNone" }}>
                    <ToolbarContent>
                        {/* A fixed width: the clear button then grows nothing, and the checkbox beside it stays put. */}
                        <ToolbarItem widths={{ default: SEARCH_WIDTH }}>
                            <SearchInput
                                value={search}
                                onChange={(_event, value) => setSearch(value)}
                                onClear={() => setSearch("")}
                                placeholder={_("Search by name or address")}
                                aria-label={_("Search devices")}
                                inputProps={{ id: SEARCH_INPUT_ID, "data-testid": "device-search" }}
                            />
                        </ToolbarItem>
                        <ToolbarItem alignSelf="center">
                            <Checkbox
                                id="hide-unnamed"
                                label={hideLabel}
                                isChecked={hideUnnamed}
                                onChange={(_event, checked) => setHideUnnamed(checked)}
                                data-testid="hide-unnamed"
                            />
                        </ToolbarItem>
                    </ToolbarContent>
                </Toolbar>
                {body}
            </CardBody>
        </Card>
    );
}

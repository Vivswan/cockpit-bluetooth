// The device list: one toolbar (search, Hide unnamed devices, and Clear filters while one is active) over two cards,
// Paired devices and Other devices, each a table of its own rows or an empty state. The scan bar sits in the Other
// card's header: a scan finds devices not yet paired. The list is one element, so a details drawer can wrap it; a
// row's Details and its pairing requests go to the page through the props below.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card/index.js";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox/index.js";
import { SearchInput } from "@patternfly/react-core/dist/esm/components/SearchInput/index.js";
import { Toolbar, ToolbarContent, ToolbarItem } from "@patternfly/react-core/dist/esm/components/Toolbar/index.js";
import { Stack, StackItem } from "@patternfly/react-core/dist/esm/layouts/Stack/index.js";
import { Table, Tbody, Th, Thead, Tr } from "@patternfly/react-table/dist/esm/components/Table/index.js";
import cockpit from "cockpit";
import { EmptyStatePanel } from "cockpit-components-empty-state";
import { useDialogs } from "dialogs";
import { type ReactNode, useEffect, useMemo, useState } from "react";

import type { Bluez } from "../bluez/client";
import { N_ } from "../bluez/decode/util";
import type { Battery1, Device1, ObjectPath } from "../bluez/types";
import { type DeviceActions, useDeviceActions } from "./device-actions";
import { type DeviceEntry, type DeviceGroups, groupDevices } from "./device-filter";
import { DeviceRow, type RowColumns } from "./device-row";
import { focusReturns, keepFocus, SEARCH_INPUT_ID } from "./focus";

const _ = cockpit.gettext;
const NO_PATHS: ReadonlySet<ObjectPath> = new Set();
const ignore = (): void => undefined;
const SEARCH_WIDTH = "17rem";
// Under "No other devices", what finds one, by the adapter's radio: a scan needs it on.
const NO_OTHER_DEVICES: Readonly<Record<RadioMode, string>> = {
    on: N_("Put a device in pairing mode near this computer."),
    "powered-off": N_("Turn Bluetooth on to find devices."),
    "switched-off": N_("Switch the radio on to find devices."),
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

    /** Rows offer their actions while the radio is on; else the Other card's empty state names what turns it on. */
    readonly radio: RadioMode;

    /** The page's own scan is running: a card's Signal column shows while its rows have readings. */
    readonly scanning: boolean;

    /** The scan bar, placed in the Other card's header. */
    readonly scanBar: ReactNode;

    readonly bluez: Pick<Bluez, "call" | "setProperty">;
}

/** What the list hands every row, whichever card it sits in. */
interface RowShared extends RowRequests, Pick<DeviceListProps, "batteries" | "bluez" | "onDetails" | "scanning"> {
    readonly actions: DeviceActions;
    readonly radioActions: boolean;
}

interface DeviceCardProps extends RowShared {
    readonly group: "paired" | "unpaired";
    /** The card's title, before its count. */
    readonly title: string;
    readonly entries: readonly DeviceEntry[];
    /** What the card shows with no row in it. */
    readonly empty: ReactNode;
    /** The header's actions: the scan bar, on the Other card. */
    readonly headerActions?: ReactNode;
}

interface DeviceTableProps extends RowShared {
    readonly label: string;
    readonly entries: readonly DeviceEntry[];
    readonly columns: RowColumns;
}

interface DeviceToolbarProps {
    readonly search: string;
    readonly onSearch: (value: string) => void;
    readonly hideUnnamed: boolean;
    readonly onHideUnnamed: (checked: boolean) => void;
    /** How many unnamed devices the checkbox hides; its label says so. */
    readonly hiddenUnnamed: number;
    /** A filter is active: Clear filters shows. */
    readonly filtering: boolean;
    readonly onClear: () => void;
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
 * Which optional columns a card's table shows: Battery when a row reports one, Signal while the page's own scan runs
 * and a row has a reading.
 */
function columnsOf(
    entries: readonly DeviceEntry[],
    batteries: DeviceListProps["batteries"],
    scanning: boolean,
): RowColumns {
    return {
        battery: entries.some(({ path }) => batteries.get(path)?.Percentage !== undefined),
        signal: scanning && entries.some(({ device }) => device.RSSI !== undefined),
    };
}

/**
 * One card's rows as a table. PatternFly's Table directly rather than Cockpit's ListingTable: the only second row
 * ListingTable gives an entry is the expandable one, and a device's failure row shows unconditionally under its row.
 * ListingTable stays the choice where it fits.
 */
function DeviceTable({
    label,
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
}: DeviceTableProps): JSX.Element {
    return (
        <Table aria-label={label} variant="compact" data-testid="device-table">
            <Thead>
                <Tr>
                    {/* Half the table for the names in both cards: sized by its own names and Battery column, each card's
                        Device column differs and the two Status headers sit 94 px apart at 2000. */}
                    <Th width={50}>{_("Device")}</Th>
                    <Th>{_("Status")}</Th>
                    {columns.battery && <Th modifier="fitContent">{_("Battery")}</Th>}
                    {columns.signal && <Th modifier="fitContent">{_("Signal")}</Th>}
                    <Th screenReaderText={_("Actions")} />
                </Tr>
            </Thead>
            <Tbody>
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
        </Table>
    );
}

/**
 * One card: its title with the count of rows shown, the header's actions, and its table, or `empty` with no row. The
 * title is a heading, so each card names its section, and the stacked layout keeps the name over the rows.
 */
function DeviceCard({ group, title, entries, empty, headerActions, ...rows }: DeviceCardProps): JSX.Element {
    const columns = columnsOf(entries, rows.batteries, rows.scanning);

    return (
        <Card className="ct-card" data-testid="device-card" data-group={group}>
            <CardHeader {...(headerActions !== undefined && { actions: { actions: headerActions } })}>
                <CardTitle component="h2" data-testid="group-count" data-count={entries.length}>
                    {cockpit.format(_("$0 ($1)"), title, entries.length)}
                </CardTitle>
            </CardHeader>
            <CardBody>
                {entries.length === 0 ? (
                    empty
                ) : (
                    <DeviceTable label={title} entries={entries} columns={columns} {...rows} />
                )}
            </CardBody>
        </Card>
    );
}

/**
 * The focus returns owed while this list is mounted: a row's dialog closed with the row gone lands the focus on the
 * search field once the host has rendered without a dialog; no return outlives the list.
 */
function useFocusScope(): void {
    const dialogs = useDialogs();
    useEffect(() => {
        focusReturns.openScope();
        return focusReturns.closeScope;
    }, []);
    useEffect(() => {
        if (!dialogs.isActive()) focusReturns.payOrphan();
    }, [dialogs]);
}

/** Whether a filter is at work: the search has text, or the checkbox hides unnamed devices. */
function filterActive(groups: DeviceGroups): boolean {
    return groups.searching || groups.hiddenUnnamed > 0;
}

/**
 * What a card shows with no row in it: under a filter, that nothing matches; else its own sentence, the Other card's
 * by the radio's state. Paired devices are never hidden as unnamed, so only a search empties their card by a filter.
 */
function emptyState(group: "paired" | "unpaired", groups: DeviceGroups, radio: RadioMode): JSX.Element {
    if (group === "paired") {
        const title = groups.searching ? _("No paired devices match your filters") : _("No paired devices");
        return <EmptyStatePanel title={title} headingLevel="h3" />;
    }

    if (filterActive(groups)) {
        return <EmptyStatePanel title={_("No other devices match your filters")} headingLevel="h3" />;
    }

    return <EmptyStatePanel title={_("No other devices")} paragraph={_(NO_OTHER_DEVICES[radio])} headingLevel="h3" />;
}

/** The search, the Hide unnamed devices checkbox and, while a filter is active, Clear filters. */
function DeviceToolbar({
    search,
    onSearch,
    hideUnnamed,
    onHideUnnamed,
    hiddenUnnamed,
    filtering,
    onClear,
}: DeviceToolbarProps): JSX.Element {
    let hideLabel = _("Hide unnamed devices");
    if (hiddenUnnamed > 0) {
        hideLabel = cockpit.format(_("Hide unnamed devices ($0 hidden)"), hiddenUnnamed);
    }

    return (
        <Toolbar inset={{ default: "insetNone" }}>
            <ToolbarContent>
                {/* A fixed width: the clear button grows nothing, and the checkbox beside it stays put. */}
                <ToolbarItem widths={{ default: SEARCH_WIDTH }}>
                    <SearchInput
                        value={search}
                        onChange={(_event, value) => onSearch(value)}
                        onClear={() => onSearch("")}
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
                        onChange={(_event, checked) => onHideUnnamed(checked)}
                        data-testid="hide-unnamed"
                    />
                </ToolbarItem>
                {filtering && (
                    <ToolbarItem alignSelf="center">
                        {/* The link leaves with the filters it clears: its focus goes to the search field. */}
                        <Button variant="link" isInline onClick={onClear} data-action="clear-filters">
                            {_("Clear filters")}
                        </Button>
                    </ToolbarItem>
                )}
            </ToolbarContent>
        </Toolbar>
    );
}

/** The toolbar and the two cards. */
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
    useFocusScope();

    // The grouping sorts both cards, so it runs when the devices or a filter change, not on every render.
    const groups = useMemo(
        () => groupDevices(devices, adapter, { search, hideUnnamed }),
        [devices, adapter, search, hideUnnamed],
    );
    const rows: RowShared = {
        batteries,
        bluez,
        actions,
        radioActions: radio === "on",
        scanning,
        onDetails,
        pairingBusy,
        pairingFinishing,
        pairingCancelling,
        onPair,
        onCancelPairing,
    };
    const clearFilters = (): void => {
        setSearch("");
        setHideUnnamed(false);
        keepFocus(null);
    };

    return (
        <Stack hasGutter data-testid="device-list">
            <StackItem>
                <DeviceToolbar
                    search={search}
                    onSearch={setSearch}
                    hideUnnamed={hideUnnamed}
                    onHideUnnamed={setHideUnnamed}
                    hiddenUnnamed={groups.hiddenUnnamed}
                    filtering={filterActive(groups)}
                    onClear={clearFilters}
                />
            </StackItem>
            <StackItem>
                <DeviceCard
                    group="paired"
                    title={_("Paired devices")}
                    entries={groups.paired}
                    empty={emptyState("paired", groups, radio)}
                    {...rows}
                />
            </StackItem>
            <StackItem>
                <DeviceCard
                    group="unpaired"
                    title={_("Other devices")}
                    entries={groups.unpaired}
                    empty={emptyState("unpaired", groups, radio)}
                    headerActions={scanBar}
                    {...rows}
                />
            </StackItem>
        </Stack>
    );
}

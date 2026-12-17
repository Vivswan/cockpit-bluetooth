// The adapter: which one, its address and power, its settings behind an expander, and the way to its logs.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card/index.js";
import { ExpandableSection } from "@patternfly/react-core/dist/esm/components/ExpandableSection/index.js";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form/index.js";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect/index.js";
import { MenuToggle } from "@patternfly/react-core/dist/esm/components/MenuToggle/index.js";
import { Select, SelectList, SelectOption } from "@patternfly/react-core/dist/esm/components/Select/index.js";
import { Switch } from "@patternfly/react-core/dist/esm/components/Switch/index.js";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex/index.js";
import cockpit from "cockpit";
import { FormHelper } from "cockpit-components-form-helper";
import { useDialogs } from "dialogs";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { ADAPTER_IFACE, type Bluez } from "../bluez/client";
import { N_ } from "../bluez/decode/util";
import type { Adapter1, ObjectPath } from "../bluez/types";
import { ActionAlert, useAction } from "../ui/action-alert";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { NameDialog } from "../ui/name-dialog";
import { ViewLogsLink } from "../ui/view-logs";

const _ = cockpit.gettext;
const TIMEOUT_CHOICES: readonly (readonly [seconds: number, label: string])[] = [
    [60, N_("1 minute")],
    [180, N_("3 minutes")],
    [300, N_("5 minutes")],
    [0, N_("Until turned off")],
];

type SwitchSetting = "Discoverable" | "Pairable";

interface AdapterCardProps {
    readonly adapters: ReadonlyMap<ObjectPath, Adapter1>;
    readonly selected: ObjectPath;
    readonly onSelect: (path: ObjectPath) => void;

    /** Devices of this adapter that are connected now; the power-off confirm names the count. */
    readonly connectedDevices: number;

    /** The rfkill or BlueZ says the radio is switched off; the power switch is then disabled. */
    readonly radioBlocked: boolean;

    /** Releases the page's own scan before the adapter powers off. */
    readonly beforePowerOff: () => void;

    /** Rendered under the Pairable setting: the pairing track's switch for incoming requests goes there. */
    readonly pairableExtra?: ReactNode;

    readonly bluez: Pick<Bluez, "setProperty">;
}

interface SettingProps {
    readonly adapter: Adapter1;
    readonly path: ObjectPath;
    readonly bluez: Pick<Bluez, "setProperty">;
}

/** The adapter the page selects on its own: the first powered one by address, else the first by address. */
export function defaultAdapter(adapters: ReadonlyMap<ObjectPath, Adapter1>): ObjectPath | null {
    const byAddress = [...adapters.entries()].sort(([, a], [, b]) => a.Address.localeCompare(b.Address));
    const powered = byAddress.find(([, adapter]) => adapter.Powered);
    const [first] = powered ?? byAddress[0] ?? [null];

    return first;
}

function customTimeoutLabel(seconds: number): string {
    return cockpit.format(cockpit.ngettext("$0 second", "$0 seconds", seconds), seconds);
}

interface PickerProps extends Pick<AdapterCardProps, "adapters" | "selected" | "onSelect"> {
    /** the selected adapter's name, the title's text */
    readonly alias: string;
}

/**
 * The menu of two or more adapters, in the title's own face: the name alone in the toggle, each adapter's name over
 * its address in the list, as a device row shows its own.
 *
 * The open state lives here, so it leaves with the second adapter.
 *
 * The menu is open over one set of adapters, the one it lists. When the set changes under it, the menu closes and the
 * toggle takes the focus. While the menu is open, the focus is on the toggle or on an option, and that option can be
 * the adapter leaving the set.
 */
function AdapterMenu({ adapters, selected, alias, onSelect }: PickerProps): JSX.Element {
    const members = [...adapters.keys()].join(" ");
    // the adapter paths captured when the menu opened
    const [openFor, setOpenFor] = useState<string | null>(null);
    const open = openFor === members;
    const toggle = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (openFor === null || openFor === members) return;
        setOpenFor(null);
        toggle.current?.focus();
    }, [members, openFor]);

    return (
        <Select
            isOpen={open}
            selected={selected}
            onOpenChange={(isOpen) => setOpenFor(isOpen ? members : null)}
            onSelect={(_event, value) => {
                onSelect(value as ObjectPath);
                setOpenFor(null);
            }}
            shouldFocusToggleOnSelect
            toggle={{
                toggleRef: toggle,
                toggleNode: (
                    <MenuToggle
                        ref={toggle}
                        variant="plainText"
                        className="adapter-picker pf-v6-u-py-0 pf-v6-u-pl-0"
                        aria-label={cockpit.format(_("Adapter: $0"), alias)}
                        aria-haspopup="listbox"
                        isExpanded={open}
                        onClick={() => setOpenFor(open ? null : members)}
                        data-testid="adapter-picker"
                    >
                        {alias}
                    </MenuToggle>
                ),
            }}
        >
            <SelectList aria-label={_("Adapter")}>
                {[...adapters.entries()].map(([path, each]) => (
                    <SelectOption
                        key={path}
                        value={path}
                        description={<span className="pf-v6-u-font-family-monospace">{each.Address}</span>}
                    >
                        {each.Alias}
                    </SelectOption>
                ))}
            </SelectList>
        </Select>
    );
}

/** The card's title: the adapter's name, a picker once there are two or more adapters. */
function AdapterPicker(props: PickerProps): JSX.Element {
    if (props.adapters.size < 2) {
        return <span data-testid="adapter-name">{props.alias}</span>;
    }

    return <AdapterMenu {...props} />;
}

function PowerSwitch({
    adapter,
    path,
    bluez,
    connectedDevices,
    radioBlocked,
    beforePowerOff,
}: SettingProps & Pick<AdapterCardProps, "connectedDevices" | "radioBlocked" | "beforePowerOff">): JSX.Element {
    const dialogs = useDialogs();
    const action = useAction();

    const setPowered = (on: boolean): Promise<unknown> =>
        action.run(() => bluez.setProperty(path, ADAPTER_IFACE, "Powered", cockpit.variant("b", on)));

    const turnOff = async (): Promise<void> => {
        if (connectedDevices > 0) {
            const body = cockpit.format(
                cockpit.ngettext(
                    "$0 connected device will disconnect.",
                    "$0 connected devices will disconnect.",
                    connectedDevices,
                ),
                connectedDevices,
            );
            const confirmed = await dialogs.run(ConfirmDialog, {
                title: _("Turn off Bluetooth?"),
                body,
                confirmLabel: _("Turn off"),
                destructive: false,
            });
            if (!confirmed) return;
        }

        beforePowerOff();
        await setPowered(false);
    };

    return (
        <>
            <Switch
                id="adapter-power"
                label={_("Power")}
                hasCheckIcon
                isChecked={adapter.Powered}
                isDisabled={radioBlocked || action.state.kind === "busy"}
                onChange={(_event, on) => void (on ? setPowered(true) : turnOff())}
                data-action="power"
            />
            <ActionAlert action={action} label={_("Power")} />
        </>
    );
}

function NameSetting({ adapter, path, bluez }: SettingProps): JSX.Element {
    const dialogs = useDialogs();
    const action = useAction();

    const rename = async (): Promise<void> => {
        const choice = await dialogs.run(NameDialog, {
            title: _("Rename adapter"),
            help: cockpit.format(_("The system name is $0."), adapter.Name),
            current: adapter.Alias,
            resetLabel: _("Use system name"),
        });
        if (choice.kind === "cancel") return;

        const alias = choice.kind === "name" ? choice.value : "";
        await action.run(() => bluez.setProperty(path, ADAPTER_IFACE, "Alias", cockpit.variant("s", alias)));
    };

    return (
        <FormGroup label={_("Name")} fieldId="adapter-alias" className="pf-v6-u-align-items-baseline">
            <Flex alignItems={{ default: "alignItemsCenter" }}>
                <FlexItem id="adapter-alias" data-testid="adapter-alias">
                    {adapter.Alias}
                </FlexItem>
                <FlexItem>
                    <Button
                        variant="link"
                        isInline
                        isDisabled={action.state.kind === "busy"}
                        onClick={() => void rename()}
                        data-testid="rename-adapter"
                    >
                        {_("Rename")}
                    </Button>
                </FlexItem>
            </Flex>
            <ActionAlert action={action} label={_("Rename")} />
        </FormGroup>
    );
}

// The timeout is written before its switch, so what the user sees is what BlueZ applies; a failed timeout write
// leaves the switch off.
function TimedSwitchSetting({
    adapter,
    path,
    bluez,
    setting,
    label,
    help,
}: SettingProps & { readonly setting: SwitchSetting; readonly label: string; readonly help: string }): JSX.Element {
    const action = useAction();
    const on = adapter[setting];
    const timeout = setting === "Discoverable" ? adapter.DiscoverableTimeout : adapter.PairableTimeout;
    const id = `adapter-${setting.toLowerCase()}`;
    const named = TIMEOUT_CHOICES.map(([value, label]) => [value, _(label)] as const);
    const choices = TIMEOUT_CHOICES.some(([value]) => value === timeout)
        ? named
        : [...named, [timeout, customTimeoutLabel(timeout)] as const];

    const writeTimeout = (seconds: number): Promise<void> =>
        bluez.setProperty(path, ADAPTER_IFACE, `${setting}Timeout`, cockpit.variant("u", seconds));

    const toggle = (wanted: boolean): Promise<unknown> =>
        action.run(async () => {
            if (wanted) await writeTimeout(timeout);
            await bluez.setProperty(path, ADAPTER_IFACE, setting, cockpit.variant("b", wanted));
        });

    return (
        <FormGroup label={label} fieldId={id}>
            <Flex alignItems={{ default: "alignItemsCenter" }}>
                <FlexItem>
                    <Switch
                        id={id}
                        aria-label={label}
                        aria-describedby={`${id}-helper`}
                        isChecked={on}
                        isDisabled={action.state.kind === "busy"}
                        onChange={(_event, wanted) => void toggle(wanted)}
                        data-testid={`${id}-switch`}
                    />
                </FlexItem>
                <FlexItem>
                    <FormSelect
                        value={String(timeout)}
                        onChange={(_event, value) => void action.run(() => writeTimeout(Number(value)))}
                        aria-label={cockpit.format(_("$0 timeout"), label)}
                        isDisabled={action.state.kind === "busy"}
                        data-testid={`${id}-timeout`}
                    >
                        {choices.map(([value, text]) => (
                            <FormSelectOption key={value} value={String(value)} label={text} />
                        ))}
                    </FormSelect>
                </FlexItem>
            </Flex>
            <FormHelper fieldId={id} helperText={help} />
            <ActionAlert action={action} label={label} />
        </FormGroup>
    );
}

function AdapterSettings({
    adapter,
    path,
    bluez,
    pairableExtra,
}: SettingProps & Pick<AdapterCardProps, "pairableExtra">): JSX.Element {
    const summary = [
        adapter.Discoverable ? _("Discoverable on") : _("Discoverable off"),
        adapter.Pairable ? _("Pairable on") : _("Pairable off"),
    ].join("  /  ");

    return (
        <ExpandableSection
            isIndented
            toggleContent={(expanded: boolean) => (
                <span data-action="adapter-settings">
                    {_("Adapter settings")}
                    {/* Off, the two readings mean nothing, and the Power switch on the title's line says off already. */}
                    {!expanded && adapter.Powered && (
                        <span className="pf-v6-u-ml-md pf-v6-u-text-color-subtle" data-testid="adapter-summary">
                            {summary}
                        </span>
                    )}
                </span>
            )}
        >
            <Form isHorizontal>
                <NameSetting adapter={adapter} path={path} bluez={bluez} />
                <TimedSwitchSetting
                    adapter={adapter}
                    path={path}
                    bluez={bluez}
                    setting="Discoverable"
                    label={_("Discoverable")}
                    help={_("Let nearby devices find this computer.")}
                />
                <TimedSwitchSetting
                    adapter={adapter}
                    path={path}
                    bluez={bluez}
                    setting="Pairable"
                    label={_("Pairable")}
                    help={_("Allow pairing requests from other devices.")}
                />
                {/* A group of its own puts the switch in the control column with the two above, its help under it. */}
                <FormGroup>{pairableExtra}</FormGroup>
            </Form>
        </ExpandableSection>
    );
}

/** The adapter card; renders nothing when the selected adapter is gone, which the page resolves on its next render. */
export function AdapterCard({
    adapters,
    selected,
    onSelect,
    connectedDevices,
    radioBlocked,
    beforePowerOff,
    pairableExtra,
    bluez,
}: AdapterCardProps): JSX.Element | null {
    const adapter = adapters.get(selected);

    if (adapter === undefined) {
        return null;
    }

    // The parts that hold an action are keyed by the adapter, so another adapter never inherits a pending or failed
    // one; the card itself stays, and with it the picker's toggle and the focus on it.
    return (
        <Card className="ct-card" data-testid="adapter-card" data-powered={String(adapter.Powered)}>
            <CardHeader
                className="pf-v6-u-align-items-baseline"
                actions={{
                    className: "pf-v6-u-align-self-baseline",
                    actions: (
                        <PowerSwitch
                            key={selected}
                            adapter={adapter}
                            path={selected}
                            bluez={bluez}
                            connectedDevices={connectedDevices}
                            radioBlocked={radioBlocked}
                            beforePowerOff={beforePowerOff}
                        />
                    ),
                }}
            >
                {/* The address sits under the name, as a device row shows its address under the device's name. */}
                <div>
                    <CardTitle>
                        <AdapterPicker adapters={adapters} selected={selected} alias={adapter.Alias} onSelect={onSelect} />
                    </CardTitle>
                    <div className="pf-v6-u-font-family-monospace pf-v6-u-text-color-subtle" data-testid="adapter-address">
                        {adapter.Address}
                    </div>
                </div>
            </CardHeader>
            <CardBody>
                {/* Baseline: the link lines up with the toggle's text, however tall the expanded settings get. A flex
                    basis of zero keeps the link on the toggle's line: the settings' own basis is a help sentence wide. */}
                <Flex
                    justifyContent={{ default: "justifyContentSpaceBetween" }}
                    alignItems={{ default: "alignItemsBaseline" }}
                >
                    <FlexItem flex={{ default: "flex_1" }}>
                        <AdapterSettings
                            key={selected}
                            adapter={adapter}
                            path={selected}
                            bluez={bluez}
                            pairableExtra={pairableExtra}
                        />
                    </FlexItem>
                    <FlexItem>
                        <ViewLogsLink />
                    </FlexItem>
                </Flex>
            </CardBody>
        </Card>
    );
}

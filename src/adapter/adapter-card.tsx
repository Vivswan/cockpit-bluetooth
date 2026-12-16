// The adapter: which one, its address and power, its settings behind an expander, and the way to its logs.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card/index.js";
import { ExpandableSection } from "@patternfly/react-core/dist/esm/components/ExpandableSection/index.js";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form/index.js";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect/index.js";
import { Switch } from "@patternfly/react-core/dist/esm/components/Switch/index.js";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex/index.js";
import cockpit from "cockpit";
import { FormHelper } from "cockpit-components-form-helper";
import { useDialogs } from "dialogs";

import type { ReactNode } from "react";
import { ADAPTER_IFACE, type Bluez } from "../bluez/client";
import type { Adapter1, ObjectPath } from "../bluez/types";
import { viewServiceLogs } from "../host/service";
import { ActionAlert, useAction } from "../ui/action-alert";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { NameDialog } from "../ui/name-dialog";

const _ = cockpit.gettext;
const TIMEOUT_CHOICES: readonly (readonly [seconds: number, label: string])[] = [
    [60, _("1 minute")],
    [180, _("3 minutes")],
    [300, _("5 minutes")],
    [0, _("Until turned off")],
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

function AdapterPicker({
    adapters,
    selected,
    onSelect,
}: Pick<AdapterCardProps, "adapters" | "selected" | "onSelect">): JSX.Element {
    const adapter = adapters.get(selected);

    if (adapters.size < 2) {
        return <span data-testid="adapter-name">{adapter?.Alias ?? ""}</span>;
    }

    return (
        <FormSelect
            value={selected}
            onChange={(_event, value) => onSelect(value as ObjectPath)}
            aria-label={_("Adapter")}
            data-testid="adapter-picker"
        >
            {[...adapters.entries()].map(([path, each]) => (
                <FormSelectOption key={path} value={path} label={`${each.Alias} (${each.Address})`} />
            ))}
        </FormSelect>
    );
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
        <FormGroup label={_("Name")} fieldId="adapter-alias">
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
    const choices = TIMEOUT_CHOICES.some(([value]) => value === timeout)
        ? TIMEOUT_CHOICES
        : [...TIMEOUT_CHOICES, [timeout, customTimeoutLabel(timeout)] as const];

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
                    {!expanded && <span className="pf-v6-u-ml-md pf-v6-u-text-color-subtle">{summary}</span>}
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
                {pairableExtra}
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

    // Keyed by the adapter so another adapter never inherits this one's pending or failed actions.
    return (
        <Card key={selected} className="ct-card" data-testid="adapter-card" data-powered={String(adapter.Powered)}>
            <CardHeader
                actions={{
                    actions: (
                        <PowerSwitch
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
                        <AdapterPicker adapters={adapters} selected={selected} onSelect={onSelect} />
                    </CardTitle>
                    <div className="pf-v6-u-font-family-monospace pf-v6-u-text-color-subtle" data-testid="adapter-address">
                        {adapter.Address}
                    </div>
                </div>
            </CardHeader>
            <CardBody>
                {/* Baseline: the link lines up with the toggle's text, however tall the expanded settings get. */}
                <Flex
                    justifyContent={{ default: "justifyContentSpaceBetween" }}
                    alignItems={{ default: "alignItemsBaseline" }}
                >
                    <FlexItem grow={{ default: "grow" }}>
                        <AdapterSettings
                            adapter={adapter}
                            path={selected}
                            bluez={bluez}
                            pairableExtra={pairableExtra}
                        />
                    </FlexItem>
                    <FlexItem>
                        <Button variant="link" isInline onClick={viewServiceLogs} data-action="view-logs">
                            {_("View logs")}
                        </Button>
                    </FlexItem>
                </Flex>
            </CardBody>
        </Card>
    );
}

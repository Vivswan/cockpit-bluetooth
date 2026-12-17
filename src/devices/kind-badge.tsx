// The kind badge beside a device name: one icon and one word per kind.

import { Label } from "@patternfly/react-core/dist/esm/components/Label/index.js";
import BluetoothIcon from "@patternfly/react-icons/dist/esm/icons/bluetooth-icon.js";
import ClockIcon from "@patternfly/react-icons/dist/esm/icons/clock-icon.js";
import HeadphonesIcon from "@patternfly/react-icons/dist/esm/icons/headphones-icon.js";
import KeyboardIcon from "@patternfly/react-icons/dist/esm/icons/keyboard-icon.js";
import LaptopIcon from "@patternfly/react-icons/dist/esm/icons/laptop-icon.js";
import MobileAltIcon from "@patternfly/react-icons/dist/esm/icons/mobile-alt-icon.js";
import cockpit from "cockpit";

import type { DeviceKind } from "../bluez/decode/kind";
import { N_ } from "../bluez/decode/util";

const _ = cockpit.gettext;
const KINDS: Readonly<Record<DeviceKind, { readonly label: string; readonly icon: JSX.Element }>> = {
    input: { label: N_("Input"), icon: <KeyboardIcon /> },
    audio: { label: N_("Audio"), icon: <HeadphonesIcon /> },
    phone: { label: N_("Phone"), icon: <MobileAltIcon /> },
    computer: { label: N_("Computer"), icon: <LaptopIcon /> },
    wearable: { label: N_("Wearable"), icon: <ClockIcon /> },
    other: { label: N_("Other"), icon: <BluetoothIcon /> },
};

/** A compact outline label naming the kind. */
export function KindBadge({ kind }: { readonly kind: DeviceKind }): JSX.Element {
    return (
        <Label isCompact variant="outline" icon={KINDS[kind].icon} data-testid="kind-badge" data-kind={kind}>
            {_(KINDS[kind].label)}
        </Label>
    );
}

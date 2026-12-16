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

const _ = cockpit.gettext;
const KINDS: Readonly<Record<DeviceKind, { readonly label: string; readonly icon: JSX.Element }>> = {
    input: { label: _("Input"), icon: <KeyboardIcon /> },
    audio: { label: _("Audio"), icon: <HeadphonesIcon /> },
    phone: { label: _("Phone"), icon: <MobileAltIcon /> },
    computer: { label: _("Computer"), icon: <LaptopIcon /> },
    wearable: { label: _("Wearable"), icon: <ClockIcon /> },
    other: { label: _("Other"), icon: <BluetoothIcon /> },
};

/** A compact outline label naming the kind. */
export function KindBadge({ kind }: { readonly kind: DeviceKind }): JSX.Element {
    return (
        <Label isCompact variant="outline" icon={KINDS[kind].icon} data-testid="kind-badge" data-kind={kind}>
            {KINDS[kind].label}
        </Label>
    );
}

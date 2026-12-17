// What one device row says and offers, from the device's properties and the page's own state.
//   shown name: the alias, else the address; BlueZ's dashed fallback alias is no name (the filter's unnamed rule),
//   a colon-form alias is a name a user chose
//   main action, first match: adapter off -> Details; pairing here -> Cancel pairing (Details once the device is
//   bonded and the pairing only finishes, or once a cancel is on its way or done); Blocked -> Unblock;
//   Connected -> Disconnect; Paired -> Connect; else Pair

import cockpit from "cockpit";

import { deviceName } from "../bluez/decode/alias";
import type { Device1 } from "../bluez/types";

const _ = cockpit.gettext;

/** The one button on the right of a row. */
export type MainAction = "details" | "cancel-pairing" | "unblock" | "disconnect" | "connect" | "pair";

/** The two status lines of a row; the second is null when there is nothing more to say. */
export interface StatusWords {
    readonly primary: string;
    readonly secondary: string | null;
}

/** What the page itself knows about the row beyond the device's properties. */
export interface RowContext {
    /** The adapter is powered and its radio is not switched off, so radio actions may run. */
    readonly radioActions: boolean;

    /** This page started pairing this device and it has not ended yet. */
    readonly pairingHere: boolean;

    /** The device is bonded and the pairing only finishes: nothing is left to cancel. */
    readonly pairingFinishing?: boolean;

    /** A cancel is on its way or done; bluetoothd ends the pairing: nothing is left to cancel either. */
    readonly pairingCancelling?: boolean;
}

/** Whether a pairing started here still takes a cancel: not once the device is bonded or a cancel went out. */
function cancellable(context: Pick<RowContext, "pairingFinishing" | "pairingCancelling">): boolean {
    return context.pairingFinishing !== true && context.pairingCancelling !== true;
}

/** The status of a pairing started here, by its phase. */
function pairingWords(context: Pick<RowContext, "pairingFinishing" | "pairingCancelling">): string {
    if (context.pairingFinishing === true) return _("Paired. Finishing...");
    if (context.pairingCancelling === true) return _("Cancelling...");

    return _("Pairing...");
}

/** The name a device's row, its details title and the row's dialogs and alerts show: the alias, else the address. */
export function shownName(device: Pick<Device1, "Alias" | "Address">): string {
    return deviceName(device) ?? device.Address;
}

/** The first matching main action in the design's order. */
export function mainAction(device: Pick<Device1, "Blocked" | "Connected" | "Paired">, context: RowContext): MainAction {
    if (!context.radioActions) return "details";
    if (context.pairingHere) return cancellable(context) ? "cancel-pairing" : "details";
    if (device.Blocked) return "unblock";
    if (device.Connected) return "disconnect";
    if (device.Paired) return "connect";

    return "pair";
}

/** The status words of a row. */
export function statusWords(
    device: Pick<Device1, "Blocked" | "Connected" | "Trusted">,
    context: Pick<RowContext, "pairingHere" | "pairingFinishing" | "pairingCancelling">,
): StatusWords {
    const connection = device.Connected ? _("Connected") : _("Disconnected");

    if (context.pairingHere) {
        return { primary: pairingWords(context), secondary: device.Blocked ? _("Blocked") : null };
    }

    if (device.Blocked) {
        return { primary: _("Blocked"), secondary: connection };
    }

    return { primary: connection, secondary: device.Trusted ? _("Trusted") : null };
}

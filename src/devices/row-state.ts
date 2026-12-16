// What one device row says and offers, from the device's properties and the page's own state.
//   main action, first match: adapter off -> Details; pairing here -> Cancel pairing; Blocked -> Unblock;
//   Connected -> Disconnect; Paired -> Connect; else Pair

import cockpit from "cockpit";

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
}

/** The first matching main action in the design's order. */
export function mainAction(device: Pick<Device1, "Blocked" | "Connected" | "Paired">, context: RowContext): MainAction {
    if (!context.radioActions) return "details";
    if (context.pairingHere) return "cancel-pairing";
    if (device.Blocked) return "unblock";
    if (device.Connected) return "disconnect";
    if (device.Paired) return "connect";

    return "pair";
}

/** The status words of a row. */
export function statusWords(
    device: Pick<Device1, "Blocked" | "Connected" | "Trusted">,
    context: Pick<RowContext, "pairingHere">,
): StatusWords {
    const connection = device.Connected ? _("Connected") : _("Disconnected");

    if (context.pairingHere) {
        return { primary: _("Pairing..."), secondary: device.Blocked ? _("Blocked") : null };
    }

    if (device.Blocked) {
        return { primary: _("Blocked"), secondary: connection };
    }

    return { primary: connection, secondary: device.Trusted ? _("Trusted") : null };
}

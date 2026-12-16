// When BlueZ is not installed, Cockpit's package install dialog offers it; the package is "bluez" on every target distro.

import { install_dialog } from "cockpit-components-install-dialog.jsx";
import { getPackageManager } from "packagemanager";
import { useEffect, useState } from "react";

const BLUEZ_PACKAGE = "bluez";

/**
 * Whether Cockpit can drive a package manager on this host.
 *
 * @param wanted - check only when true, since the probe spawns a process and pings two bus names
 * @returns null until the probe answered or while not wanted
 */
export function useInstallAvailable(wanted: boolean): boolean | null {
    const [available, setAvailable] = useState<boolean | null>(null);

    useEffect(() => {
        if (!wanted) {
            setAvailable(null);
            return;
        }

        let current = true;
        getPackageManager().then(
            () => {
                if (current) setAvailable(true);
            },
            () => {
                if (current) setAvailable(false);
            },
        );

        return () => {
            current = false;
        };
    }, [wanted]);

    return wanted ? available : null;
}

/**
 * Open Cockpit's install dialog for BlueZ. Resolves after a successful install and also when the user cancels, which
 * the dialog reports as a rejection without a reason; any other rejection is the install's failure.
 */
export async function installBluez(): Promise<void> {
    try {
        await install_dialog(BLUEZ_PACKAGE);
    } catch (ex) {
        if (ex !== undefined) throw ex;
    }
}

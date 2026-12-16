// The VM lane's knobs, as test/harness/nixos-vm/test.nix exports them to the suite in the client VM, parsed here so
// playwright.config.ts and the fixtures read them the same way. The container lane (test/harness/container) sets none.

/** Cockpit's login, which the VM's Cockpit asks for and the container's --local-session never does. */
export interface Login {
    readonly user: string;
    readonly password: string;
}

/** The lane the suite runs in: the container with the fakes, or the VM with real bluetoothd, where each run writes its JSON report. */
export type Lane = { readonly real: false } | { readonly real: true; readonly login: Login; readonly report: string };

/** HARNESS_LOGIN as `user:password`: the first colon splits, so the password may hold one. */
export function parseLogin(value: string | undefined): Login {
    const colon = value?.indexOf(":") ?? -1;
    if (value === undefined || colon < 1) {
        throw new Error('HARNESS_REAL_BLUEZ=1 needs HARNESS_LOGIN as "user:password"');
    }

    return { user: value.slice(0, colon), password: value.slice(colon + 1) };
}

/** The lane the environment names: HARNESS_REAL_BLUEZ unset is the container, `1` the VM, anything else a mistake. */
export function laneOf(env: Readonly<Record<string, string | undefined>>): Lane {
    const flag = env.HARNESS_REAL_BLUEZ;
    if (flag === undefined) return { real: false };

    if (flag !== "1") {
        throw new Error(`HARNESS_REAL_BLUEZ is ${JSON.stringify(flag)}: unset for the container lane, 1 for the VM`);
    }

    const report = env.HARNESS_REPORT;
    if (!report) {
        throw new Error("HARNESS_REAL_BLUEZ=1 needs HARNESS_REPORT, the path of the run's JSON report");
    }

    return { real: true, login: parseLogin(env.HARNESS_LOGIN), report };
}

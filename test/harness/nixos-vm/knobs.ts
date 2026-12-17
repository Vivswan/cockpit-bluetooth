// The VM lane's knobs, as test/harness/nixos-vm/test.nix exports them to the suite in the client VM, parsed here so
// playwright.config.ts and the fixtures read them the same way. The container lane (test/harness/container) sets none.
import * as v from "valibot";

/** Cockpit's login, which the VM's Cockpit asks for and the container's --local-session never does. */
export interface Login {
    readonly user: string;
    readonly password: string;
}

// what the peer's agent answers blind (bluez-simple-agent fed with yes): a yes/no question, or nothing at all
const PeerCapability = v.picklist(["DisplayYesNo", "NoInputNoOutput"]);

/** The second btvirt controller, on a VM of its own, and what its agent answers. */
export interface Peer {
    readonly address: string;
    readonly capability: v.InferOutput<typeof PeerCapability>;
}

/**
 * The lane the suite runs in: the container with the fakes, or the VM with real bluetoothd, where each run writes its
 * JSON report, the server takes busctl, systemctl and rfkill over ssh, and the peer waits to be paired.
 */
export type Lane =
    | { readonly real: false }
    | {
          readonly real: true;
          readonly login: Login;
          readonly report: string;
          readonly server: string;
          readonly peer: Peer;
      };

/** HARNESS_LOGIN as `user:password`: the first colon splits, so the password may hold one. */
export function parseLogin(value: string | undefined): Login {
    const colon = value?.indexOf(":") ?? -1;
    if (value === undefined || colon < 1) {
        throw new Error('HARNESS_REAL_BLUEZ=1 needs HARNESS_LOGIN as "user:password"');
    }

    return { user: value.slice(0, colon), password: value.slice(colon + 1) };
}

/** A variable the VM lane cannot do without, by name and meaning. */
function required(env: Readonly<Record<string, string | undefined>>, name: string, meaning: string): string {
    const value = env[name];
    if (!value) throw new Error(`HARNESS_REAL_BLUEZ=1 needs ${name}, ${meaning}`);

    return value;
}

/** The lane the environment names: HARNESS_REAL_BLUEZ unset is the container, `1` the VM, anything else a mistake. */
export function laneOf(env: Readonly<Record<string, string | undefined>>): Lane {
    const flag = env.HARNESS_REAL_BLUEZ;
    if (flag === undefined) return { real: false };

    if (flag !== "1") {
        throw new Error(`HARNESS_REAL_BLUEZ is ${JSON.stringify(flag)}: unset for the container lane, 1 for the VM`);
    }

    const capability = v.safeParse(
        PeerCapability,
        required(env, "HARNESS_PEER_CAPABILITY", "what the peer's agent answers"),
    );
    if (!capability.success) throw new Error(`HARNESS_PEER_CAPABILITY: ${v.summarize(capability.issues)}`);

    return {
        real: true,
        login: parseLogin(env.HARNESS_LOGIN),
        report: required(env, "HARNESS_REPORT", "the path of the run's JSON report"),
        server: required(env, "HARNESS_SERVER", "the ssh destination of the server"),
        peer: {
            address: required(env, "HARNESS_PEER_ADDRESS", "the peer controller's address"),
            capability: capability.output,
        },
    };
}

// Every failure the page shows passes through describeError: one sentence for the user, a tier that picks the
// alert's button, and the raw name and message behind "Show details".

import cockpit from "cockpit";

import { N_ } from "./decode/util";
import type { BluezErrorSuffix } from "./types";

const _ = cockpit.gettext;

const NOT_READY: ErrorEntry = [N_("Turn Bluetooth on first."), "try-again"];
const BLOCKED: ErrorEntry = [N_("Radio switched off by a hardware or software switch."), "fix-machine"];
const UNREACHABLE: ErrorEntry = [N_("This computer could not reach the device."), "fix-device"];
const ALREADY_CONNECTED: ErrorEntry = [N_("The device is already connected."), "nothing-to-do"];
const BUSY: ErrorEntry = [N_("Bluetooth is busy."), "try-again"];
const CANCELLED: ErrorEntry = [N_("The request was cancelled."), "nothing-to-do"];
const GONE: ErrorEntry = [N_("This item is no longer available."), "nothing-to-do"];
const NO_PERMISSION: ErrorEntry = [N_("You don't have permission for this action."), "admin-access"];
const NO_REPLY: ErrorEntry = [N_("The computer did not reply in time."), "try-again"];
const NOT_SUPPORTED: ErrorEntry = [N_("This device or adapter does not support this action."), "nothing-to-do"];
const BAD_SETTINGS: ErrorEntry = [N_("Bluetooth could not use these settings."), "report-bug"];
const NO_PROFILE: ErrorEntry = [N_("This device offers no service this system can connect to."), "fix-device"];
const SERVICES_UNREAD: ErrorEntry = [N_("This computer could not read the device's services."), "try-again"];
const UNKNOWN: ErrorEntry = [N_("Bluetooth could not complete this action."), "report-bug"];

// Every BlueZ suffix but Failed, which carries its reason in the message; the Record type keeps the list complete.
const BLUEZ_ERRORS: Readonly<Record<Exclude<BluezErrorSuffix, "Failed">, ErrorEntry>> = {
    AgentNotAvailable: [N_("No pairing agent is available on this computer."), "fix-machine"],
    AlreadyConnected: ALREADY_CONNECTED,
    AlreadyExists: [N_("This device is already paired."), "nothing-to-do"],
    AuthenticationCanceled: [N_("Pairing was cancelled."), "nothing-to-do"],
    AuthenticationFailed: [N_("The devices could not verify each other."), "fix-device"],
    AuthenticationRejected: [N_("The pairing request was rejected."), "fix-device"],
    AuthenticationTimeout: [N_("Pairing timed out."), "fix-device"],
    "BREDR.ProfileUnavailable": NO_PROFILE,
    Blocked: BLOCKED,
    Busy: BUSY,
    Canceled: CANCELLED,
    ConnectionAttemptFailed: UNREACHABLE,
    DoesNotExist: GONE,
    InProgress: [N_("This operation is already in progress."), "try-again"],
    InvalidArguments: BAD_SETTINGS,
    NoSuchAdapter: [N_("This adapter is no longer available."), "nothing-to-do"],
    NotAuthorized: [N_("You are not allowed to do that."), "admin-access"],
    NotAvailable: [N_("This operation is unavailable right now."), "try-again"],
    NotConnected: [N_("The device is disconnected."), "nothing-to-do"],
    NotPermitted: [N_("Bluetooth does not allow this action."), "fix-machine"],
    NotReady: NOT_READY,
    NotSupported: NOT_SUPPORTED,
    Rejected: [N_("The request was refused."), "fix-device"],
    Unsupported: NOT_SUPPORTED,
};

// Texts BlueZ puts in org.bluez.Error.Failed; the connection reasons are keyed after their br-/le-connection- prefix.
const FAILED_MESSAGES: ReadonlyMap<string, ErrorEntry> = new Map([
    ["Not Powered", NOT_READY],
    ["No discovery started", [N_("No scan was running."), "nothing-to-do"]],
    ["Not paired", [N_("This device is not paired."), "nothing-to-do"]],
    ["Connect failed", UNREACHABLE],
]);
const FAILED_REASONS: ReadonlyMap<string, ErrorEntry> = new Map([
    ["page-timeout", UNREACHABLE],
    ["timeout", UNREACHABLE],
    ["key-missing", [N_("The device no longer trusts this computer. Forget it here, then pair again."), "fix-device"]],
    ["refused", [N_("The device refused the connection."), "fix-device"]],
    ["aborted-by-remote", [N_("The device ended the connection."), "fix-device"]],
    ["abort-by-remote", [N_("The device ended the connection."), "fix-device"]],
    ["aborted-by-local", [N_("This computer ended the connection."), "try-again"]],
    ["abort-by-local", [N_("This computer ended the connection."), "try-again"]],
    ["sdp-search", SERVICES_UNREAD],
    ["gatt-browsing", SERVICES_UNREAD],
    ["profile-unavailable", NO_PROFILE],
    ["adapter-not-powered", NOT_READY],
    ["already-connected", ALREADY_CONNECTED],
    ["busy", BUSY],
    [
        "concurrent-connection-limit",
        [N_("This computer has reached its limit of Bluetooth connections."), "fix-machine"],
    ],
    ["canceled", CANCELLED],
    ["not-supported", NOT_SUPPORTED],
    ["invalid-argument", BAD_SETTINGS],
    ["invalid-arguments", BAD_SETTINGS],
]);
const CONNECTION_REASON_PREFIX = /^(?:br|le)-connection-/;

const BUS_ERRORS: ReadonlyMap<string, ErrorEntry> = new Map([
    ["AccessDenied", NO_PERMISSION],
    ["AuthFailed", NO_PERMISSION],
    ["InteractiveAuthorizationRequired", NO_PERMISSION],
    ["ServiceUnknown", [N_("The Bluetooth service is not installed or cannot be started."), "fix-machine"]],
    ["NameHasNoOwner", [N_("The Bluetooth service is not running."), "fix-machine"]],
    ["UnknownObject", [N_("The device disappeared before the request completed."), "nothing-to-do"]],
    ["UnknownMethod", [N_("The device disappeared before the request completed."), "nothing-to-do"]],
    ["UnknownInterface", [N_("This version of Bluetooth does not provide this action."), "nothing-to-do"]],
    ["UnknownProperty", [N_("This version of Bluetooth does not provide this setting."), "nothing-to-do"]],
    ["NotSupported", NOT_SUPPORTED],
    ["PropertyReadOnly", [N_("This setting is read-only."), "report-bug"]],
    ["InvalidArgs", BAD_SETTINGS],
    ["NoReply", NO_REPLY],
    ["Timeout", NO_REPLY],
    ["TimedOut", NO_REPLY],
    ["Disconnected", [N_("Connection to this computer was lost."), "try-again"]],
]);
const SYSTEMD_ERRORS: ReadonlyMap<string, ErrorEntry> = new Map([
    ["NoSuchUnit", [N_("This computer could not load the Bluetooth service."), "fix-machine"]],
    ["LoadFailed", [N_("This computer could not load the Bluetooth service."), "fix-machine"]],
    ["UnitMasked", [N_("The Bluetooth service is disabled by system policy."), "fix-machine"]],
]);
const NAMESPACES: readonly (readonly [prefix: string, table: ReadonlyMap<string, ErrorEntry>])[] = [
    ["org.bluez.Error.", new Map(Object.entries(BLUEZ_ERRORS))],
    ["org.freedesktop.DBus.Error.", BUS_ERRORS],
    ["org.freedesktop.systemd1.", SYSTEMD_ERRORS],
];
const COCKPIT_PROBLEMS: ReadonlyMap<string, ErrorEntry> = new Map([
    ["access-denied", NO_PERMISSION],
    ["not-found", GONE],
    ["disconnected", [N_("Connection to this computer was lost."), "try-again"]],
    ["timeout", NO_REPLY],
]);

/** What the user can do about a failure; the alert's button follows it. */
type RecoveryTier = "try-again" | "fix-device" | "admin-access" | "fix-machine" | "nothing-to-do" | "report-bug";

/** A failure as the page shows it. */
export interface ErrorDescription {
    readonly sentence: string;
    readonly tier: RecoveryTier;
    readonly detail: string;
}

/** The fields a Cockpit DBusError or BasicError carries; `name` is the D-Bus error, `problem` the Cockpit one. */
export interface ErrorFields {
    readonly name: string | null;
    readonly problem: string | null;
    readonly message: string;
}

type ErrorEntry = readonly [sentence: string, tier: RecoveryTier];

function stringOrNull(value: unknown): string | null {
    return typeof value === "string" ? value : null;
}

/** Read the name, problem and message out of whatever a Cockpit call rejected with. */
export function errorFields(ex: unknown): ErrorFields {
    if (typeof ex === "string") {
        return { name: null, problem: ex, message: cockpit.message(ex) };
    }

    if (typeof ex !== "object" || ex === null) {
        return { name: null, problem: null, message: String(ex) };
    }

    const fields = ex as Partial<Record<"name" | "problem" | "message", unknown>>;
    return {
        name: stringOrNull(fields.name),
        problem: stringOrNull(fields.problem),
        message: stringOrNull(fields.message) ?? "",
    };
}

function failedEntry(message: string): ErrorEntry {
    const exact = FAILED_MESSAGES.get(message);
    if (exact !== undefined) {
        return exact;
    }

    const reason = message.replace(CONNECTION_REASON_PREFIX, "");
    if (reason === message) {
        return UNKNOWN;
    }

    return FAILED_REASONS.get(reason) ?? UNKNOWN;
}

function lookup({ name, problem, message }: ErrorFields): ErrorEntry {
    if (name === null) {
        return (problem === null ? undefined : COCKPIT_PROBLEMS.get(problem)) ?? UNKNOWN;
    }

    if (name === "org.bluez.Error.Failed") {
        return failedEntry(message);
    }

    for (const [prefix, table] of NAMESPACES) {
        if (name.startsWith(prefix)) return table.get(name.slice(prefix.length)) ?? UNKNOWN;
    }

    return UNKNOWN;
}

/**
 * Describe a failure for the user.
 *
 * @param ex - whatever a Cockpit D-Bus call, file read or channel rejected with
 */
export function describeError(ex: unknown): ErrorDescription {
    const fields = errorFields(ex);
    const [sentence, tier] = lookup(fields);
    const label = fields.name ?? fields.problem ?? "";
    const detail = [label, fields.message].filter((part) => part !== "").join(": ");

    return { sentence: _(sentence), tier, detail };
}

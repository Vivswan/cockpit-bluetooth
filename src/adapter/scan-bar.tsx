// The page's own discovery intent: Scan and Stop, the countdown, and what the bar says when BlueZ scans without us.
// useScan subscribes to the page's scan store, which runs the reconciler in scan.ts against BlueZ for the page's
// life; ScanBar draws what the BlueZ store shows.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner/index.js";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex/index.js";
import cockpit from "cockpit";
import { useCallback, useSyncExternalStore } from "react";

import { N_ } from "../bluez/decode/util";
import type { ErrorDescription } from "../bluez/errors";
import type { Adapter1, ObjectPath } from "../bluez/types";
import { ErrorAlert } from "../ui/action-alert";
import { type AdapterScan, minutesAndSeconds, type ScanDisplay, type ScanEvent, scanDisplay } from "./scan";
import { pageScanStore } from "./scan-store";

// The Makefile's xgettext collects the strings passed to `_`.
const _ = cockpit.gettext;

// BlueZ answered every start ok, yet Discovering never followed: the intent ended without a last word to show
const NO_EFFECT = {
    sentence: N_("The scan did not start."),
    tier: "try-again",
    detail: N_("Bluetooth never reported scanning."),
} as const;

/** The failure the bar shows, with the way out of it. */
interface ScanError {
    readonly error: ErrorDescription;
    readonly retry: () => void;
    readonly dismiss: () => void;
}

/** The scan as the bar and the page see it; `display` is what the store shows plus our intent. */
export interface Scan {
    readonly display: ScanDisplay;
    readonly error: ScanError | null;
    readonly start: () => void;
    readonly stop: () => void;
}

/** The no-effect failure, its words translated where the bar shows them. */
function noEffect(): ErrorDescription {
    return { sentence: _(NO_EFFECT.sentence), tier: NO_EFFECT.tier, detail: _(NO_EFFECT.detail) };
}

/** The failure the bar shows for `entry`, if any: the last word BlueZ gave, or the no-effect failure for a start it answered ok and never followed. */
export function scanError(
    adapter: ObjectPath | null,
    entry: AdapterScan | undefined,
    display: ScanDisplay,
    scan: Pick<Scan, "start" | "stop">,
    dispatch: (event: ScanEvent) => void,
): ScanError | null {
    if (adapter === null || entry === undefined || entry.lastError === null) return null;
    if (display.kind === "starting") return null;
    // a stop on the wire hides the last word; the settling second after an ok stop hides only one that is not final
    if (display.kind === "stopping" && (entry.inFlight !== null || !entry.lastError.final)) return null;
    const { call, error } = entry.lastError;
    return {
        error: error ?? noEffect(),
        retry: call === "start" ? scan.start : scan.stop,
        dismiss: () => dispatch({ type: "dismiss", adapter }),
    };
}

/**
 * The page's discovery intent for the selected adapter, read from the page's scan store: the hook dispatches the
 * user's intent and renders what the store and the rendered BlueZ snapshot show. The store feeds itself from the
 * BlueZ store and lives on when this view unmounts, so a scan started before this view remounts is still ours; a
 * generation swap moves only the next start to a new client, and a BlueZ store that is no longer ready ends the scan.
 *
 * @param adapters - the rendered snapshot's adapters, for the selected adapter's Discovering and Powered
 * @param adapter - the selected adapter
 */
export function useScan(adapters: ReadonlyMap<ObjectPath, Adapter1>, adapter: ObjectPath | null): Scan {
    const store = pageScanStore();
    const { state } = useSyncExternalStore(store.subscribe, store.getSnapshot);

    const start = useCallback((): void => {
        if (adapter !== null) store.dispatch({ type: "desired-changed", adapter, desired: true, now: store.now() });
    }, [adapter, store]);
    const stop = useCallback((): void => {
        if (adapter !== null) store.dispatch({ type: "desired-changed", adapter, desired: false, now: store.now() });
    }, [adapter, store]);

    const entry = adapter === null ? undefined : state.entries.get(adapter);
    const record = adapter === null ? undefined : adapters.get(adapter);
    const seen = { discovering: record?.Discovering ?? false, powered: record?.Powered ?? false };
    const display = scanDisplay(entry, seen, store.now());
    return { display, error: scanError(adapter, entry, display, { start, stop }, store.dispatch), start, stop };
}

/** The word for a running scan with a spinner turning before it; the word carries the meaning, the spinner is decoration. */
function ScanningItem({ text }: { readonly text: string }): JSX.Element {
    return (
        <FlexItem className="scan-state">
            <Spinner size="sm" aria-hidden="true" />
            {text}
        </FlexItem>
    );
}

function ScanControls({ scan, powered }: { readonly scan: Scan; readonly powered: boolean }): JSX.Element {
    const { display } = scan;

    switch (display.kind) {
        case "idle":
        case "scanning":
            if (display.kind === "scanning" && display.ours && display.secondsLeft !== null) {
                return (
                    <>
                        <ScanningItem text={_("Scanning")} />
                        <FlexItem data-testid="scan-countdown">
                            {cockpit.format(_("$0 left"), minutesAndSeconds(display.secondsLeft))}
                        </FlexItem>
                        <FlexItem>
                            <Button variant="secondary" onClick={scan.stop} data-action="stop-scan">
                                {_("Stop scan")}
                            </Button>
                        </FlexItem>
                    </>
                );
            }
            return (
                <>
                    {display.kind === "scanning" && (
                        <ScanningItem text={display.ours ? _("Scanning") : _("Scanning, started by another program")} />
                    )}
                    <FlexItem>
                        <Button variant="secondary" onClick={scan.start} isDisabled={!powered} data-action="scan">
                            {_("Scan for devices")}
                        </Button>
                    </FlexItem>
                </>
            );
        case "starting":
            return (
                <FlexItem>
                    <Button variant="secondary" isLoading isDisabled>
                        {_("Starting scan...")}
                    </Button>
                </FlexItem>
            );
        case "stopping":
            return (
                <FlexItem>
                    <Button variant="secondary" isLoading isDisabled>
                        {_("Stopping scan...")}
                    </Button>
                </FlexItem>
            );
    }
}

/** The scan controls for the device list's header, with the last failure under them. */
export function ScanBar({ scan, powered }: { readonly scan: Scan; readonly powered: boolean }): JSX.Element {
    const { display } = scan;
    return (
        <>
            <Flex
                alignItems={{ default: "alignItemsCenter" }}
                data-testid="scan-bar"
                data-status={display.kind}
                {...(display.kind === "scanning" && { "data-ours": String(display.ours) })}
            >
                <ScanControls scan={scan} powered={powered} />
            </Flex>
            {scan.error !== null && (
                <ErrorAlert
                    error={scan.error.error}
                    label={_("Scan")}
                    // the store refuses a Scan while the adapter is off, so Try again follows the Scan button's gate
                    {...(powered && { onRetry: scan.error.retry })}
                    onDismiss={scan.error.dismiss}
                />
            )}
        </>
    );
}

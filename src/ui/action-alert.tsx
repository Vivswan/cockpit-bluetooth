// One control's last action, and the inline alert for its failure. The error's tier picks the button:
//   try-again                 -> Try again, when the caller can repeat the action
//   admin-access              -> Turn on administrative access, Cockpit's own switch
//   fix-machine, report-bug   -> View logs
//   fix-device, nothing-to-do -> none; the sentence says what to do
// Every alert keeps the raw name and message behind its expand toggle.

import {
    Alert,
    AlertActionCloseButton,
    AlertActionLink,
} from "@patternfly/react-core/dist/esm/components/Alert/index.js";
import cockpit from "cockpit";
import { useCallback, useState } from "react";
import { SuperuserButton } from "superuser-dialogs";

import { type ErrorDescription, describeError } from "../bluez/errors";
import { viewServiceLogs } from "../host/service";

const _ = cockpit.gettext;

/** How a finished action ended. */
type ActionOutcome = { readonly kind: "idle" } | { readonly kind: "failed"; readonly error: ErrorDescription };

type ActionState = ActionOutcome | { readonly kind: "busy" };

/**
 * A control's action: remember how the last run ended. The control disables itself while `state` is busy; `run`
 * serialises nothing on its own.
 */
export interface Action {
    readonly state: ActionState;

    /** Run `task`; resolves with how it ended, idle on success. */
    readonly run: (task: () => Promise<unknown>) => Promise<ActionOutcome>;

    readonly dismiss: () => void;
}

/** Action state for one control. */
export function useAction(): Action {
    const [state, setState] = useState<ActionState>({ kind: "idle" });

    const run = useCallback(async (task: () => Promise<unknown>): Promise<ActionOutcome> => {
        setState({ kind: "busy" });
        let outcome: ActionOutcome;
        try {
            await task();
            outcome = { kind: "idle" };
        } catch (ex) {
            outcome = { kind: "failed", error: describeError(ex) };
        }
        setState(outcome);

        return outcome;
    }, []);
    const dismiss = useCallback(() => setState({ kind: "idle" }), []);

    return { state, run, dismiss };
}

function actionLink(error: ErrorDescription, onRetry: (() => void) | undefined): JSX.Element | null {
    switch (error.tier) {
        case "try-again":
            if (onRetry === undefined) return null;
            return <AlertActionLink onClick={onRetry}>{_("Try again")}</AlertActionLink>;
        case "admin-access":
            return <SuperuserButton />;
        case "fix-machine":
        case "report-bug":
            return <AlertActionLink onClick={viewServiceLogs}>{_("View logs")}</AlertActionLink>;
        case "fix-device":
        case "nothing-to-do":
            return null;
    }
}

/**
 * The inline alert for one failure.
 *
 * @param label - what was attempted, named before the sentence ("Connect Desk keyboard")
 * @param onRetry - repeats the action; shown only for the try-again tier
 * @param onDismiss - closes the alert; without it the alert has no close button
 */
export function ErrorAlert({
    error,
    label,
    onRetry,
    onDismiss,
}: {
    readonly error: ErrorDescription;
    readonly label: string;
    readonly onRetry?: () => void;
    readonly onDismiss?: () => void;
}): JSX.Element {
    const link = actionLink(error, onRetry);

    return (
        <Alert
            isInline
            isExpandable
            variant={error.tier === "nothing-to-do" ? "info" : "danger"}
            title={cockpit.format(_("$0: $1"), label, error.sentence)}
            toggleAriaLabel={_("Show details")}
            {...(onDismiss !== undefined && { actionClose: <AlertActionCloseButton onClose={onDismiss} /> })}
            {...(link !== null && { actionLinks: link })}
            data-testid="action-alert"
        >
            <p className="pf-v6-u-font-family-monospace">{error.detail}</p>
        </Alert>
    );
}

/** The alert for an action's last failure; nothing while the action is idle or busy. */
export function ActionAlert({
    action,
    label,
    onRetry,
}: {
    readonly action: Action;
    readonly label: string;
    readonly onRetry?: () => void;
}): JSX.Element | null {
    if (action.state.kind !== "failed") {
        return null;
    }

    return (
        <ErrorAlert
            error={action.state.error}
            label={label}
            onDismiss={action.dismiss}
            {...(onRetry !== undefined && { onRetry })}
        />
    );
}

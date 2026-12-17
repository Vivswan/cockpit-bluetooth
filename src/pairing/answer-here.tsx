// The opt-in that makes this session bluetoothd's default agent, so incoming requests prompt here.
// The adapter settings area places it under Pairable.

import { FormHelperText } from "@patternfly/react-core/dist/esm/components/Form/index.js";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText/index.js";
import { Switch } from "@patternfly/react-core/dist/esm/components/Switch/index.js";
import cockpit from "cockpit";
import type { JSX } from "react";

import { usePairing } from "./pairing";

const _ = cockpit.gettext;
const SWITCH_ID = "pairing-answer-here";
const HELP_ID = "pairing-answer-here-help";

/** "Answer pairing requests here": on while this session holds the opt-in; disabled until the helper is ready. */
export function AnswerHereSwitch(): JSX.Element {
    const { answerHere, setAnswerHere, answerHereBusy, state } = usePairing();

    return (
        <>
            <Switch
                id={SWITCH_ID}
                data-testid="answer-here"
                label={_("Answer pairing requests here")}
                hasCheckIcon
                isChecked={answerHere}
                isDisabled={state !== "ready" || answerHereBusy}
                onChange={(_event, on) => setAnswerHere(on)}
                aria-describedby={HELP_ID}
            />
            <FormHelperText>
                <HelperText id={HELP_ID}>
                    <HelperTextItem>
                        {_(
                            "Requests from other devices then prompt in this browser instead of on the computer's desktop. Leaving or hiding this page turns it off.",
                        )}
                    </HelperTextItem>
                    {state === "unavailable" && (
                        <HelperTextItem variant="warning">
                            {_("The Bluetooth service is not running; the setting resumes when it is back.")}
                        </HelperTextItem>
                    )}
                </HelperText>
            </FormHelperText>
        </>
    );
}

// The way to Cockpit's journal for bluetooth.service: the card and the empty states share this link. An alert keeps
// PatternFly's AlertActionLink, the alert-action convention.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import cockpit from "cockpit";
import type { JSX } from "react";

import { viewServiceLogs } from "../host/service";

const _ = cockpit.gettext;

/** Cockpit's plain link button, the shape its empty states give a secondary action. */
export function ViewLogsLink(): JSX.Element {
    return (
        <Button variant="link" onClick={viewServiceLogs} data-action="view-logs">
            {_("View logs")}
        </Button>
    );
}

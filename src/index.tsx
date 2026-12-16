import "cockpit-dark-theme";
import "patternfly/patternfly-6-cockpit.scss";
import "./app.scss";

import cockpit from "cockpit";
import { WithDialogs } from "dialogs";
import { createRoot } from "react-dom/client";

import { App } from "./app";

document.addEventListener("DOMContentLoaded", () => {
    const container = document.getElementById("app");
    cockpit.assert(container, "index.html has no #app element");

    createRoot(container).render(
        <WithDialogs>
            <App />
        </WithDialogs>,
    );
});

// The Cockpit a page component sees under bun test: gettext and format as the page uses them, a bus that refuses its
// one read, and no user. bun's mock.module is per test file, so each file registers these through its own call.
import { format } from "./cockpit-format";
import { gettext } from "./gettext";

/** The `cockpit` module for a component test, as `mock.module("cockpit", cockpitModule)` installs it. */
export function cockpitModule() {
    return {
        default: {
            gettext,
            format,
            message: (problem: string) => problem,
            dbus: () => ({
                call: () => Promise.reject(new Error("no bus")),
                subscribe: () => undefined,
                addEventListener: () => undefined,
                close: () => undefined,
            }),
            user: () => Promise.resolve(null),
            addEventListener: () => undefined,
        },
    };
}

/** The `superuser` module for a component test: a proxy that never reconnects. */
export function superuserModule() {
    return { superuser: { addEventListener: () => undefined } };
}

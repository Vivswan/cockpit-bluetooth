// cockpit-ws --local-session serves one browser session per container start, so a spec's tests share one page in
// order. Each spec declares `test.describe.configure({ mode: "serial" })` itself: a failure then skips the rest of
// that spec, whose page may be left in any state (Playwright restarts the worker after a failure).
import { spawnSync } from "node:child_process";
import { type BrowserContext, type Page, test as base, expect } from "@playwright/test";

import { type SessionUser, parseSessionUser } from "../harness/container/session-user";

/** Calls into the fake BlueZ of the harness container: busctl on its system bus, against org.bluez. */
interface Mock {
    call(path: string, iface: string, method: string, signature: string, ...args: string[]): string;
}

/** The per-test fixtures: the fake BlueZ, and who the Cockpit session under test runs as. */
interface TestFixtures {
    mock: Mock;
    sessionUser: SessionUser;
}

interface WorkerFixtures {
    sharedContext: BrowserContext;
    sharedPage: Page;
}

/** The variables run.mts exports: the container engine it chose and the container this spec's fake BlueZ runs in. */
function harnessVariable(name: "HARNESS_ENGINE" | "HARNESS_CONTAINER"): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} is unset: bun run e2e starts the container and names it to the suite`);
    }

    return value;
}

function busctlCall(path: string, iface: string, method: string, signature: string, ...args: string[]): string {
    const container = harnessVariable("HARNESS_CONTAINER");
    const busctl = [
        "exec",
        container,
        "busctl",
        "--system",
        "call",
        "org.bluez",
        path,
        iface,
        method,
        signature,
        ...args,
    ];
    const result = spawnSync(harnessVariable("HARNESS_ENGINE"), busctl, { encoding: "utf8" });

    if (result.status !== 0) {
        throw new Error(`busctl call ${iface}.${method} on ${path} failed: ${result.stderr}`);
    }

    return result.stdout.trim();
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
    sharedContext: [
        async ({ browser }, use) => {
            const context = await browser.newContext();
            await use(context);
            await context.close();
        },
        { scope: "worker" },
    ],
    sharedPage: [
        async ({ sharedContext }, use) => {
            await use(await sharedContext.newPage());
        },
        { scope: "worker" },
    ],
    context: async ({ sharedContext }, use) => {
        await use(sharedContext);
    },
    page: async ({ sharedPage }, use) => {
        await use(sharedPage);
    },
    mock: async ({}, use) => {
        await use({ call: busctlCall });
    },
    sessionUser: async ({}, use) => {
        await use(parseSessionUser(process.env.HARNESS_USER));
    },
});

export { expect };

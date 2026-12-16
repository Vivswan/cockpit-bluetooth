// cockpit-ws --local-session serves one browser session per container start, so a spec's tests share one page in
// order. Each spec declares `test.describe.configure({ mode: "serial" })` itself: a failure then skips the rest of
// that spec, whose page may be left in any state (Playwright restarts the worker after a failure).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BrowserContext, type Page, test as base, expect } from "@playwright/test";

import { type SessionUser, parseSessionUser } from "../harness/container/session-user";

const BLUEZ_NAME = "org.bluez";
const SYSTEMD_NAME = "org.freedesktop.systemd1";
const BLUEZ_MOCK_IFACE = "org.bluez.Mock";

/** Calls into one fake on the harness container's system bus: busctl against its well-known name. */
interface Mock {
    call(path: string, iface: string, method: string, signature: string, ...args: string[]): string;
}

/** The fake BlueZ, which can also give up its bus name to show the page a stopped daemon, and take it back. */
interface BluezMock extends Mock {
    releaseName(): void;
    claimName(): void;
}

/** The adapter's rfkill switch as the page reads it from sysfs; `set` writes both bits as the kernel prints them. */
interface Rfkill {
    set(state: { readonly soft: boolean; readonly hard: boolean }): void;
    read(): { readonly soft: boolean; readonly hard: boolean };
}

/** The per-test fixtures: the two fakes, the rfkill switch, and who the Cockpit session under test runs as. */
interface TestFixtures {
    mock: BluezMock;
    systemd: Mock;
    rfkill: Rfkill;
    sessionUser: SessionUser;
}

interface WorkerFixtures {
    sharedContext: BrowserContext;
    sharedPage: Page;
}

/** The variables run.mts exports: the container engine it chose, this spec's container, and the rfkill switch's directory. */
function harnessVariable(name: "HARNESS_ENGINE" | "HARNESS_CONTAINER" | "HARNESS_RFKILL_SWITCH"): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} is unset: bun run e2e starts the container and names it to the suite`);
    }

    return value;
}

/** busctl on the container's system bus; `call` returns the trimmed reply, `emit` broadcasts a signal. */
function busctl(verb: "call" | "emit", ...args: string[]): string {
    const container = harnessVariable("HARNESS_CONTAINER");
    const command = ["exec", container, "busctl", "--system", verb, ...args];
    const result = spawnSync(harnessVariable("HARNESS_ENGINE"), command, { encoding: "utf8" });

    if (result.status !== 0) {
        throw new Error(`busctl ${verb} ${args.join(" ")} failed: ${result.stderr}`);
    }

    return result.stdout.trim();
}

function mockOf(destination: string): Mock {
    return {
        call: (path, iface, method, signature, ...args) =>
            busctl("call", destination, path, iface, method, signature, ...args),
    };
}

/** The BlueZ mock; the bus denies calls to it while it owns no name, so the way back is a signal it listens for. */
function bluezMock(): BluezMock {
    const mock = mockOf(BLUEZ_NAME);

    return {
        ...mock,
        releaseName: () => {
            mock.call("/", BLUEZ_MOCK_IFACE, "ReleaseName", "");
        },
        claimName: () => {
            busctl("emit", "/", BLUEZ_MOCK_IFACE, "ClaimName");
        },
    };
}

/** The switch files on the host side of the bind mount, which the container's root alone may write. */
function rfkillSwitch(): Rfkill {
    const entry = harnessVariable("HARNESS_RFKILL_SWITCH");
    const bit = (name: "soft" | "hard"): boolean => readFileSync(join(entry, name), "utf8").trim() === "1";

    return {
        set({ soft, hard }) {
            writeFileSync(join(entry, "soft"), soft ? "1\n" : "0\n");
            writeFileSync(join(entry, "hard"), hard ? "1\n" : "0\n");
        },
        read: () => ({ soft: bit("soft"), hard: bit("hard") }),
    };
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
        await use(bluezMock());
    },
    systemd: async ({}, use) => {
        await use(mockOf(SYSTEMD_NAME));
    },
    rfkill: async ({}, use) => {
        await use(rfkillSwitch());
    },
    sessionUser: async ({}, use) => {
        await use(parseSessionUser(process.env.HARNESS_USER));
    },
});

export { expect };

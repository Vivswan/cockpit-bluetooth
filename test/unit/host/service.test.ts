// What drifts silently: the members this module reads off Cockpit's service proxy, and what they hold for each unit
// condition, are facts about pkg/lib/service.js, so the proxy is the vendored one, driven through a stubbed systemd
// bus. service.js reports exists=false both for a rejected LoadUnit and for a not-found unit, and calls a masked,
// error or bad-setting unit merely stopped; the unit proxy's LoadState tells them apart.
import { describe, expect, mock, test } from "bun:test";
import { gettext } from "../gettext";

interface StubUnit {
    readonly LoadState: string;
    readonly ActiveState: string;
}

/** What the next LoadUnit answers: a rejection, or a unit proxy with these properties. */
let scenario: StubUnit | null = null;

const listeners = () => ({
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
});

function stubProxy(iface: string, path: string): Record<string, unknown> {
    const base = { ...listeners(), valid: true, wait: (ready?: () => void) => ready?.() };
    if (iface === "org.freedesktop.systemd1.Manager") {
        return {
            ...base,
            Subscribe: () => Promise.resolve(),
            LoadUnit: () => (scenario === null ? Promise.reject(new Error("no systemd")) : Promise.resolve(path)),
        };
    }
    return iface === "org.freedesktop.systemd1.Unit" ? { ...base, ...scenario, UnitFileState: "enabled" } : base;
}

// src/host/service imports Cockpit's hooks module for real, and that module asks cockpit for the user at load
mock.module("cockpit", () => ({
    default: {
        gettext,
        message: (problem: string) => problem,
        dbus: () => ({ proxy: stubProxy, call: () => Promise.resolve([]) }),
        event_target: (target: Record<string, unknown>) =>
            Object.assign(target, listeners(), { dispatchEvent: () => undefined }),
        jump: () => undefined,
        user: () => Promise.resolve(null),
    },
}));

const { proxy } = await import("service");
const { unitStatus } = await import("../../../src/host/service");
type UnitStatus = import("../../../src/host/service").UnitStatus;

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("unitStatus over the vendored service proxy", () => {
    test.each<[string, StubUnit | null, UnitStatus]>([
        ["LoadUnit rejected: no unit proxy at all", null, { kind: "unreachable" }],
        [
            "not-found unit, which service.js also calls exists=false",
            { LoadState: "not-found", ActiveState: "inactive" },
            { kind: "missing" },
        ],
        [
            "masked unit that service.js calls stopped",
            { LoadState: "masked", ActiveState: "inactive" },
            { kind: "masked" },
        ],
        [
            "unit file with an error that service.js calls stopped",
            { LoadState: "error", ActiveState: "inactive" },
            { kind: "broken" },
        ],
        ["bad-setting unit", { LoadState: "bad-setting", ActiveState: "inactive" }, { kind: "broken" }],
        ["loaded and running", { LoadState: "loaded", ActiveState: "active" }, { kind: "present", active: "running" }],
        [
            "loaded and going down",
            { LoadState: "loaded", ActiveState: "deactivating" },
            { kind: "present", active: "stopping" },
        ],
        [
            "loaded and stopped",
            { LoadState: "loaded", ActiveState: "inactive" },
            { kind: "present", active: "stopped" },
        ],
    ])("%s", async (_name, unit, expected) => {
        scenario = unit;
        const service = proxy("bluetooth.service") as unknown as Parameters<typeof unitStatus>[0];
        expect(unitStatus(service)).toEqual({ kind: "loading" });
        await settled();
        expect(unitStatus(service)).toEqual(expected);
    });
});

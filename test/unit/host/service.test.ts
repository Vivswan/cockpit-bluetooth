// What drifts silently: Cockpit's service.js folds a rejected LoadUnit and a not-found unit into exists=false, and
// reports a masked unit as a plain stopped one; the page must read the unit proxy and LoadState itself so the install
// offer appears only for a confirmed absence and Start is never offered for a unit systemd refuses to start.
import { describe, expect, mock, test } from "bun:test";

mock.module("cockpit", () => ({ default: {} }));
mock.module("hooks", () => ({ useObject: () => undefined }));
mock.module("service", () => ({ proxy: () => undefined }));

const { unitStatus } = await import("../../../src/host/service");

const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => undefined };

describe("unitStatus", () => {
  test.each([
    ["before systemd answered", { exists: null, state: null }, { kind: "loading" }],
    ["LoadUnit rejected: no unit proxy at all", { exists: false, state: null }, { kind: "unreachable" }],
    ["unit confirmed absent", { exists: false, state: undefined, unit: { LoadState: "not-found" } }, { kind: "missing" }],
    ["masked unit that service.js calls stopped", { exists: true, state: "stopped", unit: { LoadState: "masked" } }, { kind: "masked" }],
    ["unit file with an error that service.js calls stopped", { exists: true, state: "stopped", unit: { LoadState: "bad-setting" } }, { kind: "broken" }],
    ["loaded and running", { exists: true, state: "running", unit: { LoadState: "loaded" } }, { kind: "present", active: "running" }],
  ] as const)("%s", (_name, proxy, expected) => {
    expect(unitStatus({ ...listeners, start: () => Promise.resolve(), ...proxy })).toEqual(expected);
  });
});

// What drifts silently: a unit systemd could not read or load is not a running service, so it never gets the
// "reports running" offer; a unit on its way down is not stopped yet; the connection decides before the unit does.
import { expect, test } from "bun:test";

import type { UnitStatus } from "../../../src/host/service";
import { hostState, serviceOffer } from "../../../src/host/state";

const RUNNING: UnitStatus = { kind: "present", active: "running" };

test.each<[UnitStatus, ReturnType<typeof serviceOffer>]>([
    [{ kind: "loading" }, "checking"],
    [{ kind: "unreachable" }, "unreachable"],
    [{ kind: "broken" }, "broken"],
    [{ kind: "missing" }, "install"],
    [{ kind: "masked" }, "masked"],
    [{ kind: "present", active: "starting" }, "starting"],
    [{ kind: "present", active: "stopping" }, "stopping"],
    [RUNNING, "unanswering"],
    [{ kind: "present", active: "stopped" }, "start"],
    [{ kind: "present", active: "failed" }, "start"],
])("the offer for %j is %s", (unit, offer) => {
    expect(serviceOffer(unit)).toBe(offer);
});

test("the connection decides before the unit does; a running unit without an owner is the unanswering offer", () => {
    expect(hostState({ state: "opening" }, RUNNING, null)).toEqual({ kind: "loading" });
    expect(hostState({ state: "denied", error: "x" }, RUNNING, null)).toEqual({ kind: "denied", error: "x" });
    expect(hostState({ state: "no-owner" }, RUNNING, null)).toEqual({ kind: "no-service", offer: "unanswering" });
    expect(hostState({ state: "ready", owner: ":1.5" }, RUNNING, null)).toEqual({ kind: "no-adapter" });
});

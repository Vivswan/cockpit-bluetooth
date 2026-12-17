// Two ports the OS hands out for a developer session: distinct, out of the well-known range, and free again once the
// helper released them, so the session can bind them.
import { expect, test } from "bun:test";

import { freePorts } from "../../harness/ports";

test("two free ports: distinct, 1024 or above, and bindable once released", () => {
    const ports = freePorts();

    using first = Bun.listen({ hostname: "127.0.0.1", port: ports[0], socket: { data() {} } });
    using second = Bun.listen({ hostname: "127.0.0.1", port: ports[1], socket: { data() {} } });

    expect([new Set(ports).size, ports.every((port) => port >= 1024), [first.port, second.port]]).toEqual([2, true, [...ports]]);
});

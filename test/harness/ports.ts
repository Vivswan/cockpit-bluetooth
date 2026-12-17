// Ports the OS hands out for a developer session a spec starts beside the harness it runs under (test/e2e/dev.spec.ts
// starts one next to the e2e runner's container); harness code, since the VM lane's suite is test/ alone.

/**
 * Two ports free on the loopback now, for the session's Cockpit and its panel: each bound to port 0 and read, both
 * released on return, so they differ. Linux's default ephemeral range is 32768-60999, above the ports Chromium refuses
 * (the fetch standard's bad-port list ends at 10080). The moment between the release and the session's bind is open:
 * the dev script's preflight probes the panel port, and the engine refuses a taken Cockpit port when it publishes it.
 */
export function freePorts(): readonly [number, number] {
    using first = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    using second = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });

    return [first.port, second.port];
}

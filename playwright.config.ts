import { defineConfig } from "@playwright/test";

import { laneOf } from "./test/harness/nixos-vm/knobs";

// The VM lane (test/harness/nixos-vm) runs nixpkgs's full chromium, named by its channel, and writes each run's JSON
// report beside the list reporter's output.
const lane = laneOf(process.env);

export default defineConfig({
    testDir: "test/e2e",
    workers: 1,
    fullyParallel: false,
    reporter: lane.real ? [["list"], ["json", { outputFile: lane.report }]] : "list",
    expect: { timeout: 15_000 },
    use: {
        // BASE_URL points the suite at another Cockpit, such as a distro test VM; the harness container is the default.
        baseURL: process.env.BASE_URL ?? "http://127.0.0.1:9090",
        trace: "retain-on-failure",
    },
    projects: [{ name: "chromium", use: { browserName: "chromium", ...(lane.real ? { channel: "chromium" } : {}) } }],
});

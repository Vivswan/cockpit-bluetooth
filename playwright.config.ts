import { defineConfig } from "@playwright/test";

export default defineConfig({
    testDir: "test/e2e",
    workers: 1,
    fullyParallel: false,
    reporter: "list",
    expect: { timeout: 15_000 },
    use: {
        // BASE_URL points the suite at another Cockpit, such as a distro test VM; the harness container is the default.
        baseURL: process.env.BASE_URL ?? "http://127.0.0.1:9090",
        trace: "retain-on-failure",
    },
    projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});

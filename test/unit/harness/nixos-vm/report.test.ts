/// <reference types="bun" />
// Playwright's JSON report shape, as the table reads it: the counts come from stats, a describe is a suite nested
// under the file's suite, a test.skip reason is the description of a `skip` annotation, a failure's message spans
// lines, and an error outside any test (a spec that threw at collection) sits in errors beside an empty suite. A
// skipped test with no reason, a failed test with no message and a flaky test still get a line each. The adapter
// fixture's stats name more passes than its suites list, so the table is told from one recounted over the tests.
import { expect, test } from "bun:test";

import { renderSummary, type Run, type TestCase } from "../../../harness/nixos-vm/report";

const passed: TestCase = { status: "expected", annotations: [], results: [{ status: "passed" }] };
const skipped = (reason?: string): TestCase => ({
    status: "skipped",
    annotations: reason === undefined ? [] : [{ type: "skip", description: reason }],
    results: [{ status: "skipped" }],
});
const failed = (message?: string): TestCase => ({
    status: "unexpected",
    annotations: [],
    results: [{ status: "failed", ...(message === undefined ? {} : { error: { message } }) }],
});
const flaky: TestCase = {
    status: "flaky",
    annotations: [],
    results: [{ status: "failed", error: { message: "expect(row).toBeVisible()" } }, { status: "passed" }],
};

const RUNS: Run[] = [
    {
        name: "adapter",
        report: {
            stats: { expected: 3, skipped: 2, unexpected: 0, flaky: 0 },
            errors: [],
            suites: [
                {
                    title: "adapter.spec.ts",
                    specs: [
                        { title: "the card shows the adapter", tests: [passed] },
                        { title: "a refused power write", tests: [skipped("FailNext is the fake's")] },
                    ],
                    suites: [
                        {
                            title: "nobody owns org.bluez",
                            specs: [{ title: "the service is stopped", tests: [skipped()] }],
                        },
                    ],
                },
            ],
        },
    },
    {
        name: "pairing-NoInputNoOutput",
        report: {
            stats: { expected: 0, skipped: 0, unexpected: 2, flaky: 1 },
            errors: [],
            suites: [
                {
                    title: "pairing.spec.ts",
                    specs: [
                        {
                            title: "just works pairs without a prompt",
                            tests: [failed("Timed out 15000ms\n\nCall log")],
                        },
                        { title: "the row is gone", tests: [failed()] },
                        { title: "the peer shows up", tests: [flaky] },
                    ],
                },
            ],
        },
    },
    {
        name: "devices",
        report: {
            stats: { expected: 0, skipped: 0, unexpected: 0, flaky: 0 },
            errors: [{ message: "SyntaxError: Unexpected token\n    at devices.spec.ts:9" }],
            suites: [],
        },
    },
];

test("the counts come from stats, not the listed tests, with flaky and collection errors as failures; the lists carry each skip's reason and each failure's first line", () => {
    expect(renderSummary(RUNS)).toBe(
        [
            "| run | passed | skipped | failed |",
            "| --- | --- | --- | --- |",
            "| adapter | 3 | 2 | 0 |",
            "| pairing-NoInputNoOutput | 0 | 0 | 3 |",
            "| devices | 0 | 0 | 1 |",
            "",
            "Skipped:",
            "- adapter: a refused power write: FailNext is the fake's",
            "- adapter: nobody owns org.bluez > the service is stopped: (no reason given)",
            "",
            "Failed:",
            "- pairing-NoInputNoOutput: just works pairs without a prompt: Timed out 15000ms",
            "- pairing-NoInputNoOutput: the row is gone: (no error message)",
            "- pairing-NoInputNoOutput: the peer shows up: expect(row).toBeVisible()",
            "- devices: outside any test: SyntaxError: Unexpected token",
            "",
        ].join("\n"),
    );
});

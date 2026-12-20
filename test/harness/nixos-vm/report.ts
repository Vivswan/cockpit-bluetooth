#!/usr/bin/env bun
/// <reference types="bun" />
// The gate's per-spec table from Playwright's JSON reports, one per run: the counts per run from the report's own
// stats (a flaky test counts as failed, the suite has no retries), then every skipped test with the reason its
// test.skip(condition, reason) gave, and every failure with its first error line. A failure outside any test (an
// import that threw at collection) is in the report's errors, with an empty suite list, and counts as a failure.
// Playwright nests a describe as a suite under its file's suite, and a test.skip reason lands in a `skip`
// annotation; a skipped test without one shows as such rather than vanishing.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import * as v from "valibot";

// The schemas hold the part of a Playwright JSON report the gate validates.

const TestCaseSchema = v.object({
    status: v.picklist(["expected", "unexpected", "flaky", "skipped"]),
    annotations: v.array(v.object({ type: v.string(), description: v.optional(v.string()) })),
    results: v.array(
        v.object({ status: v.string(), error: v.optional(v.object({ message: v.optional(v.string()) })) }),
    ),
});
const SpecSchema = v.object({ title: v.string(), tests: v.array(TestCaseSchema) });

/** One test as Playwright's JSON reporter writes it: its overall status, annotations and per-attempt results. */
export type TestCase = v.InferOutput<typeof TestCaseSchema>;

interface Suite {
    readonly title: string;
    readonly specs: readonly v.InferOutput<typeof SpecSchema>[];
    readonly suites?: readonly Suite[] | undefined;
}

const SuiteSchema: v.GenericSchema<Suite> = v.object({
    title: v.string(),
    specs: v.array(SpecSchema),
    suites: v.optional(v.array(v.lazy(() => SuiteSchema))),
});

const ReportSchema = v.object({
    stats: v.object({ expected: v.number(), skipped: v.number(), unexpected: v.number(), flaky: v.number() }),
    errors: v.array(v.object({ message: v.optional(v.string()) })),
    suites: v.array(SuiteSchema),
});

/** One playwright run: its name heads its row. */
export interface Run {
    readonly name: string;
    readonly report: v.InferOutput<typeof ReportSchema>;
}

interface Row {
    readonly passed: number;
    readonly skipped: number;
    readonly failed: number;
    readonly skips: readonly string[];
    readonly failures: readonly string[];
}

const NO_REASON = "(no reason given)";

/** Every test under `suite` with its title path, describes joined by ` > `; the file's own suite title is left out. */
function* testsOf(suite: Suite, path: readonly string[]): Generator<readonly [string, TestCase]> {
    for (const spec of suite.specs) {
        for (const test of spec.tests) yield [[...path, spec.title].join(" > "), test];
    }
    for (const child of suite.suites ?? []) yield* testsOf(child, [...path, child.title]);
}

function firstLine(message: string | undefined): string {
    return message?.split("\n")[0] ?? "(no error message)";
}

function firstErrorLine(test: TestCase): string {
    return firstLine(test.results.map((result) => result.error?.message).find((text) => text !== undefined));
}

function countRun(run: Run): Row {
    const { stats, errors, suites } = run.report;
    const skips: string[] = [];
    const failures = errors.map((error) => `- ${run.name}: outside any test: ${firstLine(error.message)}`);
    for (const suite of suites) {
        for (const [title, test] of testsOf(suite, [])) {
            if (test.status === "skipped") {
                const reason = test.annotations.find((note) => note.type === "skip")?.description ?? NO_REASON;
                skips.push(`- ${run.name}: ${title}: ${reason}`);
                continue;
            }

            if (test.status !== "expected") failures.push(`- ${run.name}: ${title}: ${firstErrorLine(test)}`);
        }
    }

    return {
        passed: stats.expected,
        skipped: stats.skipped,
        failed: stats.unexpected + stats.flaky + errors.length,
        skips,
        failures,
    };
}

/** The Markdown table, then the skipped and the failed tests as lists; a section with nothing to list is left out. */
export function renderSummary(runs: readonly Run[]): string {
    const rows = runs.map((run) => [run.name, countRun(run)] as const);
    const lines = ["| run | passed | skipped | failed |", "| --- | --- | --- | --- |"];
    for (const [name, row] of rows) lines.push(`| ${name} | ${row.passed} | ${row.skipped} | ${row.failed} |`);

    const skips = rows.flatMap(([, row]) => row.skips);
    if (skips.length > 0) lines.push("", "Skipped:", ...skips);

    const failures = rows.flatMap(([, row]) => row.failures);
    if (failures.length > 0) lines.push("", "Failed:", ...failures);

    return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
    const files = process.argv.slice(2);
    if (files.length === 0) throw new Error("usage: report.ts <run.json>...: each run named after its file");

    const runs = files.map((file) => ({
        name: basename(file, ".json"),
        report: v.parse(ReportSchema, JSON.parse(readFileSync(file, "utf8"))),
    }));
    process.stdout.write(renderSummary(runs));
}

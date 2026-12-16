/// <reference types="bun" />
// The runner's report, read back from a child bun as the nightly's issue action reads it: one directory per failing
// property under the report root, each report with its heading, replay fence and error line. The child writes under
// this test's own scratch (FUZZ_REPORT_DIR), disposed whole, so nothing under the repository is written or swept.
import { existsSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { counterexampleLine, errorLine, failureReportPlugin, fuzz, renderFacts, reportDirectory, reportFailure } from "./fuzz";

const property = fuzz(import.meta.path);

const ROOT = join(import.meta.dir, "..", "..");
// the suite's filename budget (ext4's 255-byte name limit); a report's directory name is ASCII, so its characters are its bytes
const NAME_MAX = 255;
// 240 characters, representative of the suite's longest property names
const LONG_NAME = "a long property name, ".repeat(11).slice(0, -2);
// one line of printable ASCII, what the error line is whatever was thrown
const PRINTABLE_LINE = /^[\x20-\x7e]*$/;
// the test file a fabricated run names in its replay command
const FILE = "test/unit/probe.test.ts";
// the child spec's mirror path: its target is fuzz-probe, its replay command names it
const PROBE = join(ROOT, "test", "unit", "fuzz-probe.test.ts");
// the child's knobs: this process's SEED, replay paths and shard stay out; each child test adds its own report root
const PROBE_KNOBS = { SEED: "1", ITERATIONS: "5", FUZZ_PATH: "", FUZZ_REPLAY_PATH: "", FUZZ_SHARD: "" };
// the child's `throws null` report directory, the one both child tests read
const THROWS_NULL = "fuzz-probe-throws-null-3a05969d76ac65a448f6ec121471aa371e1f9199fe00a9b7ce659b56610dacc6";
// a real run's details, every field fast-check provides: a property over nat that returns false, under seed 1
const details = fc.check(fc.property(fc.nat(), () => false), { seed: 1, numRuns: 5 });
// the facts each field of the run feeds; a field outside this table feeds none, so poisoning it leaves the report whole
const READS: Record<string, readonly string[]> = {
    seed: ["replay", "seed"],
    counterexamplePath: ["replay", "path"],
    counterexample: ["replay", "counterexample"],
    errorInstance: ["error"],
    runConfiguration: ["replay"],
};
// every shape fast-check's anything offers, null prototypes and boxed values among them
const anything = fc.anything({
    withNullPrototype: true,
    withBoxedValues: true,
    withObjectString: true,
    withBigInt: true,
    withDate: true,
    withMap: true,
    withSet: true,
    withTypedArray: true,
    withSparseArray: true,
    withUnicodeString: true,
});
// a custom toString handing back a number, any value, a symbol or a throw: fast-check's stringify honours it uncoerced,
// String() coerces it or throws; drawn flat beside anything, so each shape has equal weight
const numberToString = fc.nat().map((n) => ({ toString: () => n }));
const valueToString = anything.map((value) => ({ toString: () => value }));
const symbolToString = fc.constant({ toString: () => Symbol("s") });
const throwingToString = fc.constant({
    toString: () => {
        throw new Error("toString");
    },
});
const thrown = fc.oneof(anything, numberToString, valueToString, symbolToString, throwingToString);
// a generated value with a throwing getter: fast-check's own stringify throws on it, so a report reads it unprintable
const poisoned = fc.anything().map((value) =>
    Object.defineProperty({ value }, "boom", {
        enumerable: true,
        get() {
            throw new Error("boom");
        },
    }),
);
// a thrown value String() cannot render: the error line reads it unprintable
const unprintable = {
    toString: () => {
        throw new Error("toString");
    },
};

// The child spec, four properties that fail in four ways, written into `dir`; fast-check resolves through the
// checkout's node_modules.
function writeProbeSpec(dir: string): string {
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    const spec = join(dir, "probe.test.ts");
    writeFileSync(
        spec,
        [
            `import fc from "fast-check";`,
            `import { fuzz } from ${JSON.stringify(join(ROOT, "test", "unit", "fuzz.ts"))};`,
            `const property = fuzz(${JSON.stringify(PROBE)});`,
            // a tab and a second line in the message: the report keeps the first line alone, the tab escaped
            `property("throws, with a second line", fc.nat(), () => { throw new Error("first line\\tof the message\\nsecond line"); });`,
            `property("returns false: no error thrown", fc.nat(), () => false);`,
            // fast-check hands a thrown null on as errorInstance null, the same as a failure that threw nothing
            `property("throws null", fc.nat(), () => { throw null; });`,
            `const poisoned = fc.anything().map((value) => Object.defineProperty({ value }, "boom", { enumerable: true, get() { throw new Error("boom"); } }));`,
            `property("throws, with a counterexample fast-check cannot render", poisoned, () => { throw new Error("failed"); });`,
        ].join("\n"),
    );

    return spec;
}

// A report file's lines; the counterexample's path is fast-check's shrink trail, so it reads as <path>
function probeLines(report: string): string[] {
    if (!existsSync(report)) return [`no report at ${report}`];

    return readFileSync(report, "utf8").replaceAll(/(FUZZ_PATH=|- path: )[0-9:]+/g, "$1<path>").split("\n");
}

// The child spec's report for one of its properties; fc.nat() shrinks to 0 under every seed
function probeReport(name: string, error: string, counterexample = "[0]"): string[] {
    return [
        `# fuzz-probe: ${name}`,
        "",
        "```sh",
        `SEED=1 ITERATIONS=5 FUZZ_PATH=<path> bun test test/unit/fuzz-probe.test.ts -t '^${name}$'`,
        "```",
        "",
        "- seed: 1",
        "- path: <path>",
        `- counterexample: ${counterexample}`,
        `- error: ${error}`,
        "",
    ];
}

// The real run's report for a property called `name`, read back from its file: the named facts unrenderable and the
// closing line that names them.
function reportWith(name: string, unrenderable: readonly string[]): string[] {
    const fact = (named: string, text: string): string => (unrenderable.includes(named) ? "(unrenderable)" : text);
    const lines = [
        `# t: ${name}`,
        "",
        "```sh",
        fact("replay", `SEED=1 ITERATIONS=5 FUZZ_PATH=${details.counterexamplePath} bun test ${FILE} -t '^${name}$'`),
        "```",
        "",
        `- seed: ${fact("seed", "1")}`,
        `- path: ${fact("path", String(details.counterexamplePath))}`,
        `- counterexample: ${fact("counterexample", "[0]")}`,
        `- error: ${fact("error", "Property failed by returning false")}`,
    ];
    if (unrenderable.length > 0) lines.push(`- report: ${unrenderable.join(", ")}`);
    lines.push("");

    return lines;
}

// Points the report root at `dir` for `run`, and puts the knob back as it was, unset included.
function underReportRoot(dir: string, run: () => void): void {
    const previous = process.env.FUZZ_REPORT_DIR;
    process.env.FUZZ_REPORT_DIR = dir;

    try {
        run();
    } finally {
        if (previous === undefined) {
            delete process.env.FUZZ_REPORT_DIR;
        } else {
            process.env.FUZZ_REPORT_DIR = previous;
        }
    }
}

test("failing properties of one file leave one report each, with its heading, replay fence and error line", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "fuzz-report-"));
    const spec = writeProbeSpec(scratch.path);
    // the reports land in the scratch (FUZZ_REPORT_DIR below), so the scratch's disposal is the whole cleanup
    const thrown = join(scratch.path, "fuzz-probe-throws-with-a-second-line-7d6f8982ab3ea81d1ddf78021e280ce9142fa67ff98c887885520c6ee17aa520", "report.md");
    const returned = join(scratch.path, "fuzz-probe-returns-false-no-error-thrown-688db3d8d3cf70c6229bd61d99b89119399b830c5d733ddcfdad590182608d4c", "report.md");
    const nothing = join(scratch.path, THROWS_NULL, "report.md");
    const unrendered = join(scratch.path, "fuzz-probe-throws-with-a-counterexample-fast-check-cannot-render-0d1cb9fe3702eed47fbd7654ce59ca7655a50efb602a9e6a793e3ddd692f36e5", "report.md");

    const knobs = { ...process.env, ...PROBE_KNOBS, FUZZ_REPORT_DIR: scratch.path };
    const run = Bun.spawnSync([process.execPath, "test", spec], { cwd: ROOT, env: knobs, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).not.toBe(0);
    expect(probeLines(thrown)).toEqual(probeReport("throws, with a second line", "first line\\u0009of the message"));
    expect(probeLines(returned)).toEqual(probeReport("returns false: no error thrown", "Property failed by returning false"));
    expect(probeLines(nothing)).toEqual(probeReport("throws null", "(no error value)"));
    expect(probeLines(unrendered)).toEqual(probeReport("throws, with a counterexample fast-check cannot render", "failed", "(unprintable counterexample)"));
});

// The nightly uploads `.fuzz-failures/` from its workspace root and never sets the knob, so that literal directory under
// the working directory is the default; the child runs in a scratch working directory with the knob unset.
test("with no FUZZ_REPORT_DIR the reports land under .fuzz-failures of the working directory", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "fuzz-default-"));
    const spec = writeProbeSpec(scratch.path);
    const report = join(scratch.path, ".fuzz-failures", THROWS_NULL, "report.md");
    const { FUZZ_REPORT_DIR: _dropped, ...environment } = process.env;
    const knobs = { ...environment, ...PROBE_KNOBS };

    const run = Bun.spawnSync([process.execPath, "test", spec], { cwd: scratch.path, env: knobs, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).not.toBe(0);
    expect(probeLines(report)).toEqual(probeReport("throws null", "(no error value)"));
});

// The whole path from fast-check's completion callback to the file: fast-check itself runs the plugin the registrar
// installs, for a property that throws a value String() cannot render over a counterexample stringify cannot render.
test("fast-check's own completion callback writes the report of a failure whose error and counterexample both refuse to render", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "fuzz-callback-"));
    const report = join(scratch.path, reportDirectory("t", "callback"), "report.md");

    underReportRoot(scratch.path, () => {
        const run = fc.check(
            fc.property(poisoned, () => {
                throw unprintable;
            }),
            { seed: 1, numRuns: 5, plugins: [failureReportPlugin("t", FILE, "callback")] },
        );

        expect(run.failed).toBe(true);
        expect(probeLines(report)).toEqual([
            "# t: callback",
            "",
            "```sh",
            `SEED=1 ITERATIONS=5 FUZZ_PATH=<path> bun test ${FILE} -t '^callback$'`,
            "```",
            "",
            "- seed: 1",
            "- path: <path>",
            "- counterexample: (unprintable counterexample)",
            "- error: (unprintable value)",
            "",
        ]);
    });
});

// Field coverage: a real run's every own field in turn given a throwing getter, the hook's entry driven directly, the
// file read back whole. A read of the run outside the facts table loses the file here.
test("the hook writes a run's report whichever of its fields throws, that field's facts unrenderable and named", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "fuzz-poison-"));
    const report = (name: string): string[] => {
        const path = join(scratch.path, reportDirectory("t", name), "report.md");

        return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [`no report at ${path}`];
    };
    const keys = Object.keys(details);

    underReportRoot(scratch.path, () => {
        reportFailure("t", FILE, "whole", details);
        const reports = keys.map((key) => {
            const poisonedRun: typeof details = Object.defineProperty({ ...details }, key, {
                get() {
                    throw new Error("poison");
                },
            });
            reportFailure("t", FILE, key, poisonedRun);

            return [key, report(key)];
        });

        expect(keys).toEqual(expect.arrayContaining(Object.keys(READS)));
        expect(report("whole")).toEqual(reportWith("whole", []));
        expect(reports).toEqual(keys.map((key) => [key, reportWith(key, READS[key] ?? [])]));
    });
});

// The guard takes a rendering that throws and one that is no string the same way.
test("the facts guard writes a throw and a non-string as unrenderable and names both", () => {
    const facts = [
        ["ok", () => "fine"],
        ["number", () => 7 as unknown as string],
        [
            "throws",
            () => {
                throw new Error("boom");
            },
        ],
    ] as const;

    expect(renderFacts(facts)).toEqual({ texts: ["fine", "(unrenderable)", "(unrenderable)"], failed: ["number", "throws"] });
});

// A directory name stays under NAME_MAX by the slug budget and the full name's digest; the suite's longest property
// names run to 242 characters. Names sharing a slug, by punctuation alone or as a hand-made pair that shares the first
// eight hex digits of its SHA-256 too, get distinct directories from the whole digest.
test("a report's directory fits NAME_MAX for a 240-character name and keeps same-slug names apart", () => {
    const directory = (name: string): string => reportDirectory("scripts-dev-container-shard4.10", name);
    const long = directory(LONG_NAME);
    const sameSlug = ["returns false: no error thrown", "returns false, no error thrown", "a b c, d-e/f-g/h: i: j/k", "a: b: c: d-e: f-g-h, i, j k"];

    expect(LONG_NAME).toHaveLength(240);
    expect(long).toBe("scripts-dev-container-shard4.10-a-long-property-name-a-long-property-name-a-long-property-na-8a6946109ba988ef923c9b34cde53168dd898168471b56b25b900ad753763201");
    expect(long.length).toBeLessThanOrEqual(NAME_MAX);
    expect(sameSlug.map(directory)).toEqual([
        "scripts-dev-container-shard4.10-returns-false-no-error-thrown-688db3d8d3cf70c6229bd61d99b89119399b830c5d733ddcfdad590182608d4c",
        "scripts-dev-container-shard4.10-returns-false-no-error-thrown-0d03058cf93c38ab46e303a604aec908d55fe5779796c29af17306f6cf630d50",
        "scripts-dev-container-shard4.10-a-b-c-d-e-f-g-h-i-j-k-96a8ae640471ea8ec5e28c55b11fb6a51e4179d3ba2cf7e1eceb63d83b94b938",
        "scripts-dev-container-shard4.10-a-b-c-d-e-f-g-h-i-j-k-96a8ae64f566bb42066b07e1309ccb2ce4ac7c0b8cfe4130467582ef3d9e422f",
    ]);
});

// Every reading is a string: a null-prototype object has no toString for String(), an Error's message may be null, a
// constructor name is used only when it is a string, and a custom toString is coerced by String() or refused.
test("the error line reads every hand-made shape: class names, plain text, the no-value and the unprintable readings", () => {
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const cases: [thrown: unknown, line: string][] = [
        [new Error(""), "Error"],
        [new RangeError(""), "RangeError"],
        [Object.assign(new Error("failure"), { message: null }), "Error"],
        [Object.assign(new Error(""), { constructor: { name: 5 } }), "(unprintable value)"],
        // a name whose string methods hand back no string: the guard is a string, so it reads unprintable
        [Object.assign(new Error(""), { constructor: { name: { split: () => [{ replace: () => Object.create(null) }] } } }), "(unprintable value)"],
        [Object.defineProperty(new Error("x"), "message", { get: () => { throw new Error("trap"); } }), "(unprintable value)"],
        ["plain text", "plain text"],
        ["first line\tof two\nsecond", "first line\\u0009of two"],
        [null, "(no error value)"],
        [undefined, "(no error value)"],
        [Object.create(null), "(unprintable value)"],
        [new Proxy({}, { get: () => { throw new Error("trap"); } }), "(unprintable value)"],
        [revoked, "(unprintable value)"],
        [{ toString: () => 7 }, "7"],
        [{ toString: () => ({}) }, "(unprintable value)"],
        [{ toString: () => Symbol("s") }, "(unprintable value)"],
        [unprintable, "(unprintable value)"],
    ];

    expect(cases.map(([value]) => errorLine(value))).toEqual(cases.map(([, line]) => line));
});

// fast-check's stringify honours a custom toString uncoerced and catches one that throws, so the line keeps its
// string contract itself.
test("the counterexample line reads every hand-made shape: fast-check's rendering, or unprintable when it is no string", () => {
    const cases: [value: unknown, line: string][] = [
        [[0], "[0]"],
        ["text", '"text"'],
        [{ toString: () => 7 }, "(unprintable counterexample)"],
        [{ toString: () => ({}) }, "(unprintable counterexample)"],
        [{ toString: () => Symbol("s") }, "(unprintable counterexample)"],
        [unprintable, "[object Object]"],
        [Object.defineProperty({ value: 1 }, "boom", { enumerable: true, get() { throw new Error("boom"); } }), "(unprintable counterexample)"],
    ];

    expect(cases.map(([value]) => counterexampleLine(value))).toEqual(cases.map(([, line]) => line));
});

// The hand cases are fixed shapes; the property draws the rest. The counterexample line is fast-check's own rendering,
// any string; the child run above pins its reading for a value that rendering refuses.
property("the error line of any value is one line of printable ASCII and its counterexample line a string, never a throw", thrown, (value) => {
    expect(errorLine(value)).toMatch(PRINTABLE_LINE);
    expect(typeof counterexampleLine(value)).toBe("string");
});

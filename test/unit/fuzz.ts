/// <reference types="bun" />
// Runs a fast-check property as a bun test under the nightly's knobs and leaves the replay recipe behind when it
// fails. An absent or empty variable leaves fast-check's own default.
//   SEED        fast-check's seed; absent, it draws one per property and the failure names it
//   ITERATIONS  numRuns; absent, fast-check's 100, which keeps `bun run check` quick on every push
//   FUZZ_PATH   fast-check's path to one counterexample, as a report's replay command sets it
//   FUZZ_REPLAY_PATH  the replay path of a model run's commands (fc.commands), which the test hands to the
//               arbitrary through `commandsKnobs()`; a report whose counterexample is a command sequence sets it
//   FUZZ_REPORT_DIR  the directory the reports go under, resolved against the working directory; absent, that
//               directory's .fuzz-failures, which the nightly uploads; a test points a child run at its scratch
// The report follows the contract of repo-platform's fuzz-issue action (its docs/modules/fuzzer.md): one directory per
// failure, named in the action's DIR_NAME alphabet, with the heading on line 1 of its report.md, the replay command in
// the first fence, then one fact per line. A property's name is its whole test name, so a property is declared at a
// file's top level, outside describe, and the replay's -t filter matches it exactly.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "bun:test";
import fc from "fast-check";

const ROOT = join(import.meta.dir, "..", "..");
// A sharded nightly merges every shard's and every attempt's artifacts into one directory. So a failure's directory
// and its heading carry the shard and the attempt the workflow passes (FUZZ_SHARD, "<shard>.<attempt>").
const SHARD = process.env.FUZZ_SHARD;
// The replay command passes the name to `bun test -t`, a regex, inside single quotes.
const PLAIN_NAME = /^[A-Za-z0-9 ,:/-]+$/;
// A failure's directory, `<target>-<slug>-<sha256>`, stays under NAME_MAX (255 bytes) with the longest shard suffix.
// The whole digest keeps any two names apart; a prefix of it is cheap to collide by hand.
const SLUG_LENGTH = 60;
// The error line's readings when nothing renders: a thrown null or undefined, or a value no step turns into a string.
const NO_ERROR_VALUE = "(no error value)";
const UNPRINTABLE = "(unprintable value)";
// The counterexample's reading when fast-check's own stringify throws on it, or hands back no string.
const UNPRINTABLE_COUNTEREXAMPLE = "(unprintable counterexample)";
// A fact's reading when its rendering throws or is no string; the closing report line then names the fact.
const UNRENDERABLE = "(unrenderable)";

// Declares a property as a bun test: `name` is the fact it pins; `predicate` fails it by throwing or returning false.
type PropertyTest = <T>(name: string, arbitrary: fc.Arbitrary<T>, predicate: (value: T) => void) => void;

// The same for a predicate that awaits (a model run over a driver): the same knobs, plugin and report.
type AsyncPropertyTest = <T>(name: string, arbitrary: fc.Arbitrary<T>, predicate: (value: T) => Promise<void>) => void;

type Knobs = Pick<fc.Parameters<unknown>, "seed" | "numRuns" | "path" | "endOnFailure">;

// A fact of the report: its name, and its rendering, which runs under the report's one guard.
type Fact = readonly [name: string, render: () => string];

// The facts rendered: their texts in table order, and the names of the facts that did not render.
type Rendered = { readonly texts: readonly string[]; readonly failed: readonly string[] };

function integerKnob(name: string, min: number): number | undefined {
    const text = process.env[name];

    if (text === undefined || text === "") {
        return undefined;
    }

    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < min) {
        throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(text)}`);
    }

    return value;
}

function nightlyKnobs(): Knobs {
    const knobs: Knobs = {};
    const seed = integerKnob("SEED", Number.MIN_SAFE_INTEGER);
    const iterations = integerKnob("ITERATIONS", 1);
    const path = process.env.FUZZ_PATH;

    if (seed !== undefined) knobs.seed = seed;
    if (iterations !== undefined) knobs.numRuns = iterations;

    if (path !== undefined && path !== "") {
        knobs.path = path;
        knobs.endOnFailure = true;
    }

    return knobs;
}

// The report root, read when a report is written, so a test points one call of the hook at its scratch. The default is
// the working directory's `.fuzz-failures`, the path the nightly uploads from its workspace root.
function reportRoot(): string {
    const dir = process.env.FUZZ_REPORT_DIR;

    return resolve(dir === undefined || dir === "" ? ".fuzz-failures" : dir);
}

// fast-check prints a command sequence with its replay path as a comment; a replay of fc.commands needs it beside the seed and the path.
const REPLAY_PATH = /\/\*replayPath="([^"]*)"\*\//;

// ITERATIONS rides along so the command repeats the run's whole recipe, the budget included.
function replayCommand<Ts>(file: string, name: string, details: fc.RunDetails<Ts>, counterexample: string): string {
    const knobs = [`SEED=${details.seed}`, `ITERATIONS=${details.runConfiguration.numRuns}`];
    if (details.counterexamplePath !== null) knobs.push(`FUZZ_PATH=${details.counterexamplePath}`);
    const replayPath = REPLAY_PATH.exec(counterexample);
    if (replayPath !== null) knobs.push(`FUZZ_REPLAY_PATH=${replayPath[1]}`);

    return `${knobs.join(" ")} bun test ${file} -t '^${name}$'`;
}

/**
 * The directory a failing property of `target` gets under the report root, one per failure as the fuzz-issue action
 * lists them: `<target>-<slug>-<sha256>`. The slug is the property's name with every run of characters other than
 * letters and digits as one dash, cut to SLUG_LENGTH characters, a dash left at the cut dropped. The digest is the
 * name's SHA-256 in hex, whole.
 */
export function reportDirectory(target: string, name: string): string {
    const slug = name.replace(/[^A-Za-z0-9]+/g, "-").slice(0, SLUG_LENGTH).replace(/-$/, "");
    const digest = createHash("sha256").update(name).digest("hex");

    return `${target}-${slug}-${digest}`;
}

/**
 * The `- error:` fact for the value fast-check's completion hook hands over: a string whatever that value is, so the
 * report is written for every failure fast-check hands to the hook. An Error's `message` and `constructor` are writable
 * and `String()` throws on a value with no `toString`, so every candidate text is checked to be a string, inside one guard.
 *
 * @returns `(no error value)` for null and undefined; an Error's message, or its class name when the message is empty;
 * else the value as `String()` renders it; the first line only, every character outside printable ASCII as a `\u`
 * escape of four hex digits; `(unprintable value)` when any step throws or yields no string
 */
export function errorLine(value: unknown): string {
    try {
        if (value === null || value === undefined) return NO_ERROR_VALUE;

        let text: unknown;
        if (value instanceof Error) {
            const { message } = value;
            text = typeof message === "string" && message !== "" ? message : value.constructor.name;
        } else {
            text = String(value);
        }
        if (typeof text !== "string") return UNPRINTABLE;

        const [first = ""] = text.split("\n");

        return first.replace(/[^\x20-\x7E]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    } catch {
        return UNPRINTABLE;
    }
}

/**
 * The `- counterexample:` fact: fast-check's own rendering of the value, as its failure report shows it. A generated
 * value with a throwing getter makes `fc.stringify` throw, and a custom `toString` comes back through it uncoerced, so
 * the fact reads `(unprintable counterexample)` unless the rendering is a string.
 */
export function counterexampleLine(value: unknown): string {
    let text: unknown;
    try {
        text = fc.stringify(value);
    } catch {
        return UNPRINTABLE_COUNTEREXAMPLE;
    }

    return typeof text === "string" ? text : UNPRINTABLE_COUNTEREXAMPLE;
}

/**
 * Every fact renders under one guard: a fact that throws or is not a string is written as `(unrenderable)`, and its
 * name is collected for the report's closing `- report:` line.
 *
 * @returns the facts' texts in order, and the names of the facts that did not render
 */
export function renderFacts(facts: readonly Fact[]): Rendered {
    const texts: string[] = [];
    const failed: string[] = [];

    for (const [name, render] of facts) {
        let text: unknown;
        try {
            text = render();
        } catch {
            text = undefined;
        }

        if (typeof text === "string") {
            texts.push(text);
        } else {
            texts.push(UNRENDERABLE);
            failed.push(name);
        }
    }

    return { texts, failed };
}

// The facts of a run's report, in the order the report lists them: the only reads of `details`, each inside its thunk.
function reportFacts<Ts>(file: string, name: string, details: fc.RunDetails<Ts>): Fact[] {
    return [
        ["replay", () => replayCommand(file, name, details, counterexampleLine(details.counterexample))],
        ["seed", () => String(details.seed)],
        ["path", () => String(details.counterexamplePath)],
        ["counterexample", () => counterexampleLine(details.counterexample)],
        ["error", () => errorLine(details.errorInstance)],
    ];
}

// The report's lines from its rendered facts: the heading, the replay fence, one fact per line, and when any fact did
// not render, a closing line naming them.
function reportLines(target: string, name: string, { texts, failed }: Rendered): string[] {
    const [replay, seed, path, counterexample, error] = texts;
    const lines = [
        `# ${target}: ${name}`,
        "",
        "```sh",
        replay,
        "```",
        "",
        `- seed: ${seed}`,
        `- path: ${path}`,
        `- counterexample: ${counterexample}`,
        `- error: ${error}`,
    ];
    if (failed.length > 0) lines.push(`- report: ${failed.join(", ")}`);

    return lines;
}

// Takes rendered lines and nothing else, so no read of a run sits between the rendering and the write.
function writeReport(path: string, lines: readonly string[]): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${lines.join("\n")}\n`);
}

/**
 * The completion hook's work for one failing property: the report file under the report root, from the run's facts
 * rendered under the one guard; `details` reaches the facts alone. Exported for the spec, which poisons a run's every
 * field in turn and reads the file back.
 */
export function reportFailure<Ts>(target: string, file: string, name: string, details: fc.RunDetails<Ts>): void {
    writeReport(join(reportRoot(), reportDirectory(target, name), "report.md"), reportLines(target, name, renderFacts(reportFacts(file, name, details))));
}

/**
 * The plugin the registrar installs on every property: fast-check's completion callback hands a failed run to
 * `reportFailure`, and nothing else happens there. Exported for the spec, which runs fast-check with it in-process.
 * fast-check runs the plugins' completion hooks first and throws its own report after, so the file is there when the test fails.
 */
export function failureReportPlugin(target: string, file: string, name: string): fc.UniversalPlugin {
    return () => ({
        onAllRunsComplete: (details) => {
            if (details.failed) reportFailure(target, file, name, details);
        },
    });
}

function plainName(name: string): void {
    if (!PLAIN_NAME.test(name)) {
        throw new Error(`a property name holds letters, digits, spaces and ,:/- only, got ${JSON.stringify(name)}`);
    }
}

/** The constraint a model run's `fc.commands` takes from the replay recipe: its replay path, when FUZZ_REPLAY_PATH names one. */
export function commandsKnobs(): { readonly replayPath?: string } {
    const replayPath = process.env.FUZZ_REPLAY_PATH;

    return replayPath === undefined || replayPath === "" ? {} : { replayPath };
}

/**
 * The property registrar for one mirror file under test/unit, with its async twin as `asyncProperty`.
 * A nested `fc.oneof` dilutes its inner shapes: draw alternatives flat, in one `fc.oneof`, or weight them, so each request kind has equal weight.
 *
 * @param testFile - the mirror file's `import.meta.path`; its stem, slashes as dashes, names the failure stream
 * @returns the registrar; each call declares one bun test
 * @throws {Error} the file is not a test/unit mirror file
 */
export function fuzz(testFile: string): PropertyTest & { readonly asyncProperty: AsyncPropertyTest } {
    const stem = relative(import.meta.dir, testFile);

    if (stem.startsWith("..") || !stem.endsWith(".test.ts")) {
        throw new Error(`fuzz() takes a test/unit/<path>.test.ts file, got ${testFile}`);
    }

    const file = relative(ROOT, testFile);
    const target = stem.slice(0, -".test.ts".length).replaceAll("/", "-") + (SHARD ? `-shard${SHARD}` : "");

    const property: PropertyTest = (name, arbitrary, predicate) => {
        plainName(name);

        test(name, () => {
            fc.assert(fc.property(arbitrary, predicate), {
                ...nightlyKnobs(),
                plugins: [failureReportPlugin(target, file, name)],
            });
        });
    };

    const asyncProperty: AsyncPropertyTest = (name, arbitrary, predicate) => {
        plainName(name);

        test(name, async () => {
            await fc.assert(fc.asyncProperty(arbitrary, predicate), {
                ...nightlyKnobs(),
                plugins: [failureReportPlugin(target, file, name)],
            });
        });
    };

    return Object.assign(property, { asyncProperty });
}

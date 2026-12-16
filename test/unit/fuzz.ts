/// <reference types="bun" />
// Runs a fast-check property as a bun test under the nightly's knobs and leaves the replay recipe behind when it
// fails. An absent or empty variable leaves fast-check's own default.
//   SEED        fast-check's seed; absent, it draws one per property and the failure names it
//   ITERATIONS  numRuns; absent, fast-check's 100, which keeps `bun run check` quick on every push
//   FUZZ_PATH   fast-check's path to one counterexample, as a report's replay command sets it
//   FUZZ_REPLAY_PATH  the replay path of a model run's commands (fc.commands), which the test hands to the
//               arbitrary through `commandsKnobs()`; a report whose counterexample is a command sequence sets it
// The report follows the contract of repo-platform's fuzz-issue action (its docs/modules/fuzzer.md): the heading on
// line 1, the replay command in the first fence, then one fact per line. A property's name is its whole test name, so
// a property is declared at a file's top level, outside describe, and the replay's -t filter matches it exactly.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "bun:test";
import fc from "fast-check";

const ROOT = join(import.meta.dir, "..", "..");
const FAILURES = join(ROOT, ".fuzz-failures");
// A sharded nightly merges every shard's and every attempt's artifacts into one directory. So a failure's directory
// and its heading carry the shard and the attempt the workflow passes (FUZZ_SHARD, "<shard>.<attempt>").
const SHARD = process.env.FUZZ_SHARD;
// The replay command passes the name to `bun test -t`, a regex, inside single quotes.
const PLAIN_NAME = /^[A-Za-z0-9 ,:/-]+$/;

// Declares a property as a bun test: `name` is the fact it pins; `predicate` fails it by throwing or returning false.
type PropertyTest = <T>(name: string, arbitrary: fc.Arbitrary<T>, predicate: (value: T) => void) => void;

// The same for a predicate that awaits (a model run over a driver): the same knobs, plugin and report.
type AsyncPropertyTest = <T>(name: string, arbitrary: fc.Arbitrary<T>, predicate: (value: T) => Promise<void>) => void;

type Knobs = Pick<fc.Parameters<unknown>, "seed" | "numRuns" | "path" | "endOnFailure">;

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

function writeReport<Ts>(target: string, file: string, name: string, details: fc.RunDetails<Ts>): void {
    const counterexample = fc.stringify(details.counterexample);
    const report = [
        `# ${target}: ${name}`,
        "",
        "```sh",
        replayCommand(file, name, details, counterexample),
        "```",
        "",
        `- seed: ${details.seed}`,
        `- path: ${details.counterexamplePath}`,
        `- counterexample: ${counterexample}`,
        "",
    ];

    mkdirSync(join(FAILURES, target), { recursive: true });
    writeFileSync(join(FAILURES, target, "report.md"), report.join("\n"));
}

// fast-check runs the plugins' completion hooks before its own report throws, so the file is there when the test fails.
function failureReport(target: string, file: string, name: string): fc.UniversalPlugin {
    return () => ({
        onAllRunsComplete: (details) => {
            if (details.failed) writeReport(target, file, name, details);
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
                plugins: [failureReport(target, file, name)],
            });
        });
    };

    const asyncProperty: AsyncPropertyTest = (name, arbitrary, predicate) => {
        plainName(name);

        test(name, async () => {
            await fc.assert(fc.asyncProperty(arbitrary, predicate), {
                ...nightlyKnobs(),
                plugins: [failureReport(target, file, name)],
            });
        });
    };

    return Object.assign(property, { asyncProperty });
}

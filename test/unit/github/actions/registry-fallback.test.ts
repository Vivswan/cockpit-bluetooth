/// <reference types="bun" />
// A CI job that pulls a public.ecr.aws image without the registry-fallback action has AWS as its only source, and one
// AWS refusal fails it, as on the night of issue #15.
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { ROOT } from "../../../harness/container/engine";

// the action's step, in the self-repository form every workflow spells it in
const FALLBACK = "$/.github/actions/registry-fallback";

// what pulls a mirrored image: the image named in a step, the e2e and package harness runs, make's deb and packages
const PULLS = [/public\.ecr\.aws\//, /\bbun run (e2e|test:packages)\b/, /\bmake\b.*\b(deb|packages)\b/];

interface Step {
    uses?: string;
    run?: string;
    env?: Record<string, unknown>;
}

interface Workflow {
    jobs?: Record<string, { steps?: Step[] }>;
}

/** Every job of the repository's workflows that runs steps of its own, named `<file>: <job>`, with its steps. */
async function jobs(): Promise<[string, Step[]][]> {
    const dir = join(ROOT, ".github", "workflows");
    const files = readdirSync(dir).filter((file) => /\.ya?ml$/.test(file));
    const found: [string, Step[]][] = [];

    for (const file of files) {
        const workflow = Bun.YAML.parse(await Bun.file(join(dir, file)).text()) as Workflow;

        for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
            if (job.steps === undefined) continue;
            found.push([`${file}: ${name}`, job.steps]);
        }
    }

    return found;
}

/** The index of the first step whose command or environment pulls a mirrored image, or -1 when none does. */
function firstPull(steps: Step[]): number {
    return steps.findIndex((step) => {
        // as the shell reads it: a backslash-newline joins two lines, and any run of spaces or tabs is one separator
        const command = (step.run ?? "").replace(/\\\n/g, " ").replace(/[ \t]+/g, " ");
        const text = `${command}\n${JSON.stringify(step.env ?? {})}`;

        return PULLS.some((pull) => pull.test(text));
    });
}

test("every job that pulls a public.ecr.aws image installs the registry fallback before its first pull", async () => {
    const pulling = (await jobs()).filter(([, steps]) => firstPull(steps) !== -1);
    const unguarded = pulling
        .filter(([, steps]) => {
            const fallback = steps.findIndex((step) => step.uses === FALLBACK);

            return fallback === -1 || fallback > firstPull(steps);
        })
        .map(([name]) => name);

    expect(pulling.length).toBeGreaterThan(0);
    expect(unguarded).toEqual([]);
});

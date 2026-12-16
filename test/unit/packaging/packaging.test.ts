/// <reference types="bun" />
// packaging.mk's CHECKOUT_ID and engine.ts's CHECKOUT_ID must hash the same string the same way, and make's labels must
// be the harness helper's: a build container then sits under this checkout's id and the make kind, apart from other
// checkouts and other kinds, and `make clean-containers` removes exactly this checkout's.
import { expect, test } from "bun:test";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CHECKOUT_ID, CHECKOUT_LABEL, labelArgs, ROOT, runLabels } from "../../harness/container/engine";

// read on its own with -f from a fixture directory, so make's CURDIR is the fixture and nothing else is parsed
const PACKAGING_MK = join(ROOT, "packaging", "packaging.mk");

/** make run in `dir` with `args`, under `path` as its PATH when given. */
function make(dir: string, args: readonly string[], path?: string): SpawnSyncReturns<string> {
    const env = path === undefined ? process.env : { ...process.env, PATH: path };

    return spawnSync("make", ["-C", dir, ...args], { encoding: "utf8", env });
}

test("make's id and labels are the harness helper's for this checkout, and clean-containers filters by its label and id", () => {
    const id = make(ROOT, ["-s", "print-checkout-id"]);
    const deb = make(ROOT, ["-n", "deb"]);
    const clean = make(ROOT, ["-n", "clean-containers"]);
    const run = runLabels({ kind: "make" });

    expect(id.status).toBe(0);
    expect(id.stdout.trim()).toBe(CHECKOUT_ID);
    expect(deb.status).toBe(0);
    const labels = labelArgs(run.labels).join(" ");
    const mount = `--volume '${ROOT.replaceAll("'", "'\\''")}':/src --workdir /src`;
    expect(deb.stdout).toContain(`${labels} ${mount} `);
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain(`rm --force --ignore --filter label=${CHECKOUT_LABEL}=${CHECKOUT_ID}\n`);
});

// The path reaches the hash through the shell, so the fixture's name holds the characters that end a quoted shell word;
// make's CURDIR is the physical path, so the expected hash takes it too.
test("the id hashes the checkout path whatever shell characters it holds", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "packaging-test-"));
    const checkout = join(scratch.path, `it's "a" $checkout`);
    mkdirSync(checkout);

    const id = make(checkout, ["-f", PACKAGING_MK, "-s", "print-checkout-id"]);

    expect(id.status).toBe(0);
    expect(id.stdout.trim()).toBe(createHash("sha256").update(realpathSync(checkout)).digest("hex").slice(0, 8));
});

// A PATH of make, sh and cut alone: the id must add no sha256sum need to a goal that labels no container (bun install's
// make among them), and the one that does fails naming what it missed.
test("without sha256sum on PATH, a goal with no container still expands its recipe and print-checkout-id fails naming it", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "packaging-test-"));
    const bin = join(scratch.path, "bin");
    mkdirSync(bin);
    for (const tool of ["make", "sh", "cut"]) {
        const found = Bun.which(tool);
        if (found === null) {
            throw new Error(`no ${tool} on PATH`);
        }
        symlinkSync(found, join(bin, tool));
    }

    const clean = make(scratch.path, ["-f", PACKAGING_MK, "-s", "-n", "clean-packaging"], bin);
    const id = make(scratch.path, ["-f", PACKAGING_MK, "-s", "print-checkout-id"], bin);

    expect(clean.status).toBe(0);
    expect(id.status).not.toBe(0);
    expect(id.stderr).toContain("sha256sum printed no checkout id");
});

/// <reference types="bun" />
// Guards the layout nothing else enforces. Without it, a unit test with no source behind it, an e2e spec named
// after no src/ folder, and a src/ subfolder past eight children would all pass CI silently.
// A unit test under test/unit/harness/ mirrors test/harness/, the test tooling; every other one mirrors src/.

import { expect, test } from "bun:test";
import { type Dirent, existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const SRC = join(ROOT, "src");
const UNIT = join(ROOT, "test", "unit");
const E2E = join(ROOT, "test", "e2e");
const HARNESS = join(ROOT, "test", "harness");
const HARNESS_PREFIX = "harness/";

// e2e specs that cover the whole page rather than one src/ folder
const WHOLE_PAGE_SPECS = new Set(["smoke", "a11y"]);

const MAX_CHILDREN = 8;
const SOURCE_EXTENSIONS = [".ts", ".tsx"];
// the harness has no components, so a .tsx there mirrors nothing
const HARNESS_EXTENSIONS = [".ts"];

/** Every entry under `dir`, recursively, that passes `keep`, as a path relative to `dir`, sorted. */
function entriesUnder(dir: string, keep: (entry: Dirent) => boolean): string[] {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(keep)
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
        .sort();
}

/** The names of the folders directly under src/. */
function sourceFolders(): Set<string> {
    const folders = readdirSync(SRC, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    return new Set(folders.map((entry) => entry.name));
}

function hasSource(stem: string): boolean {
    const mirrorsHarness = stem.startsWith(HARNESS_PREFIX);
    const root = mirrorsHarness ? HARNESS : SRC;
    const path = mirrorsHarness ? stem.slice(HARNESS_PREFIX.length) : stem;
    const extensions = mirrorsHarness ? HARNESS_EXTENSIONS : SOURCE_EXTENSIONS;
    return extensions.some((extension) => existsSync(join(root, `${path}${extension}`)));
}

test("every test/unit/<path>.test.ts mirrors src/<path>.ts or .tsx; test/unit/harness/<path>.test.ts mirrors test/harness/<path>.ts", () => {
    const orphans = entriesUnder(UNIT, (entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
        .map((file) => file.slice(0, -".test.ts".length))
        .filter((stem) => stem !== "tree" && !hasSource(stem));

    expect(orphans).toEqual([]);
});

// run.mts runs the specs directly under test/e2e, so a spec in a subfolder would never run: it is a stray too.
test("every test/e2e/<name>.spec.ts sits directly under test/e2e and is a src/ folder, smoke, or a11y", () => {
    const folders = sourceFolders();
    const strays = entriesUnder(E2E, (entry) => entry.isFile() && entry.name.endsWith(".spec.ts"))
        .map((file) => file.slice(0, -".spec.ts".length))
        .filter((name) => !WHOLE_PAGE_SPECS.has(name) && !folders.has(name));

    expect(strays).toEqual([]);
});

test(`no folder under src/ has more than ${MAX_CHILDREN} children`, () => {
    const wide = entriesUnder(SRC, (entry) => entry.isDirectory())
        .map((folder) => ({ folder, children: readdirSync(join(SRC, folder)).length }))
        .filter(({ children }) => children > MAX_CHILDREN);

    expect(wide).toEqual([]);
});

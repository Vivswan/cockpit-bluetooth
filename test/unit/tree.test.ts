/// <reference types="bun" />
// Guards the layout nothing else enforces. Without it, a unit test with no source behind it, an e2e spec named
// after no src/ folder, and a src/ subfolder past eight children would all pass CI silently.
// A unit test under test/unit/harness/ mirrors test/harness/, the test tooling; every other one mirrors src/.

import { expect, test } from "bun:test";
import { type Dirent, existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

// e2e specs that cover the whole page rather than one src/ folder
const WHOLE_PAGE_SPECS = new Set(["smoke", "a11y"]);
// What a pytest, ruff or uv run leaves in the tree and git ignores. Counted, it fails the cap and the mirror for
// whoever ran the tool last (src/pairing/__pycache__ did). The pre-commit hook checks a scratch copy that is no git
// repository, so the names are listed here rather than asked of git.
const IGNORED = new Set(["__pycache__", ".pytest_cache", ".hypothesis", ".ruff_cache", ".venv"]);

const MAX_CHILDREN = 8;
const SOURCE_EXTENSIONS = [".ts", ".tsx"];
// the harness has no components, so a .tsx there mirrors nothing
const HARNESS_EXTENSIONS = [".ts"];

function ignored(path: string): boolean {
    return path.split(sep).some((segment) => IGNORED.has(segment));
}

/** Every entry under `dir`, recursively, that passes `keep`, as a path relative to `dir`, sorted; ignored names and what is under them stay out. */
function entriesUnder(dir: string, keep: (entry: Dirent) => boolean): string[] {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(keep)
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
        .filter((path) => !ignored(path))
        .sort();
}

/** The names of the folders directly under src/. */
function sourceFolders(): Set<string> {
    const folders = readdirSync(join(ROOT, "src"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
    return new Set(folders.map((entry) => entry.name));
}

/** The source a unit test's stem mirrors: test/harness/ under harness/, src/ otherwise. */
function hasSource(root: string, stem: string): boolean {
    if (stem.startsWith("harness/")) {
        return HARNESS_EXTENSIONS.some((extension) => existsSync(join(root, "test", `${stem}${extension}`)));
    }

    return SOURCE_EXTENSIONS.some((extension) => existsSync(join(root, "src", `${stem}${extension}`)));
}

/** The unit tests under `root` with no source behind them. */
function orphanTests(root: string): string[] {
    return entriesUnder(join(root, "test", "unit"), (entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
        .map((file) => file.slice(0, -".test.ts".length))
        .filter((stem) => stem !== "tree" && !hasSource(root, stem));
}

/** The folders under `root`'s src/ with more than MAX_CHILDREN children, ignored names not counted. */
function wideFolders(root: string): { folder: string; children: number }[] {
    const src = join(root, "src");
    return entriesUnder(src, (entry) => entry.isDirectory())
        .map((folder) => ({ folder, children: readdirSync(join(src, folder)).filter((name) => !IGNORED.has(name)).length }))
        .filter(({ children }) => children > MAX_CHILDREN);
}

test("every test/unit/<path>.test.ts mirrors src/<path>.ts or .tsx; test/unit/harness/<path>.test.ts mirrors test/harness/<path>.ts", () => {
    expect(orphanTests(ROOT)).toEqual([]);
});

// run.mts runs the specs directly under test/e2e, so a spec in a subfolder would never run: it is a stray too.
test("every test/e2e/<name>.spec.ts sits directly under test/e2e and is a src/ folder, smoke, or a11y", () => {
    const folders = sourceFolders();
    const strays = entriesUnder(join(ROOT, "test", "e2e"), (entry) => entry.isFile() && entry.name.endsWith(".spec.ts"))
        .map((file) => file.slice(0, -".spec.ts".length))
        .filter((name) => !WHOLE_PAGE_SPECS.has(name) && !folders.has(name));

    expect(strays).toEqual([]);
});

test(`no folder under src/ has more than ${MAX_CHILDREN} children`, () => {
    expect(wideFolders(ROOT)).toEqual([]);
});

// The planted tree: src/wide has MAX_CHILDREN + 1 ordinary children and a __pycache__; test/unit has an ordinary
// orphan and one under __pycache__. The guards report the ordinary ones and only those.
test("a __pycache__ a pytest run leaves behind is no child of its folder and mirrors no test", () => {
    using copy = mkdtempDisposableSync(join(tmpdir(), "tree-test-"));
    const folder = join(copy.path, "src", "wide");
    const unit = join(copy.path, "test", "unit");
    mkdirSync(join(folder, "__pycache__"), { recursive: true });
    mkdirSync(join(unit, "__pycache__"), { recursive: true });
    for (let n = 0; n <= MAX_CHILDREN; n += 1) {
        writeFileSync(join(folder, `part${n}.ts`), "");
    }
    writeFileSync(join(folder, "__pycache__", "part0.cpython-313.pyc"), "");
    writeFileSync(join(unit, "stray.test.ts"), "");
    writeFileSync(join(unit, "__pycache__", "stray.test.ts"), "");

    expect(wideFolders(copy.path)).toEqual([{ folder: "wide", children: MAX_CHILDREN + 1 }]);
    expect(orphanTests(copy.path)).toEqual(["stray"]);
});

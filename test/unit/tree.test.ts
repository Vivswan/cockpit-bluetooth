/// <reference types="bun" />
// Guards the layout nothing else enforces. Without it, a unit test with no source behind it, an e2e spec named
// after no src/ folder, and a src/ subfolder past eight children would all pass CI silently.
// A unit test under test/unit/harness/ mirrors test/harness/, the test tooling; one under test/unit/scripts/ mirrors
// scripts/, the developer tooling; one under test/unit/packaging/ mirrors packaging/, the make fragments; one under
// test/unit/github/ mirrors .github/, the workflows and actions; every other one mirrors src/.

import { expect, test } from "bun:test";
import { type Dirent, existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..", "..");

// e2e specs that cover the whole page rather than one src/ folder; dev drives the whole page through the developer session's panel (scripts/dev.mts), which no src/ folder owns
const WHOLE_PAGE_SPECS = new Set(["smoke", "a11y", "gallery", "dev"]);
// What a pytest, ruff or uv run leaves in the tree and git ignores. Counted, it fails the cap and the mirror for
// whoever ran the tool last (src/pairing/__pycache__ did). The pre-commit hook checks a scratch copy that is no git
// repository, so the names are listed here rather than asked of git.
const IGNORED = new Set(["__pycache__", ".pytest_cache", ".hypothesis", ".ruff_cache", ".venv"]);

const MAX_CHILDREN = 8;
const SOURCE_EXTENSIONS = [".ts", ".tsx"];
// the harness has no components, so a .tsx there mirrors nothing
const HARNESS_EXTENSIONS = [".ts"];
const SCRIPT_EXTENSIONS = [".ts", ".mts"];
const PACKAGING_EXTENSIONS = [".mk"];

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

/** The names of the folders directly under `root`'s src/, ignored names left out. */
function sourceFolders(root: string): Set<string> {
    const folders = readdirSync(join(root, "src"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
    return new Set(folders.map((entry) => entry.name).filter((name) => !IGNORED.has(name)));
}

/** The source a unit test's stem mirrors: test/harness/ under harness/, scripts/ under scripts/, packaging/ under packaging/, .github/ under github/, src/ otherwise. */
function hasSource(root: string, stem: string): boolean {
    if (stem.startsWith("harness/")) {
        return HARNESS_EXTENSIONS.some((extension) => existsSync(join(root, "test", `${stem}${extension}`)));
    }

    if (stem.startsWith("packaging/")) {
        return PACKAGING_EXTENSIONS.some((extension) => existsSync(join(root, `${stem}${extension}`)));
    }

    if (stem.startsWith("github/")) {
        // a workflow is a .yml file, an action a folder around its action.yml
        return [".yml", "/action.yml"].some((suffix) => existsSync(join(root, `.${stem}${suffix}`)));
    }

    if (stem.startsWith("scripts/")) {
        return SCRIPT_EXTENSIONS.some((extension) => existsSync(join(root, `${stem}${extension}`)));
    }

    return SOURCE_EXTENSIONS.some((extension) => existsSync(join(root, "src", `${stem}${extension}`)));
}

/** The unit tests under `root` with no source behind them. */
function orphanTests(root: string): string[] {
    return entriesUnder(join(root, "test", "unit"), (entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
        .map((file) => file.slice(0, -".test.ts".length))
        // the unit tree's own infrastructure, the tree guard and the fuzz runner, mirrors no source
        .filter((stem) => stem !== "tree" && stem !== "fuzz" && !hasSource(root, stem));
}

/** The e2e specs under `root` named after no src/ folder and not whole-page. */
function straySpecs(root: string): string[] {
    const folders = sourceFolders(root);
    return entriesUnder(join(root, "test", "e2e"), (entry) => entry.isFile() && entry.name.endsWith(".spec.ts"))
        .map((file) => file.slice(0, -".spec.ts".length))
        .filter((name) => !WHOLE_PAGE_SPECS.has(name) && !folders.has(name));
}

/** The folders under `root`'s src/ with more than MAX_CHILDREN children, ignored names not counted. */
function wideFolders(root: string): { folder: string; children: number }[] {
    const src = join(root, "src");
    return entriesUnder(src, (entry) => entry.isDirectory())
        .map((folder) => ({ folder, children: readdirSync(join(src, folder)).filter((name) => !IGNORED.has(name)).length }))
        .filter(({ children }) => children > MAX_CHILDREN);
}

test("every test/unit/<path>.test.ts mirrors src/<path>.ts or .tsx; harness/ mirrors test/harness/, scripts/ mirrors scripts/, packaging/ mirrors packaging/, github/ mirrors .github/", () => {
    expect(orphanTests(ROOT)).toEqual([]);
});

/** The relative imports of the files directly under test/e2e that resolve outside test/, as `<file>: <specifier>`; TypeScript's own scanner reads the imports, every form of them. */
function e2eImportsOutsideTest(root: string): string[] {
    const e2e = join(root, "test", "e2e");
    const outside: string[] = [];
    for (const file of readdirSync(e2e).filter((name) => name.endsWith(".ts"))) {
        for (const { fileName } of ts.preProcessFile(readFileSync(join(e2e, file), "utf8"), true, false).importedFiles) {
            if (fileName.startsWith(".") && !resolve(e2e, fileName).startsWith(join(root, "test") + sep)) {
                outside.push(`${file}: ${fileName}`);
            }
        }
    }

    return outside;
}

// The VM lane's suite is test/ with package.json, playwright.config.ts and tsconfig.json (test/harness/nixos-vm/test.nix),
// so a spec importing from anywhere else fails at collection there, before any skip of its own runs.
test("every relative import of a file under test/e2e resolves inside test/, the VM lane's whole suite", () => {
    expect(e2eImportsOutsideTest(ROOT)).toEqual([]);
});

// run.mts runs the specs directly under test/e2e, so a spec in a subfolder would never run: it is a stray too.
test("every test/e2e/<name>.spec.ts sits directly under test/e2e and is a src/ folder or a whole-page spec", () => {
    expect(straySpecs(ROOT)).toEqual([]);
});

test(`no folder under src/ has more than ${MAX_CHILDREN} children`, () => {
    expect(wideFolders(ROOT)).toEqual([]);
});

// A generated cache directory is no source folder and no test: counted, it would widen a folder, mirror a stray
// test, or legitimize an e2e spec named after it. The ordinary offenders planted beside it stay reported.
test("a __pycache__ a pytest run leaves behind is no child, no test and no source folder", () => {
    using copy = mkdtempDisposableSync(join(tmpdir(), "tree-test-"));
    const folder = join(copy.path, "src", "wide");
    const unit = join(copy.path, "test", "unit");
    const e2e = join(copy.path, "test", "e2e");
    mkdirSync(join(folder, "__pycache__"), { recursive: true });
    mkdirSync(join(copy.path, "src", "__pycache__"), { recursive: true });
    mkdirSync(join(unit, "__pycache__"), { recursive: true });
    mkdirSync(e2e, { recursive: true });
    for (let n = 0; n <= MAX_CHILDREN; n += 1) {
        writeFileSync(join(folder, `part${n}.ts`), "");
    }
    writeFileSync(join(folder, "__pycache__", "part0.cpython-313.pyc"), "");
    writeFileSync(join(copy.path, "src", "__pycache__", "one.pyc"), "");
    writeFileSync(join(unit, "stray.test.ts"), "");
    writeFileSync(join(unit, "__pycache__", "stray.test.ts"), "");
    writeFileSync(join(e2e, "wide.spec.ts"), "");
    writeFileSync(join(e2e, "__pycache__.spec.ts"), "");

    expect(wideFolders(copy.path)).toEqual([{ folder: "wide", children: MAX_CHILDREN + 1 }]);
    expect(orphanTests(copy.path)).toEqual(["stray"]);
    expect(straySpecs(copy.path)).toEqual(["__pycache__"]);
});

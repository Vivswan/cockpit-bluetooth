import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

// Cockpit's page.scss carries PatternFly's base alone, so a pf-v6-u-* class the page writes styles nothing until
// app.scss loads its utility family. The page's six uses rendered without spacing, colour or monospace once; this
// pins every used class to a loaded utility stylesheet.
// app.scss also overrides a PatternFly component class, and PatternFly renames those between majors: a selector
// naming a class no stylesheet defines styles nothing, silently. The second test pins each one to PatternFly's
// component stylesheet, the one sheet that defines every component class.
const ROOT = join(import.meta.dir, "..", "..");
const PATTERNFLY = join(ROOT, "node_modules", "@patternfly", "patternfly");
const UTILITIES = join(PATTERNFLY, "utilities");
const COMPONENTS_SHEET = join(PATTERNFLY, "components", "_index.css");

// The spinner panels' captions start with one of these verbs and end in "...".
const CAPTION_VERBS = ["Checking", "Loading", "Starting", "Stopping"];

// The two host titles outside the visual pass keep their sentence shape.
const SENTENCE_TITLES = new Set(["Connection to this computer was lost.", "You don't have permission to manage Bluetooth."]);

// The distinct titles the EmptyStatePanel reader takes from src/app.tsx; a new panel updates it.
const PANEL_TITLES = 10;

// The distinct titles the unavailable() reader takes from src/app.tsx; a new unavailable state updates it.
const UNAVAILABLE_TITLES = 3;

/** Whether `css` has a rule for the class `name` itself, not for one that starts with it. */
function defines(css: string, name: string): boolean {
    return new RegExp(`\\.${name}(?![\\w-])`).test(css);
}

function utilityClassesUsed(): string[] {
    const used = new Set<string>();
    for (const file of new Bun.Glob("**/*.tsx").scanSync({ cwd: join(ROOT, "src"), absolute: true })) {
        for (const match of readFileSync(file, "utf8").matchAll(/\bpf-v6-u-[a-z0-9-]+/g)) used.add(match[0]);
    }
    return [...used].sort();
}

function utilityStylesheetsLoaded(): string[] {
    const scss = readFileSync(join(ROOT, "src", "app.scss"), "utf8");
    return [...scss.matchAll(/@use "@patternfly\/patternfly\/utilities\/([A-Za-z]+)\/([a-z]+)"/g)].map(
        ([, family, name]) => readFileSync(join(UTILITIES, family, `${name}.css`), "utf8"),
    );
}

function componentClassesOverridden(): string[] {
    const scss = readFileSync(join(ROOT, "src", "app.scss"), "utf8");
    return [...new Set([...scss.matchAll(/\bpf-v6-c-[a-z0-9_-]+/g)].map((match) => match[0]))].sort();
}

/** The names app.scss's `@container` rules query. */
function containersQueried(): string[] {
    const scss = readFileSync(join(ROOT, "src", "app.scss"), "utf8");
    return [...new Set([...scss.matchAll(/@container\s+([a-z0-9-]+)/g)].map((match) => match[1]))].sort();
}

/** The container names PatternFly's base stylesheets declare, space-separated in each `container-name`. */
function containersDeclared(): Set<string> {
    const names = new Set<string>();
    for (const file of new Bun.Glob("*.css").scanSync({ cwd: join(PATTERNFLY, "base"), absolute: true })) {
        for (const match of readFileSync(file, "utf8").matchAll(/container-name:\s*([^;]+);/g)) {
            for (const name of match[1].trim().split(/\s+/)) names.add(name);
        }
    }
    return names;
}

/** One `<Modal>` element: the file it sits in and its `position` attribute's string value, null when absent or not a string. */
interface ModalTag {
    readonly file: string;
    readonly position: string | null;
}

/** The `position` attribute's string, written `position="top"` or `position={"top"}`. */
function positionOf(attributes: ts.JsxAttributes): string | null {
    for (const attribute of attributes.properties) {
        if (!ts.isJsxAttribute(attribute) || attribute.name.getText() !== "position") continue;
        const { initializer } = attribute;
        if (initializer === undefined) return null;
        if (ts.isStringLiteral(initializer)) return initializer.text;
        if (ts.isJsxExpression(initializer) && initializer.expression !== undefined && ts.isStringLiteral(initializer.expression)) {
            return initializer.expression.text;
        }
        return null;
    }

    return null;
}

/** Every Modal element in `source`, read by TypeScript's own parser: the tag name and its attributes, not the text. */
function modalTagsIn(file: string, source: string): ModalTag[] {
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const tags: ModalTag[] = [];
    const visit = (node: ts.Node): void => {
        const isElement = ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
        if (isElement && node.tagName.getText(parsed) === "Modal") {
            tags.push({ file, position: positionOf(node.attributes) });
        }
        ts.forEachChild(node, visit);
    };
    visit(parsed);

    return tags;
}

/** One empty-state title src/app.tsx translates, and whether it captions a spinner (an EmptyStatePanel `loading`). */
interface EmptyStateTitle {
    readonly text: string;
    readonly caption: boolean;
}

/** The string a `_("...")` call translates, null for any other expression. */
function translated(node: ts.Node | undefined, parsed: ts.SourceFile): string | null {
    if (node === undefined || !ts.isCallExpression(node) || node.expression.getText(parsed) !== "_") return null;
    const [first] = node.arguments;

    return first !== undefined && ts.isStringLiteral(first) ? first.text : null;
}

/** The title an EmptyStatePanel element translates (`title={_("...")}`), null for any other node. */
function panelTitle(node: ts.Node, parsed: ts.SourceFile): EmptyStateTitle | null {
    const isElement = ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
    if (!isElement || node.tagName.getText(parsed) !== "EmptyStatePanel") return null;
    const attributes = node.attributes.properties.filter(ts.isJsxAttribute);
    const title = attributes.find((attribute) => attribute.name.getText(parsed) === "title")?.initializer;
    const text = title !== undefined && ts.isJsxExpression(title) ? translated(title.expression, parsed) : null;
    if (text === null) return null;

    return { text, caption: attributes.some((attribute) => attribute.name.getText(parsed) === "loading") };
}

/** The title an `unavailable(_("..."), ...)` call passes first, null for any other node. */
function unavailableTitle(node: ts.Node, parsed: ts.SourceFile): string | null {
    if (!ts.isCallExpression(node) || node.expression.getText(parsed) !== "unavailable") return null;

    return translated(node.arguments[0], parsed);
}

/** The empty-state titles src/app.tsx translates, by reader: its EmptyStatePanel elements and its `unavailable()` calls. */
function emptyStateTitles(): { readonly panels: EmptyStateTitle[]; readonly unavailable: string[] } {
    const parsed = ts.createSourceFile("app.tsx", readFileSync(join(ROOT, "src", "app.tsx"), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const panels: EmptyStateTitle[] = [];
    const unavailable: string[] = [];
    const visit = (node: ts.Node): void => {
        const panel = panelTitle(node, parsed);
        if (panel !== null) panels.push(panel);
        const title = unavailableTitle(node, parsed);
        if (title !== null) unavailable.push(title);
        ts.forEachChild(node, visit);
    };
    visit(parsed);

    return { panels, unavailable };
}

/** Whether `title` breaks its shape: a caption without its verb or its ellipsis, a phrase with a full stop or a leading "The". */
function misshapen({ text, caption }: EmptyStateTitle): boolean {
    if (SENTENCE_TITLES.has(text)) return false;
    if (caption) return !text.endsWith("...") || !CAPTION_VERBS.some((verb) => text.startsWith(`${verb} `));

    return text.endsWith(".") || text.startsWith("The ");
}

function modalTags(): ModalTag[] {
    return [...new Bun.Glob("**/*.tsx").scanSync({ cwd: join(ROOT, "src"), absolute: true })].flatMap((file) =>
        modalTagsIn(relative(ROOT, file), readFileSync(file, "utf8")),
    );
}

test("every PatternFly utility class the page uses is defined by a utility stylesheet app.scss loads", () => {
    const loaded = utilityStylesheetsLoaded();
    expect(loaded.length).toBeGreaterThan(0);
    const used = utilityClassesUsed();
    expect(used.length).toBeGreaterThan(0);

    const undefinedClasses = used.filter((name) => !loaded.some((css) => defines(css, name)));
    expect(undefinedClasses).toEqual([]);
});

test("every PatternFly component class named in app.scss is one PatternFly's component stylesheet defines", () => {
    const overridden = componentClassesOverridden();
    expect(overridden.length).toBeGreaterThan(0);
    const sheet = readFileSync(COMPONENTS_SHEET, "utf8");

    const undefinedClasses = overridden.filter((name) => !defines(sheet, name));
    expect(undefinedClasses).toEqual([]);
});

// A container query names its container by a name PatternFly declares in its base stylesheet; a rule on a renamed or
// dropped container matches nothing, silently, as an overridden class would.
test("every container name app.scss queries is one PatternFly's base stylesheets declare", () => {
    const queried = containersQueried();
    expect(queried.length).toBeGreaterThan(0);
    const declared = containersDeclared();

    const undeclared = queried.filter((name) => !declared.has(name));
    expect(undeclared).toEqual([]);
});

// Cockpit's own dialogs (pkg/lib) open at the top of the frame; the pairing prompts once opened centred, unlike
// the Block and Rename dialogs beside them, and no type holds the page's Modals to one placement.
test("every Modal of the page opens at the top, where Cockpit's dialogs open", () => {
    const tags = modalTags();
    expect(tags.length).toBeGreaterThan(0);

    const centred = tags.filter(({ position }) => position !== "top").map(({ file }) => file);
    expect(centred).toEqual([]);
});

// The reading is of the attribute itself, so a look-alike name is no placement and a braced string is one; a text
// match would take `data-position="top"` and miss `position={"top"}`.
test("the placement reading takes position=\"top\" braced or not, and no look-alike attribute", () => {
    const read = (jsx: string): (string | null)[] =>
        modalTagsIn("probe.tsx", `const probe = ${jsx};`).map(({ position }) => position);

    expect(read('<Modal data-position="top" />')).toEqual([null]);
    expect(read('<Modal position={"top"}>x</Modal>')).toEqual(["top"]);
    expect(read('<Modal position="top" />')).toEqual(["top"]);
    expect(read('<ModalHeader position="top" />')).toEqual([]);
});

// A title's shape is otherwise the eye's to check: a full stop or a leading "The" on a phrase, a caption without its
// ellipsis. The count per reader fails a reader that finds nothing.
test("every empty-state title of the page is a short phrase, and every spinner's caption is verb-first and ends in ...", () => {
    const { panels, unavailable } = emptyStateTitles();
    expect(new Set(panels.map(({ text }) => text)).size).toBe(PANEL_TITLES);
    expect(new Set(unavailable).size).toBe(UNAVAILABLE_TITLES);

    const titles = [...panels, ...unavailable.map((text) => ({ text, caption: false }))];
    expect(titles.filter(misshapen).map(({ text }) => text)).toEqual([]);
});

// A gettext call in a module-scope initializer runs when index.js loads, before po.js brings the catalog
// (src/index.html loads them in that order: cockpit.js is bundled into index.js), so it captures English for the
// page's life. N_ marks such a string for the catalog, and the code translates it where it uses it.
const LOAD_TIME_GETTEXT = new Set(["_", "C_", "ngettext", "cockpit.gettext", "cockpit.ngettext"]);

/** The function an immediately invoked expression calls, whose body runs at import; null for any other callee. */
function calledInline(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | null {
    let callee: ts.Expression = call.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;

    return ts.isArrowFunction(callee) || ts.isFunctionExpression(callee) ? callee : null;
}

/** A class member whose initializer runs when the class is defined: a static field or a static block. */
function runsWithTheClass(member: ts.ClassElement): boolean {
    if (ts.isClassStaticBlockDeclaration(member)) return true;
    const modifiers = ts.canHaveModifiers(member) ? (ts.getModifiers(member) ?? []) : [];

    return modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
}

/**
 * The parts of `node` that run when the module loads, or null when every child does: nothing of a function that is
 * only defined there, the body and arguments of one invoked on the spot, the static members of a class.
 */
function loadTimeParts(node: ts.Node): readonly ts.Node[] | null {
    if (ts.isCallExpression(node)) {
        const inline = calledInline(node);
        if (inline !== null) return [inline.body, ...node.arguments];
    }
    if (ts.isFunctionLike(node)) return [];
    if (ts.isClassLike(node)) return node.members.filter(runsWithTheClass);

    return null;
}

/**
 * Every gettext call that runs when `source` (a module at `path`) loads: inside a module-scope variable initializer,
 * nested literals and immediately invoked functions included, as path:line. A function that is only defined there,
 * and a class's instance members, run later and are skipped.
 */
function loadTimeGettextCalls(path: string, source: string): string[] {
    const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
    const hits: string[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && LOAD_TIME_GETTEXT.has(node.expression.getText(parsed))) {
            const { line } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
            hits.push(`${path}:${line + 1}`);
        }
        const parts = loadTimeParts(node);
        if (parts === null) ts.forEachChild(node, visit);
        else for (const part of parts) visit(part);
    };
    for (const statement of parsed.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
            if (declaration.initializer !== undefined) visit(declaration.initializer);
        }
    }

    return hits;
}

// The walker seen red and green on what it must tell apart, through the same path the source census runs.
test("the load-time walker names a call in an initializer: plain, nested in a literal, in an immediately invoked arrow or function, or in such a call's argument", () => {
    const sample = [
        'const a = _("one");',
        'const b = { k: [_("two")] };',
        'const c = (() => _("three"))();',
        'const h = (function () { return _("four"); })();',
        'const i = ((x: string) => x)(_("five"));',
    ].join("\n");

    expect(loadTimeGettextCalls("sample.ts", sample)).toEqual([
        "sample.ts:1",
        "sample.ts:2",
        "sample.ts:3",
        "sample.ts:4",
        "sample.ts:5",
    ]);
});

test("the load-time walker skips a function only defined, an instance field, a static method and a marker, and keeps a static field and a static block", () => {
    const sample = [
        'const d = () => _("four");',
        "const E = class {",
        '    field = _("five");',
        '    static shown = _("six");',
        '    static { _("seven"); }',
        '    static m(): string { return _("eight"); }',
        "};",
        'const f = N_("nine");',
        'function g(): string { return _("ten"); }',
    ].join("\n");

    expect(loadTimeGettextCalls("sample.ts", sample)).toEqual(["sample.ts:4", "sample.ts:5"]);
});

test("no gettext call sits in a module-scope initializer, where it would run before the catalog loads", () => {
    const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: join(ROOT, "src"), absolute: true })].sort();
    expect(files.length).toBeGreaterThan(0);

    expect(files.flatMap((file) => loadTimeGettextCalls(relative(ROOT, file), readFileSync(file, "utf8")))).toEqual([]);
});

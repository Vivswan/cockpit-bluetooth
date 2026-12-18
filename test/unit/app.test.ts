import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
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

// The catalogs under po/ reach the page through cockpit-po-plugin. From each catalog it builds po.<lang>.js out of
// the entries a src/ file references and po.manifest.<lang>.js out of those src/manifest.json references, leaves a
// fuzzy entry out, and rejects a Plural-Forms rule it cannot read; the page shows English for anything missing. The
// guard runs the plugin and reads what it built: every string the code and the manifest mark, in every language,
// with all its plural forms and its placeholders. The plural msgid, which the build drops, is read from the catalog.
type PoEntry = { readonly msgid: string; readonly msgid_plural?: string };
type PoCatalog = {
    readonly headers: Readonly<Record<string, string>>;
    readonly translations: Readonly<Record<string, Readonly<Record<string, PoEntry>>>>;
};
const gettextParser = createRequire(import.meta.url)("gettext-parser") as {
    readonly po: { readonly parse: (text: string, options: { readonly validation: boolean }) => PoCatalog };
};
type BuildResult = { readonly errors: readonly unknown[] };
type PoPlugin = {
    readonly setup: (build: {
        readonly initialOptions: { readonly outdir: string };
        readonly onEnd: (callback: (result: BuildResult) => void) => void;
    }) => void;
};
const { cockpitPoEsbuildPlugin } = (await import(join(ROOT, "pkg", "lib", "cockpit-po-plugin.js"))) as {
    readonly cockpitPoEsbuildPlugin: (options: { readonly podir: string }) => PoPlugin;
};

/** A message the code marks: its msgid, and the plural msgid of an ngettext call. */
type Marked = { readonly msgid: string; readonly plural?: string };
type MenuEntry = {
    readonly label?: string;
    readonly keywords?: readonly { readonly matches: readonly string[] }[];
    readonly docs?: readonly { readonly label: string }[];
};
type Manifest = {
    readonly menu?: Readonly<Record<string, MenuEntry>>;
    readonly tools?: Readonly<Record<string, MenuEntry>>;
    readonly bridges?: readonly { readonly label?: string }[];
};
/** What a built po.*.js file hands cockpit.locale(): the header under "", each msgid's forms after a null. */
type LocaleData = Readonly<Record<string, unknown>>;
type Built = { readonly page: LocaleData; readonly manifest: LocaleData };

const MARKERS = new Set(["_", "N_", "cockpit.gettext"]);
const PLURAL_MARKERS = new Set(["ngettext", "cockpit.ngettext"]);
// The counts the plural rule is sampled at: every one to 1000, and the page's larger readings (timeouts in seconds).
const PLURAL_COUNTS = [...Array.from({ length: 1001 }, (_, n) => n), 3600, 86_400, 1_000_000];
// cockpit.format's placeholder grammar (pkg/lib/cockpit.js): $name or ${name}, so "$0s" is one placeholder named 0s.
const PLACEHOLDER = /\$\{([^}]+)\}|\$([a-zA-Z0-9_]+)/g;

/** The message `call` marks, from its string literals; null for any other call and for a message computed at run time. */
function markedBy(call: ts.CallExpression, parsed: ts.SourceFile): Marked | null {
    const callee = call.expression.getText(parsed);
    const [msgid, plural] = call.arguments.map((argument) => (ts.isStringLiteralLike(argument) ? argument.text : null));
    if (MARKERS.has(callee) && msgid) return { msgid };
    if (PLURAL_MARKERS.has(callee) && msgid && plural) return { msgid, plural };

    return null;
}

/** Every message the module at `path` marks for translation, in source order. */
function markedIn(path: string, source: string): Marked[] {
    const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
    const marked: Marked[] = [];
    const visit = (node: ts.Node): void => {
        const message = ts.isCallExpression(node) ? markedBy(node, parsed) : null;
        if (message !== null) marked.push(message);
        ts.forEachChild(node, visit);
    };
    visit(parsed);

    return marked;
}

/** The manifest's strings manifest2po marks: each menu and tools entry's label, keywords and docs, each bridge's label. */
function manifestMessages(manifest: Manifest): string[] {
    const entries = [...Object.values(manifest.menu ?? {}), ...Object.values(manifest.tools ?? {})];

    return [
        ...entries.flatMap((entry) => [
            ...(entry.label === undefined ? [] : [entry.label]),
            ...(entry.keywords ?? []).flatMap((keyword) => keyword.matches),
            ...(entry.docs ?? []).map((doc) => doc.label),
        ]),
        ...(manifest.bridges ?? []).flatMap((bridge) => (bridge.label === undefined ? [] : [bridge.label])),
    ];
}

/** What the built file at `path` hands cockpit.locale(); the file is run, as the page runs it, since its plural rule is code. */
function localeData(path: string): LocaleData {
    let data: LocaleData = {};
    new Function("cockpit", readFileSync(path, "utf8"))({ locale: (value: LocaleData) => (data = value) });

    return data;
}

/** Each catalog of `podir` built by cockpit-po-plugin, by language; the build's error, without `podir`, when it fails. */
function built(podir: string): Map<string, Built> | string {
    using out = mkdtempDisposableSync(join(tmpdir(), "po-build-"));
    let end: ((result: BuildResult) => void) | undefined;
    cockpitPoEsbuildPlugin({ podir }).setup({ initialOptions: { outdir: out.path }, onEnd: (callback) => (end = callback) });
    try {
        end?.({ errors: [] });
    } catch (error) {
        return (error instanceof Error ? error.message : String(error)).replaceAll(`${podir}/`, "");
    }
    const languages = readdirSync(podir).flatMap((name) => (name.endsWith(".po") ? [name.slice(0, -3)] : []));
    const read = (language: string): Built => ({
        page: localeData(join(out.path, `po.${language}.js`)),
        manifest: localeData(join(out.path, `po.manifest.${language}.js`)),
    });

    return new Map(languages.map((language) => [language, read(language)]));
}

/** The placeholders of `text` by name, sorted, as one string, so two strings compare as multisets. */
function placeholders(text: string): string {
    return JSON.stringify([...text.matchAll(PLACEHOLDER)].map((match) => match[1] ?? match[2]).sort());
}

/** The header's defects and the number of plural forms it declares; `rule` is the plural rule the build made of it. */
function headerProblems(language: string, catalog: PoCatalog, rule: unknown): { problems: string[]; forms: number } {
    const problems: string[] = [];
    const { headers } = catalog;
    if (headers.Language !== language) problems.push(`${language}: ${language}.po's Language header is not ${language}`);
    if (!/charset=utf-8/i.test(headers["Content-Type"] ?? "")) problems.push(`${language}: ${language}.po is not UTF-8`);
    const forms = Number(/nplurals=(\d+)/.exec(headers["Plural-Forms"] ?? "")?.[1] ?? 1);
    const pick = (n: number): unknown => (typeof rule === "function" ? rule(n) : 0);
    // cockpit.ngettext reads the rule's true as form 1 and any other falsy value as form 0
    const index = (n: number): number => Number(pick(n) === true ? 1 : pick(n) || 0);
    const stray = PLURAL_COUNTS.find((n) => !(Number.isInteger(index(n)) && index(n) >= 0 && index(n) < forms));
    if (stray !== undefined) {
        problems.push(`${language}: the plural rule picks form ${index(stray)} for n = ${stray}, past its ${forms} forms`);
    }

    return { problems, forms };
}

/** What is wrong with the forms `data` holds for `msgid`: absent, too few or blank, or with other placeholders. */
function formsProblems(where: string, data: LocaleData, msgid: string, count: number, wanted: readonly string[]): string[] {
    const forms = data[msgid];
    if (!Array.isArray(forms)) return [`${where} has no ${JSON.stringify(msgid)}`];
    const filled = forms.slice(1).filter((form): form is string => typeof form === "string" && form.trim() !== "");
    const problems: string[] = [];
    if (forms.length - 1 !== count || filled.length !== count) {
        problems.push(`${where} gives ${JSON.stringify(msgid)} ${filled.length} of ${count} forms`);
    }
    if (filled.some((form) => !wanted.includes(placeholders(form)))) {
        problems.push(`${where} changes the placeholders of ${JSON.stringify(msgid)}`);
    }

    return problems;
}

/** One catalog's defects against the messages the code and the manifest mark. */
function languageProblems(language: string, catalog: PoCatalog, build: Built, marked: readonly Marked[], manifest: readonly string[]): string[] {
    const page = `${language}: po.${language}.js`;
    const header = headerProblems(language, catalog, (build.page[""] as Record<string, unknown> | undefined)?.["plural-forms"]);
    const markedProblems = marked.flatMap(({ msgid, plural }) => {
        if (plural === undefined) return formsProblems(page, build.page, msgid, 1, [placeholders(msgid)]);
        const entry = catalog.translations[""]?.[msgid];
        const paired = entry === undefined || entry.msgid_plural === plural ? [] : [
            `${language}: ${language}.po pairs ${JSON.stringify(msgid)} with ${JSON.stringify(entry.msgid_plural ?? null)}, not ${JSON.stringify(plural)}`,
        ];

        return [...paired, ...formsProblems(page, build.page, msgid, header.forms, [placeholders(msgid), placeholders(plural)])];
    });
    const manifestProblems = manifest.flatMap((msgid) =>
        formsProblems(`${language}: po.manifest.${language}.js`, build.manifest, msgid, 1, [placeholders(msgid)]),
    );

    return [...header.problems, ...markedProblems, ...manifestProblems];
}

/** What is wrong with the catalogs of `podir` for the messages the code and the manifest mark, one line per defect. */
function catalogsProblems(podir: string, marked: readonly Marked[], manifest: readonly string[]): string[] {
    const builds = built(podir);
    if (typeof builds === "string") return [`the build rejects the catalogs: ${builds}`];
    const unique = [...new Map(marked.map((message) => [JSON.stringify(message), message])).values()];
    const parse = (language: string): PoCatalog => {
        // the plugin drops obsolete (#~) lines before it parses; so does this
        const text = readFileSync(join(podir, `${language}.po`), "utf8").split("\n").filter((line) => !line.startsWith("#~"));
        return gettextParser.po.parse(text.join("\n"), { validation: true });
    };

    return [...builds].flatMap(([language, build]) => languageProblems(language, parse(language), build, unique, [...new Set(manifest)]));
}

test("the marked-message reading takes a literal message, wrapped or not, through every marker, and skips a computed one", () => {
    const source = [
        'const a = _("plain");',
        "const b = _(",
        '    "wrapped",',
        ");",
        'const c = N_("marker");',
        'const d = cockpit.ngettext("$0 thing", "$0 things", n);',
        "const e = cockpit.gettext(`template`);",
        "const f = _(label);",
        'const g = format("unmarked");',
    ].join("\n");

    expect(markedIn("sample.ts", source)).toEqual([
        { msgid: "plain" },
        { msgid: "wrapped" },
        { msgid: "marker" },
        { msgid: "$0 thing", plural: "$0 things" },
        { msgid: "template" },
    ]);
});

test("the manifest reading takes each menu and tools entry's label, keywords and docs, and each bridge's label", () => {
    const manifest: Manifest = {
        menu: { index: { label: "Bluetooth", keywords: [{ matches: ["pair", "adapter"] }], docs: [{ label: "Guide" }] } },
        tools: { extra: { label: "Tool" } },
        bridges: [{ label: "Bridge" }, {}],
    };

    expect(manifestMessages(manifest)).toEqual(["Bluetooth", "pair", "adapter", "Guide", "Tool", "Bridge"]);
});

/** A catalog file's text from its header lines and its entries, each entry's lines joined, entries a blank line apart. */
function poText(header: readonly string[], entries: readonly (readonly string[])[]): string {
    return [['msgid ""', 'msgstr ""', ...header.map((line) => JSON.stringify(`${line}\n`))], ...entries].map((lines) => lines.join("\n")).join("\n\n");
}

test("the catalog reading names a header, a dropped or blank entry, a wrong plural, a changed placeholder and a misplaced string", () => {
    using podir = mkdtempDisposableSync(join(tmpdir(), "po-sample-"));
    const header = ["Language: xx", "Content-Type: text/plain; charset=ISO-8859-1", "Plural-Forms: nplurals=2; plural=n > 1 ? 2 : 0;"];
    const entries = [
        ["#, fuzzy", "#: src/a.tsx:1", 'msgid "Pair"', 'msgstr "Pair it"'],
        ["#: src/a.tsx:2", 'msgid "Forget"', 'msgstr ""'],
        ["#: src/a.tsx:7", 'msgid "Rename"', 'msgstr " "'],
        ["#: src/a.tsx:3", 'msgid "$0 second"', 'msgstr "$0 s"'],
        ["#: src/a.tsx:4", 'msgid "$0 minute"', 'msgid_plural "$0 hours"', 'msgstr[0] "$0 m"', 'msgstr[1] "$0 m"'],
        ["#: src/a.tsx:5", 'msgid "Adapter: $0"', 'msgstr "Adapter"'],
        ["#: src/a.tsx:8", 'msgid "$0 left"', 'msgstr "$0s left"'],
        // biome-ignore lint/suspicious/noTemplateCurlyInString: cockpit.format's ${name} form, as a catalog holds it
        ["#: src/a.tsx:9", 'msgid "$0 of $1"', 'msgstr "${0 1}"'],
        ["#: src/manifest.json:0", 'msgid "Scan"', 'msgstr "Scan it"'],
        ["#: src/a.tsx:6", 'msgid "Bluetooth"', 'msgstr "Blue"'],
    ];
    writeFileSync(join(podir.path, "yy.po"), poText(header, entries));
    const marked: Marked[] = [
        { msgid: "Pair" },
        { msgid: "Forget" },
        { msgid: "Rename" },
        { msgid: "$0 second", plural: "$0 seconds" },
        { msgid: "$0 minute", plural: "$0 minutes" },
        { msgid: "Adapter: $0" },
        { msgid: "$0 left" },
        { msgid: "$0 of $1" },
        { msgid: "Scan" },
        { msgid: "Ready" },
    ];

    expect(catalogsProblems(podir.path, marked, ["Bluetooth"])).toEqual([
        "yy: yy.po's Language header is not yy",
        "yy: yy.po is not UTF-8",
        "yy: the plural rule picks form 2 for n = 2, past its 2 forms",
        'yy: po.yy.js has no "Pair"',
        'yy: po.yy.js gives "Forget" 0 of 1 forms',
        'yy: po.yy.js gives "Rename" 0 of 1 forms',
        'yy: yy.po pairs "$0 second" with null, not "$0 seconds"',
        'yy: po.yy.js gives "$0 second" 1 of 2 forms',
        'yy: yy.po pairs "$0 minute" with "$0 hours", not "$0 minutes"',
        'yy: po.yy.js changes the placeholders of "Adapter: $0"',
        'yy: po.yy.js changes the placeholders of "$0 left"',
        'yy: po.yy.js changes the placeholders of "$0 of $1"',
        'yy: po.yy.js has no "Scan"',
        'yy: po.yy.js has no "Ready"',
        'yy: po.manifest.yy.js has no "Bluetooth"',
    ]);
});

test("the catalog reading names a plural rule the build rejects", () => {
    using podir = mkdtempDisposableSync(join(tmpdir(), "po-sample-"));
    const header = ["Language: yy", "Content-Type: text/plain; charset=UTF-8", "Plural-Forms: nplurals=2; plural=n >;"];
    writeFileSync(join(podir.path, "yy.po"), poText(header, [["#: src/a.tsx:1", 'msgid "Pair"', 'msgstr "Pair it"']]));

    expect(catalogsProblems(podir.path, [{ msgid: "Pair" }], [])).toEqual([
        "the build rejects the catalogs: yy.po: Plural-Forms: incomplete expression",
    ]);
});

test("every catalog under po/ builds with every string the code and the manifest mark, in all its forms and placeholders", () => {
    const podir = join(ROOT, "po");
    const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: join(ROOT, "src"), absolute: true })].sort();
    const marked = files.flatMap((file) => markedIn(relative(ROOT, file), readFileSync(file, "utf8")));
    const manifest = manifestMessages(JSON.parse(readFileSync(join(ROOT, "src", "manifest.json"), "utf8")) as Manifest);
    expect(readdirSync(podir).filter((name) => name.endsWith(".po")).length).toBeGreaterThan(0);
    expect(marked.length).toBeGreaterThan(0);
    expect(manifest.length).toBeGreaterThan(0);

    expect(catalogsProblems(podir, marked, manifest)).toEqual([]);
});

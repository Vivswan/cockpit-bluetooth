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

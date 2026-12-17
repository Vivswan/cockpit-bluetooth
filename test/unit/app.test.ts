import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

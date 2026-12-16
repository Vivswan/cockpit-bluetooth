import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Cockpit's page.scss carries PatternFly's base alone, so a pf-v6-u-* class the page writes styles nothing until
// app.scss loads its utility family. The page's six uses rendered without spacing, colour or monospace once; this
// pins every used class to a loaded utility stylesheet.
const ROOT = join(import.meta.dir, "..", "..");
const UTILITIES = join(ROOT, "node_modules", "@patternfly", "patternfly", "utilities");

function sourcesUnder(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".tsx"))
        .map((entry) => join(entry.parentPath, entry.name));
}

function utilityClassesUsed(): string[] {
    const used = new Set<string>();
    for (const file of sourcesUnder(join(ROOT, "src"))) {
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

test("every PatternFly utility class the page uses is defined by a utility stylesheet app.scss loads", () => {
    const loaded = utilityStylesheetsLoaded();
    expect(loaded.length).toBeGreaterThan(0);
    const used = utilityClassesUsed();
    expect(used.length).toBeGreaterThan(0);

    const undefinedClasses = used.filter((name) => !loaded.some((css) => css.includes(`.${name}`)));
    expect(undefinedClasses).toEqual([]);
});

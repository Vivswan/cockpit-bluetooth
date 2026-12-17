// A lookup table whose value union the decoders export, so a name lives once, in the table, beside the word the
// page shows for it. The name is the key the page compares on; the word is what a user reads, translated where shown.

/** Marks a word for the translation catalog; the page translates it where it shows it (cockpit.gettext). */
export const N_ = (text: string): string => text;

/** The value union of a table built with `named`. */
export type Named<T> = T extends ReadonlyMap<number, infer V> ? V : never;

/** A number-keyed table of names; `get` answers undefined for a value the table does not name. */
export interface NamedTable<V extends string> extends ReadonlyMap<number, V> {
    /** The word the page shows for each name of the table. */
    readonly words: ReadonlyMap<V, string>;
}

/** A table from rows of number, name and the name's word; a row without a word does not compile. */
export function named<V extends string>(entries: readonly (readonly [number, V, string])[]): NamedTable<V> {
    return Object.assign(new Map<number, V>(entries.map(([number, name]) => [number, name])), {
        words: new Map<V, string>(entries.map(([, name, word]) => [name, word])),
    });
}

/** The lookup of a word by name over one or several tables' words; a name every table lacks reads as itself. */
export function wordOf<V extends string>(words: ReadonlyMap<V, string>): (name: V) => string {
    return (name) => words.get(name) ?? name;
}

// A lookup table whose value union the decoders export, so a name lives once, in the table.

/** The value union of a table built with `named`. */
export type Named<T> = T extends ReadonlyMap<number, infer V> ? V : never;

/** A number-keyed table of names; `get` answers undefined for a value the table does not name. */
export function named<V extends string>(entries: readonly (readonly [number, V])[]): ReadonlyMap<number, V> {
    return new Map(entries);
}

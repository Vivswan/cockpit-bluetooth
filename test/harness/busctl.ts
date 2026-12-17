// busctl --json=short's answer to GetManagedObjects: the one declaration of its shape, and the one place it is decoded,
// for the browser fixtures and the dev panel alike.

/** busctl --json's shape of a variant. */
interface Variant {
    readonly type: string;
    readonly data: unknown;
}

/** The objects a service exports: path -> interface -> property -> variant. */
export type Inventory = Record<string, Record<string, Record<string, Variant>>>;

/** GetManagedObjects' reply: one argument, the object dict. */
interface ManagedObjects {
    readonly data: readonly [Inventory];
}

/** The inventory in busctl's JSON, as `busctl --json=short call ... GetManagedObjects` prints it. */
export function inventoryOf(json: string): Inventory {
    return (JSON.parse(json) as ManagedObjects).data[0];
}

// Diagnostic text for any value: a string as it is, an Error as its name and message, anything else as Bun.inspect
// renders it (an object spans lines). Dependency-free on purpose: the dev command imports it, and the dev command
// carries no test runner.

/** `value` as diagnostic text, never throwing. */
export function describe(value: unknown): string {
    if (typeof value === "string") return value;

    try {
        if (value instanceof Error) return value.message === "" ? value.name : `${value.name}: ${value.message}`;

        return Bun.inspect(value);
    } catch {
        return "<unprintable>";
    }
}

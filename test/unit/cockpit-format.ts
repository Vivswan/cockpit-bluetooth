// cockpit.format as the page uses it, for the unit tests' Cockpit mocks: positional `$0`, `$1` substitution.
export function format(template: string, ...args: unknown[]): string {
    return template.replace(/\$(\d)/g, (_match, index: string) => String(args[Number(index)]));
}

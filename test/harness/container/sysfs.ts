/// <reference types="bun" />
// The sysfs class tree a harness container mounts over /sys/class: the page reads the adapter's rfkill switch under
// /sys/class/bluetooth, the container has no Bluetooth hardware, and a host without the module has no such class to
// mount over, so a scratch tree stands in for the whole of /sys/class, with one switch for hci0 that starts on. The
// e2e spec flips it through HARNESS_RFKILL_SWITCH, the dev panel through its rfkill rows; the fake rfkill clears it.
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const SYSFS_CLASS_IN_CONTAINER = "/sys/class";
const RFKILL_SWITCH = ["bluetooth", "hci0", "rfkill0"];

/**
 * Fill a fresh sysfs class tree: the switch under bluetooth/hci0 and the rfkill class's link to it, as the kernel lays
 * them out. Every directory and file is chmod'ed after creation, since the umask trims a creation mode: the container's
 * limited user must read the switch, and its root alone (the fake rfkill) writes it.
 *
 * @returns the switch's directory, which holds `soft` and `hard`
 */
export function fillSysfsClass(tree: string): SwitchDirectory {
    const entry = switchDirectory(join(tree, ...RFKILL_SWITCH));
    const directories = [
        tree,
        ...RFKILL_SWITCH.map((_name, depth) => join(tree, ...RFKILL_SWITCH.slice(0, depth + 1))),
        join(tree, "rfkill"),
    ];
    const files = [join(entry, "soft"), join(entry, "hard")];

    mkdirSync(entry, { recursive: true });
    mkdirSync(join(tree, "rfkill"));
    for (const file of files) writeFileSync(file, "0\n");
    for (const directory of directories) chmodSync(directory, 0o755);
    for (const file of files) chmodSync(file, 0o644);
    symlinkSync(join("..", ...RFKILL_SWITCH), join(tree, "rfkill", "rfkill0"));

    return entry;
}

declare const SWITCH_DIRECTORY: unique symbol;

/** The switch's directory on the host side of the bind mount: a path only `switchDirectory` makes, so no write goes anywhere a caller did not mean. */
export type SwitchDirectory = string & { readonly [SWITCH_DIRECTORY]: true };

/**
 * The one way to name a switch directory, checked once here (an empty or relative path would put the switch's files
 * wherever the process happens to run), never per write.
 *
 * @throws {Error} the path is not absolute
 */
export function switchDirectory(path: string): SwitchDirectory {
    if (!isAbsolute(path)) {
        throw new Error(`the rfkill switch directory must be an absolute path, got ${JSON.stringify(path)}`);
    }

    return path as SwitchDirectory;
}

/** The switch's two bits as the files say now. */
export function rfkillBits(entry: SwitchDirectory): { readonly soft: boolean; readonly hard: boolean } {
    const bit = (name: string): boolean => readFileSync(join(entry, name), "utf8").trim() === "1";

    return { soft: bit("soft"), hard: bit("hard") };
}

/** Sets the switch's two bits, as the e2e spec and the dev panel do from the host side of the bind mount. */
export function setRfkill(entry: SwitchDirectory, bits: { readonly soft: boolean; readonly hard: boolean }): void {
    writeFileSync(join(entry, "soft"), bits.soft ? "1\n" : "0\n");
    writeFileSync(join(entry, "hard"), bits.hard ? "1\n" : "0\n");
}

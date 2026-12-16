// The session's sysfs tree: a switch directory is a value only switchDirectory makes (an empty or relative path once
// put the switch's files into the checkout), and the two bits round-trip through the files, which are the authority.
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { fillSysfsClass, rfkillBits, setRfkill, switchDirectory } from "../../../harness/container/sysfs";

test.each(["", "class", "sys/class/bluetooth/hci0/rfkill0"])("an empty or relative switch directory %j is refused once, where it is named", (path) => {
    expect(() => switchDirectory(path)).toThrow("the rfkill switch directory must be an absolute path");
});

test("a fresh tree's switch reads unblocked, and the bits written are the bits read back", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-sysfs-"));
    const entry = fillSysfsClass(join(scratch.path, "class"));
    expect(rfkillBits(entry)).toEqual({ soft: false, hard: false });

    setRfkill(entry, { soft: true, hard: false });
    expect(rfkillBits(entry)).toEqual({ soft: true, hard: false });
});

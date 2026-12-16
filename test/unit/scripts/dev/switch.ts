// The one scratch switch the dev tests' fixture builders own: a disposable temporary tree with the session's sysfs
// class filled in. The directory's cleanup is on the stack the moment it exists, so a fill that fails leaves nothing
// behind; the caller takes the stack over only once the fill succeeded.
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type SwitchDirectory, fillSysfsClass } from "../../../harness/container/sysfs";

export interface ScratchSwitch extends Disposable {
    readonly entry: SwitchDirectory;
}

export function scratchSwitch(): ScratchSwitch {
    using stack = new DisposableStack();
    const scratch = stack.use(mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-switch-")));
    const entry = fillSysfsClass(join(scratch.path, "class"));
    const owned = stack.move();

    return { entry, [Symbol.dispose]: () => owned.dispose() };
}

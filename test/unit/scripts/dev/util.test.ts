// A detached command under the session's signal: at the abort the child is killed and the read ends with what came,
// though a descendant that inherited the pipes holds them open on; the session awaits nothing past its deadline.
import { expect, test } from "bun:test";

import { runDetached } from "../../../../scripts/dev/util";

test("a command whose descendant keeps the pipes open after the abort settles at the abort with what was read, not at the descendant's end", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const began = performance.now();

    const outcome = await runDetached(["sh", "-c", "echo out; echo err >&2; sleep 5 & wait"], abort.signal);
    const elapsed = performance.now() - began;

    expect([outcome.stdout, outcome.stderr, outcome.status === 0, elapsed < 2000]).toEqual(["out", "err", false, true]);
});

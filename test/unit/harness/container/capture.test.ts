// What the e2e runner stands on when a container dies: the child's output is in the parent's file once the child
// exited, however fast it left (a follower started after the fact missed exactly that), and the tail a failure shows
// is the file's last lines. A shell child stands in for the container; the capture is the same code path.
import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTAINER_LOG, keepLog, LOG_TAIL_LINES, logTail, startCaptured } from "../../../harness/container/capture";

const LAST_WORDS = "bridge: connection closed, leaving";

test("a child that exits at once leaves its last stderr line in the kept log", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-capture-"));
    const log = join(scratch.path, "run.log");
    const child = startCaptured(["sh", "-c", `echo starting; echo "${LAST_WORDS}" >&2; exit 3`], log);

    expect(await child.exited).toBe(3);
    const kept = keepLog(log, join(scratch.path, "artifacts"));

    expect(kept).toBe(join(scratch.path, "artifacts", CONTAINER_LOG));
    expect(readFileSync(kept, "utf8")).toBe(`starting\n${LAST_WORDS}\n`);
});

test("the failure tail is the log's last LOG_TAIL_LINES lines", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-capture-"));
    const log = join(scratch.path, "run.log");
    const total = LOG_TAIL_LINES + 10;
    writeFileSync(log, `${Array.from({ length: total }, (_line, index) => `line ${index + 1}`).join("\n")}\n`);

    const tail = logTail(log).split("\n");

    expect(tail).toHaveLength(LOG_TAIL_LINES);
    expect(tail[0]).toBe("line 11");
    expect(tail.at(-1)).toBe(`line ${total}`);
});

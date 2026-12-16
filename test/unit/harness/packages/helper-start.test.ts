// The helper-floor row's decision, which the source states only as a rule: a Python traceback on stderr vetoes
// whatever the first line said; else the helper's first stdout line decides, read as the protocol, and a valid line
// needs a clean exit after it; a stderr warning alone never decides (PyGObject on Fedora 42 warns there before any
// protocol line). The live controls drive the probe program on real children, hand-written helpers in place of
// agent.py; stdin stays open until the first line because the real helper exits silently at EOF.
import { describe, expect, test } from "bun:test";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperStart, probeCommand } from "../../../harness/packages/helper-start";
import { ok, type Output, type Reading, run } from "../../../harness/reading";

const SHORT_WAIT_S = 1;
const LONG_WAIT_S = 10;
const PROBE_TIMEOUT_MS = 30_000;

const READY =
    '{"type":"ready","id":"m1","agent_path":"/org/cockpit/bluetooth/agent7","unique_name":":1.9","default":false,"bluez_owner":null}';
const SERVICE_UNKNOWN =
    '{"type":"error","id":"m1","name":"org.freedesktop.DBus.Error.ServiceUnknown","message":"The name org.bluez was not provided by any .service files"}';
const BLUEZ = '{"type":"bluez","owner":null}';
const WARNING = "<string>:794: DeprecationWarning: Gio.DBusConnection.register_object is deprecated";
const TRACEBACK = [
    "Traceback (most recent call last):",
    '  File "<string>", line 953, in <module>',
    '  File "<string>", line 116, in <module>',
    "TypeError: unsupported operand type(s) for |: 'type' and 'NoneType'",
].join("\n");
// python 3.9 on a match statement: a compile-time report with a frame and no Traceback header
const SYNTAX_ERROR = [
    '  File "<string>", line 40',
    "    match message:",
    "          ^",
    "SyntaxError: invalid syntax",
].join("\n");

// Hand-written helpers for the live controls, each a stand-in for agent.py's shape on one path.
// Answers the hello with an error naming its id, half a second later, unless EOF came first: then it leaves silently.
const LATE_ANSWER = `import json, select, sys
sys.stderr.write(${JSON.stringify(WARNING)} + "\\n")
sys.stderr.flush()
hello = json.loads(sys.stdin.readline())
readable, _, _ = select.select([sys.stdin], [], [], 0.5)
if readable:
    sys.exit(0)
print(json.dumps({"type": "error", "id": hello["id"], "name": "hello." + hello["id"], "message": "no bus"}), flush=True)
sys.stdin.read()
`;
const CRASH_AT_IMPORT = `import sys
raise TypeError("unsupported operand type(s) for |: 'type' and 'NoneType'")
`;
const ANSWER_THEN_CRASH = `import json, sys
hello = json.loads(sys.stdin.readline())
print(json.dumps({"type": "bluez", "owner": None}), flush=True)
raise TypeError("unsupported operand type(s) for |: 'type' and 'NoneType'")
`;
const MUTE = `import sys
sys.stdin.read()
`;

/** The decision as a comparable pair: ok with the text, or failed with the error. */
function outcome(reading: Reading<string>): [boolean, string] {
    return reading.ok ? [true, reading.value] : [false, reading.error];
}

/** Runs the probe program on a hand-written helper the way run.mts runs it in a container, without a bus. */
function probed(dir: string, name: string, source: string, waitS: number): Reading<string> {
    const helper = join(dir, name);
    writeFileSync(helper, source);
    const [shell, args] = probeCommand(helper, waitS);
    return helperStart(run(shell, args, PROBE_TIMEOUT_MS));
}

/** The probe's printed text as run() hands it over: the status, the first line, then stderr, trimmed. */
function printed(status: string, first: string, stderr = ""): Reading<Output> {
    return ok({ stdout: `${status}\n${first}\n${stderr}`.trim(), stderr: "" });
}

describe("a traceback vetoes; else the first line decides, read as the protocol, with a clean exit after it", () => {
    test.each<[string, Reading<Output>, [boolean, string]]>([
        ["ready", printed("0", READY), [true, "ready, exit 0"]],
        [
            "error names the bus error",
            printed("0", SERVICE_UNKNOWN),
            [true, "error org.freedesktop.DBus.Error.ServiceUnknown, exit 0"],
        ],
        ["bluez", printed("0", BLUEZ), [true, "bluez, exit 0"]],
        [
            "a warning on stderr before the answer is noise",
            printed("0", SERVICE_UNKNOWN, WARNING),
            [true, "error org.freedesktop.DBus.Error.ServiceUnknown, exit 0"],
        ],
        [
            "an answer, then an uncaught exception",
            printed("0", BLUEZ, TRACEBACK),
            [
                false,
                "python exception after its bluez line, exit 0: TypeError: unsupported operand type(s) for |: 'type' and 'NoneType' at <string> line 116",
            ],
        ],
        [
            "an answer, then another exit",
            printed("1", READY, "error: the system bus went away"),
            [false, "ready line, then exit 1: the helper exits 0 once it has answered and read EOF"],
        ],
        [
            "a log line is no answer",
            printed("0", '{"type":"log","level":"warn","text":"x"}'),
            [false, "first line is a log message, not ready, error or bluez"],
        ],
        [
            "a line that is not JSON",
            printed("0", "hello from the helper"),
            [false, "first line is not a protocol message: hello from the helper"],
        ],
        [
            "a JSON line without a type",
            printed("0", '{"id":"m1"}'),
            [false, 'first line is a message without a type: {"id":"m1"}'],
        ],
        [
            "a traceback with no line",
            printed("1", "", TRACEBACK),
            [
                false,
                "python exception, exit 1: TypeError: unsupported operand type(s) for |: 'type' and 'NoneType' at <string> line 116",
            ],
        ],
        [
            "a syntax error has no traceback header",
            printed("1", "", SYNTAX_ERROR),
            [false, "python exception, exit 1: SyntaxError: invalid syntax at <string> line 40"],
        ],
        [
            "stderr without a traceback and no line",
            printed("1", "", "error: cannot ask the bus who owns org.bluez: x: y"),
            [false, "no line on stdout, exit 1; stderr: error: cannot ask the bus who owns org.bluez: x: y"],
        ],
        ["nothing at all", printed("0", ""), [false, "no line on stdout, exit 0"]],
    ])("%s", (_name, probe, expected) => {
        expect(outcome(helperStart(probe))).toEqual(expected);
    });
});

describe("the probe program on real children", () => {
    test("holds stdin open until the first line: a late answer carrying the hello's id reaches the row, the stderr warning before it does not", () => {
        using dir = mkdtempDisposableSync(join(tmpdir(), "helper-start-"));
        expect(outcome(probed(dir.path, "late.py", LATE_ANSWER, LONG_WAIT_S))).toEqual([
            true,
            "error hello.m1, exit 0",
        ]);
    });

    test("a crash at import ends the wait at once with the traceback's exception and frame", () => {
        using dir = mkdtempDisposableSync(join(tmpdir(), "helper-start-"));
        const started = Date.now();
        const reading = probed(dir.path, "crash.py", CRASH_AT_IMPORT, LONG_WAIT_S);
        expect(Date.now() - started).toBeLessThan((LONG_WAIT_S * 1_000) / 2);
        expect(outcome(reading)).toEqual([
            false,
            "python exception, exit 1: TypeError: unsupported operand type(s) for |: 'type' and 'NoneType' at <string> line 2",
        ]);
    });

    test("an answer followed by an uncaught exception fails, the exception named after the line", () => {
        using dir = mkdtempDisposableSync(join(tmpdir(), "helper-start-"));
        expect(outcome(probed(dir.path, "answer-crash.py", ANSWER_THEN_CRASH, LONG_WAIT_S))).toEqual([
            false,
            "python exception after its bluez line, exit 1: TypeError: unsupported operand type(s) for |: 'type' and 'NoneType' at <string> line 4",
        ]);
    });

    test("a helper that writes nothing fails after the whole wait, with its exit at EOF", () => {
        using dir = mkdtempDisposableSync(join(tmpdir(), "helper-start-"));
        const started = Date.now();
        const reading = probed(dir.path, "mute.py", MUTE, SHORT_WAIT_S);
        expect(Date.now() - started).toBeGreaterThanOrEqual(SHORT_WAIT_S * 1_000);
        expect(outcome(reading)).toEqual([false, "no line on stdout, exit 0"]);
    });
});

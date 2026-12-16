/// <reference types="bun" />
// The pairing helper's first line under the target machine's own python: src/pairing/agent.py runs on the installed
// system's python3 (3.9 on el9) through the command pkg/lib/python.ts spawns it with, and the dev tooling (python
// 3.12 and newer under uv) cannot read that. The install containers have no system bus, so the probe runs under
// dbus-run-session with that bus standing in for the system bus; with no bluetoothd on it, the helper's answer to
// `hello` is a protocol `error`. That line, `ready` or `bluez`, followed by a clean exit, is the pass; a Python
// traceback on stderr fails the row whatever the first line said.
import { failed, ok, type Output, parse, type Reading } from "../reading";

/** The helper, relative to the repository root. */
export const HELPER_SOURCE = "src/pairing/agent.py";

/** The page's first message, a PageMessage of type hello (src/pairing/protocol.ts); the helper answers its id. */
const HELLO = JSON.stringify({ type: "hello", id: "m1" });

/** pkg/lib/python.ts's launcher, for `sh -ec "$PYINVOKE" -- <program> <args>`: platform-python where it exists (el9), else python3, running the program as `-c`. */
export const PYINVOKE = 'exec $(command -v /usr/libexec/platform-python || command -v python3) -c "$@"';

/** A program for PYINVOKE that prints the interpreter's version line, "Python 3.9.25". */
export const PYTHON_VERSION = 'import platform; print("Python", platform.python_version())';

/**
 * A program for PYINVOKE, `<helper> <seconds> <hello line>`: it runs the helper as python.ts does, `-c <source>` under
 * the same interpreter, writes the hello, and waits up to <seconds> for the helper's first stdout line or its end with
 * stdin still open, since the helper exits silently at EOF. stderr is not watched: PyGObject warns there before any
 * protocol line (Fedora 42). Then stdin closes, and the program prints the helper's exit status, that line (empty
 * when none) and its stderr. The dbus-run-session bus stands in for the system bus; PYTHON_COLORS keeps a traceback
 * plain for the frame pattern below.
 */
const HELPER_PROBE = String.raw`import os
import select
import subprocess
import sys
import tempfile

helper, seconds, hello = sys.argv[1], float(sys.argv[2]), sys.argv[3]
env = dict(os.environ, PYTHON_COLORS="0")
if "DBUS_SESSION_BUS_ADDRESS" in env:
    env["DBUS_SYSTEM_BUS_ADDRESS"] = env["DBUS_SESSION_BUS_ADDRESS"]
with open(helper) as file:
    source = file.read()
with tempfile.TemporaryFile() as stderr:
    child = subprocess.Popen(
        [sys.executable, "-c", source], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, env=env
    )
    try:
        child.stdin.write(hello.encode() + b"\n")
        child.stdin.flush()
    except BrokenPipeError:
        pass  # the helper ended before reading: its exit status and stderr say why
    readable, _, _ = select.select([child.stdout], [], [], seconds)
    first = child.stdout.readline() if readable else b""
    child.communicate()
    stderr.seek(0)
    print(child.returncode)
    print(first.decode(errors="replace").rstrip("\n"))
    sys.stdout.write(stderr.read().decode(errors="replace"))
`;

// Python's own report of its death names a frame, under a Traceback header (an exception) or alone (a SyntaxError
// at compile time, which is how new syntax fails on an old python); the helper's own stderr lines name none.
const FRAME = /^\s+File "(.+)", line (\d+)/;
/** The message types that answer a hello: the registration's outcome, or the bus telling the helper who owns org.bluez. */
const ANSWERS = new Set(["ready", "error", "bluez"]);
// What agent.py exits with once it has answered and stdin hits EOF: shutdown() has nothing to unregister after a
// failed registration, the loop quits, main returns exit_status, 0. The only non-zero exit of its own after an
// answer is the bus closing under it: on_bus_closed sets exit_status 1.
const ANSWERED_EXIT = "0";

/**
 * The probe as a command and its arguments, for `run`: python.ts's launcher running the program on `helper` with the
 * wait and the hello. A caller puts its own prefix before them (`podman exec <container> dbus-run-session --`), or
 * runs them as they are for a local child.
 */
export function probeCommand(helper: string, waitS: number): [string, string[]] {
    return ["sh", ["-ec", PYINVOKE, "--", HELPER_PROBE, helper, String(waitS), HELLO]];
}

interface ProbeOutput {
    /** The helper's exit status as Python's returncode prints it: negative for a signal. */
    status: string;
    /** The first line the helper wrote to stdout, "" when none. */
    first: string;
    stderr: string;
}

/** The probe's stdout, as run() hands it over (trimmed), split into its three parts. */
function probeOutput(stdout: string): ProbeOutput {
    const [status = "", first = "", ...rest] = stdout.split("\n");
    return { status, first, stderr: rest.join("\n") };
}

/** The exception line of python's report and the innermost frame it names, "TypeError: ... at <string> line 116"; "" when stderr names no frame. */
function pythonException(lines: string[]): string {
    const frame = lines.filter((line) => FRAME.test(line)).at(-1);
    if (frame === undefined) return "";

    const [, file, number] = FRAME.exec(frame) as RegExpExecArray;
    return `${lines.at(-1)} at ${file} line ${number}`;
}

/** The first line read as the protocol: an answer passes, any other line fails naming what it was. */
function answered(first: string): Reading<string> {
    let message: unknown;
    try {
        message = JSON.parse(first);
    } catch {
        return failed(`first line is not a protocol message: ${first}`);
    }

    if (typeof message !== "object" || message === null || Array.isArray(message)) {
        return failed(`first line is not a protocol message: ${first}`);
    }

    const { type, name } = message as { type?: unknown; name?: unknown };
    if (typeof type !== "string") return failed(`first line is a message without a type: ${first}`);

    if (!ANSWERS.has(type)) return failed(`first line is a ${type} message, not ready, error or bluez`);

    if (type === "error" && typeof name === "string") return ok(`error ${name}`);

    return ok(type);
}

function afterFirst(first: Reading<string> | null): string {
    if (first === null) return "";

    if (first.ok) return ` after its ${first.value} line`;

    return " after a line that is no answer";
}

function started(output: ProbeOutput): Reading<string> {
    const lines = output.stderr.split("\n").filter((line) => line !== "");
    const exception = pythonException(lines);
    const first = output.first === "" ? null : answered(output.first);
    if (exception !== "") return failed(`python exception${afterFirst(first)}, exit ${output.status}: ${exception}`);

    if (first === null && lines.length > 0) {
        return failed(`no line on stdout, exit ${output.status}; stderr: ${lines.join("\n")}`);
    }

    if (first === null) return failed(`no line on stdout, exit ${output.status}`);

    if (!first.ok) return first;

    if (output.status !== ANSWERED_EXIT) {
        return failed(
            `${first.value} line, then exit ${output.status}: the helper exits 0 once it has answered and read EOF`,
        );
    }

    return ok(`${first.value}, exit ${output.status}`);
}

/** The row's reading from the probe command's reading: the command's failure as it is, else its output judged by `started`. */
export function helperStart(probe: Reading<Output>): Reading<string> {
    return parse(probe, (output) => started(probeOutput(output.stdout)));
}

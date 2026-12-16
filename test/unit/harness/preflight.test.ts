// What a run does before it starts a container, without an engine: a fake engine holds containers with the labels
// containerArgs gave them, the owner pid among them, lists by one label filter with the label the format asks for
// beside each id as podman and docker print it, and removes by id. What would drift silently: the labels a runner
// puts on its containers and the filter its sweep lists by are built by two functions; a run's sweep must take only
// this checkout's orphans of its own kind and port, never a run beside it on another port, another kind's, another
// checkout's, nor a live run's on the same port; and the port guard must read a listener as held.
import { expect, test } from "bun:test";
import { parseArgs } from "node:util";

import type { Run } from "../../harness/attached";
import {
    CHECKOUT_ID,
    CHECKOUT_LABEL,
    containerArgs,
    labelArgs,
    labelsOf,
    OWNER_LABEL,
    RUN_LABEL,
    runLabels,
} from "../../harness/container/engine";
import { portFree, sweep } from "../../harness/preflight";
import { failed, ok } from "../../harness/reading";

const KNOBS = { port: 9090, extra: [] };
/** A pid that is not this process's; liveness is `onlyThisProcess` below, so no real process is asked. */
const DEAD_PID = process.pid + 1;
/** A hand-authored id of another checkout on the same host. */
const FOREIGN_ID = "0badc0de";

/** A container the fake engine holds: its name, its labels as the engine stores them, and for an orphan the dead owner that replaces the emitted one. */
interface Held {
    readonly name: string;
    readonly labels: Map<string, string>;
}

/** The `--label name=value` pairs of a run's arguments, as the engine stores them on the container. */
function labelsIn(args: readonly string[]): Map<string, string> {
    const options = { label: { type: "string", multiple: true } } as const;
    const { values } = parseArgs({ args: [...args], options, strict: false });

    return new Map(
        (values.label ?? [])
            .filter((pair): pair is string => typeof pair === "string")
            .map((pair) => {
                const [name = "", ...value] = pair.split("=");

                return [name, value.join("=")];
            }),
    );
}

/** A container a run of this checkout started, its labels as emitted through containerArgs, the owner this process; an orphan's owner is replaced by `owner`. */
function started(name: string, labels: Readonly<Record<string, string>>, owner?: number): Held {
    const stored = labelsIn(containerArgs({ name, cidfile: `${name}.cid`, labels }, KNOBS));
    if (owner !== undefined) stored.set(OWNER_LABEL, String(owner));

    return { name, labels: stored };
}

/** One orphan per run that can share a host: two e2e ports, a package run and a dev session on one of them, a make build. */
const ORPHANS: readonly Held[] = [
    started("e2e-9090", runLabels({ kind: "e2e", port: 9090 }).labels, DEAD_PID),
    started("e2e-9091", runLabels({ kind: "e2e", port: 9091 }).labels, DEAD_PID),
    started("packages-9090", runLabels({ kind: "packages", port: 9090 }).labels, DEAD_PID),
    started("dev-9090", runLabels({ kind: "dev", port: 9090 }).labels, DEAD_PID),
    started("make", runLabels({ kind: "make" }).labels),
];

/** Another checkout's orphan of the same kind and port, its labels built as any run builds them, with that checkout's id. */
const FOREIGN: Held = started("foreign-e2e-9090", labelsOf(FOREIGN_ID, { kind: "e2e", port: 9090 }).labels, DEAD_PID);

/** Whether a pid is this process's own: the one liveness the tests grant. */
function onlyThisProcess(pid: number): boolean {
    return pid === process.pid;
}

/**
 * An engine holding `held` by name: `ps --all --filter label=<name>=<value> --format "{{.ID}} {{.Label \"<label>\"}}"`
 * lists `<id> <that label's value>` for the names whose filter label matches, and `rm --force <names>` removes
 * them; every command is kept.
 */
function fakeEngine(held: readonly Held[]) {
    const present = new Map(held.map((container) => [container.name, container.labels]));
    const commands: string[][] = [];
    const run: Run = (_engine, args) => {
        commands.push(args);
        if (args[0] === "rm") {
            for (const id of args.slice(2)) present.delete(id);

            return ok({ stdout: args.slice(2).join("\n"), stderr: "" });
        }

        const filter = /^label=([^=]+)=(.*)$/.exec(args[args.indexOf("--filter") + 1] ?? "");
        const shown = /\{\{\.Label "([^"]+)"\}\}/.exec(args[args.indexOf("--format") + 1] ?? "");
        if (filter === null || shown === null) return failed(`${args.join(" ")}: unknown filter or format`, 125);

        const lines = [...present]
            .filter(([, labels]) => labels.get(filter[1]) === filter[2])
            .map(([id, labels]) => `${id} ${labels.get(shown[1]) ?? ""}`);

        return ok({ stdout: lines.join("\n"), stderr: "" });
    };

    return { run, commands, present };
}

test("the build contract: the --label pairs a make build emits name the checkout label and its run label, and no owner", () => {
    const names = [...labelsIn(labelArgs(runLabels({ kind: "make" }).labels)).keys()].sort();

    expect(names).toEqual([CHECKOUT_LABEL, RUN_LABEL].sort());
});

test.each(ORPHANS.slice(0, 4).map((orphan) => orphan.name))("the sweep of %s removes only this checkout's orphan of that run, never another port's, kind's or checkout's", (name) => {
    const engine = fakeEngine([...ORPHANS, FOREIGN]);
    const [kind = "", port = ""] = name.split("-");
    const run = { kind: kind as "e2e" | "packages" | "dev", port: Number(port) };

    const swept = sweep("podman", runLabels(run), engine.run, 200, onlyThisProcess);

    expect(swept.ok ? swept.value : swept.error).toBe("removed 1");
    expect([...engine.present.keys()]).toEqual([...ORPHANS.map((orphan) => orphan.name).filter((other) => other !== name), FOREIGN.name]);
    expect(engine.commands.map((args) => args[0])).toEqual(["ps", "rm"]);
});

test("a container whose owner process is alive is a live run's on this port and stays; its orphan sibling goes", () => {
    const engine = fakeEngine([...ORPHANS, started("e2e-9090-live", runLabels({ kind: "e2e", port: 9090 }).labels)]);

    const swept = sweep("podman", runLabels({ kind: "e2e", port: 9090 }), engine.run, 200, onlyThisProcess);

    expect(swept.ok ? swept.value : swept.error).toBe("removed 1, 1 of a live run kept");
    expect(engine.present.has("e2e-9090-live")).toBe(true);
    expect(engine.present.has("e2e-9090")).toBe(false);
});

test("nothing listed: the sweep says none and issues no removal", () => {
    const engine = fakeEngine([]);

    const swept = sweep("podman", runLabels({ kind: "e2e", port: 9090 }), engine.run, 200, onlyThisProcess);

    expect(swept.ok ? swept.value : swept.error).toBe("none");
    expect(engine.commands.map((args) => args[0])).toEqual(["ps"]);
});

test("the port guard reads a listener as held, so a second run on the port refuses to start, and a closed port as free", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const port = Number(server.port);
    const held = await portFree(port, "podman");
    server.stop(true);
    const free = await portFree(port, "podman");

    expect(held.ok ? held.value : held.error).toStartWith(`port ${port} in use on the host`);
    expect(held.ok ? held.value : held.error).toContain(`podman ps --all --filter label=${CHECKOUT_LABEL}=${CHECKOUT_ID}`);
    expect(free.ok ? free.value : free.error).toBe("free");
});

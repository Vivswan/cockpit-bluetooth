/// <reference types="bun" />
// Bun's shell escaper targets Bun's own shell; the remote shell over ssh is bash. Each character class a busctl,
// systemctl or rfkill argument can carry (an apostrophe, a dollar sign, a backtick, a double quote, a backslash, a
// space) comes back from bash unchanged.
import { expect, test } from "bun:test";

import { sshCommand } from "../../../harness/nixos-vm/ssh";

const ARGUMENTS = ["it's", "$HOME", "`date`", 'say "hi"', "a\\b", "two words"];

test.each(ARGUMENTS)("bash reads %j back as itself", (argument) => {
    const escaped = sshCommand("root@server", [argument]).at(-1);
    const bash = Bun.spawnSync(["bash", "-c", `printf '%s' ${escaped}`], { stdout: "pipe", stderr: "pipe" });

    expect(bash.exitCode).toBe(0);
    expect(bash.stdout.toString()).toBe(argument);
});

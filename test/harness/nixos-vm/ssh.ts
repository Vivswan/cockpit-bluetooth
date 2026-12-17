/// <reference types="bun" />
// The ssh command for one command on the VM's server, as test/e2e/fixtures.ts runs it: BatchMode, so a prompt is a
// failure, and each argument escaped by Bun's shell escaper, whose double quotes and backslashes the remote bash reads
// the same way (test/unit/harness/nixos-vm/ssh.test.ts round-trips them).
import { $ } from "bun";

/** `ssh` and its arguments for `argv` on `destination`, such as `root@server`. */
export function sshCommand(destination: string, argv: readonly string[]): string[] {
    return ["ssh", "-o", "BatchMode=yes", destination, ...argv.map((argument) => $.escape(argument))];
}

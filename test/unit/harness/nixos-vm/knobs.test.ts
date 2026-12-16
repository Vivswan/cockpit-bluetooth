/// <reference types="bun" />
// HARNESS_LOGIN is `user:password` with the first colon as the split (RFC 7617's basic-credentials rule), so a
// password keeps a colon of its own.
import { expect, test } from "bun:test";

import { parseLogin } from "../../../harness/nixos-vm/knobs";

test("the first colon splits the login, so the password keeps one", () => {
    expect(parseLogin("alice:pass:word")).toEqual({ user: "alice", password: "pass:word" });
    expect(() => parseLogin("alice")).toThrow('"user:password"');
    expect(() => parseLogin(":secret")).toThrow('"user:password"');
});

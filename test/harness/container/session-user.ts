// Who the Cockpit session in the harness container runs as. run.mts reads HARNESS_USER once and hands the value to
// the container and to the suite, where the fixture reads it again on its side of the process boundary.

/** root has administrative access; limited is a plain user the Containerfiles create, with none. */
export type SessionUser = "root" | "limited";

const SESSION_USERS: readonly SessionUser[] = ["root", "limited"];

/** Parse a HARNESS_USER value; unset means root, the harness's default. */
export function parseSessionUser(value: string | undefined): SessionUser {
    if (value === undefined) {
        return "root";
    }

    const user = SESSION_USERS.find((candidate) => candidate === value);
    if (user === undefined) {
        throw new Error(`HARNESS_USER is "${value}": it names root or limited`);
    }

    return user;
}

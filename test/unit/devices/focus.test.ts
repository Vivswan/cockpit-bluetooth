// What drifts silently: the return owed when a row's dialog opens is paid once, by that row if it is still there and
// else by the list to the landmark; a row that did not open the dialog never pays it; nothing is owed without a
// list, before it mounts or after it unmounts, and a list that unmounts takes the debt with it.
import { describe, expect, test } from "bun:test";

import { createFocusReturns } from "../../../src/devices/focus";

const TOGGLE_A = { id: "a" } as unknown as Element;
const TOGGLE_B = { id: "b" } as unknown as Element;

function returns() {
    const landed: (Element | null)[] = [];
    const focus = createFocusReturns((previous) => {
        landed.push(previous);
    });
    return { focus, landed };
}

describe("focus returns", () => {
    test("the originating row pays to its toggle; another row never does; nothing is owed twice", () => {
        const { focus, landed } = returns();
        focus.openScope();
        focus.owe("B");
        focus.pay("A", TOGGLE_A);
        expect(landed).toEqual([]);
        focus.pay("B", TOGGLE_B);
        focus.payOrphan();
        focus.pay("B", TOGGLE_B);
        expect(landed).toEqual([TOGGLE_B]);
    });

    test("the row gone before the close: the rows left leave the debt, and the list pays it once to the landmark", () => {
        const { focus, landed } = returns();
        focus.openScope();
        focus.owe("B");
        focus.pay("A", TOGGLE_A);
        focus.payOrphan();
        focus.payOrphan();
        expect(landed).toEqual([null]);
    });

    test("nothing is owed without a list, and a list that unmounts takes the debt with it", () => {
        const { focus, landed } = returns();
        focus.owe("B");
        focus.payOrphan();
        expect(landed).toEqual([]);
        focus.openScope();
        focus.owe("B");
        focus.closeScope();
        // a dialog answering after the list went owes the next list nothing
        focus.owe("B");
        focus.openScope();
        focus.payOrphan();
        focus.pay("B", TOGGLE_B);
        expect(landed).toEqual([]);
    });
});

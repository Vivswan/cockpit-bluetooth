// What drifts silently: the return owed when a row's dialog opens is paid once, by that row if it is still there and
// else by the list to the landmark; a row that did not open the dialog never pays it; nothing is owed without a
// list, before it mounts or after it unmounts, and a list that unmounts takes the debt with it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
    createFocusReturns,
    focusFell,
    keepFocus,
    landFocus,
    PAGE_TITLE_ID,
    SEARCH_INPUT_ID,
} from "../../../src/devices/focus";

const TOGGLE_A = { id: "a" } as unknown as Element;
const TOGGLE_B = { id: "b" } as unknown as Element;

function returns() {
    const landed: (Element | null)[] = [];
    const focus = createFocusReturns((previous) => {
        landed.push(previous);
    });
    return { focus, landed };
}

// The landings read and move the document's focus: happy-dom supplies one for this file alone.
beforeAll(() => GlobalRegistrator.register());
afterAll(async () => {
    await GlobalRegistrator.unregister();
});

function pageWith(markup: string): void {
    document.body.innerHTML = `<input id="${SEARCH_INPUT_ID}">${markup}`;
}

describe("keepFocus", () => {
    test("an opener still there and focusable takes the focus back", () => {
        pageWith('<button id="opener">o</button>');
        const opener = document.getElementById("opener") as HTMLElement;
        keepFocus(opener);
        expect(document.activeElement).toBe(opener);
    });

    test("an opener still there but declining the focus, disabled, hands it to the search field", () => {
        pageWith('<button id="opener" disabled>o</button>');
        keepFocus(document.getElementById("opener"));
        expect(document.activeElement?.id).toBe(SEARCH_INPUT_ID);
    });

    test("an opener gone from the document hands it to the search field", () => {
        pageWith("");
        const opener = document.createElement("button");
        keepFocus(opener);
        expect(document.activeElement?.id).toBe(SEARCH_INPUT_ID);
    });
});

describe("the page's landing", () => {
    test("a focus on a control is not fallen; one on the body is", () => {
        pageWith("");
        expect(focusFell()).toBe(true);
        (document.getElementById(SEARCH_INPUT_ID) as HTMLElement).focus();
        expect(focusFell()).toBe(false);
    });

    test("ready again with the opener gone: the dialog's close lands on the new list's search field", () => {
        pageWith('<button id="opener">o</button>');
        const opener = document.getElementById("opener") as HTMLElement;
        opener.focus();
        opener.remove();
        opener.focus();
        expect(focusFell()).toBe(true);
        landFocus(true, null);
        expect(document.activeElement?.id).toBe(SEARCH_INPUT_ID);
    });

    test("not ready: the host panel's first control, else the page's title", () => {
        pageWith('<h1 id="title" tabindex="-1">t</h1><div id="panel"><p>text</p><button id="first">f</button></div>');
        landFocus(false, document.getElementById("panel"));
        expect(document.activeElement?.id).toBe("first");
        document.body.innerHTML = `<h1 id="${PAGE_TITLE_ID}" tabindex="-1">t</h1>`;
        landFocus(false, null);
        expect(document.activeElement?.id).toBe(PAGE_TITLE_ID);
    });
});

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

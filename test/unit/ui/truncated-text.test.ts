// What drifts silently: Chromium fits a line in units of 1/64 of a layout px and draws a text one unit over its box
// whole, with no ellipsis, while the DOM reports widths in CSS px through a float conversion. The predicate counts
// layout units, rounded. Fails when a comparison in CSS px reads that one unit as a cut at a fractional zoom.
import { describe, expect, test } from "bun:test";

import { textCut } from "../../../src/ui/truncated-text";

// a box 225 layout px wide and a text this many 1/64 units wider, in CSS px: layout px over the zoom through a 32-bit
// float, which models the float rounding of the DOM's rectangles, not Chromium's exact reported widths
const BOX_LAYOUT_PX = 225;
const EXTRA_UNITS = [0, 1, 2];

function cssWidth(layoutPx: number, devicePixelRatio: number): number {
    return Math.fround(layoutPx / devicePixelRatio);
}

describe("textCut", () => {
    test.each([1, 1.5, 2])("at a device pixel ratio of %p: zero or one extra layout unit fits, two are cut", (dpr) => {
        const box = cssWidth(BOX_LAYOUT_PX, dpr);

        expect(EXTRA_UNITS.map((units) => textCut(cssWidth(BOX_LAYOUT_PX + units / 64, dpr), box, dpr))).toEqual([
            false,
            false,
            true,
        ]);
    });
});

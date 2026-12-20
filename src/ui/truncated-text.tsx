// Text held to one line and cut to an ellipsis where its box is narrower than it, the whole of it in a tooltip while
// it is cut. Cockpit's Truncate draws the cut. PatternFly's own decides the cut by the width of its trigger's parent,
// which a flex item sized to its content makes the text's own width, so its tooltip shows for every name; the cut is
// read from the text's box instead, as PatternFly's Label reads its own.

import { Tooltip, type TooltipProps } from "@patternfly/react-core/dist/esm/components/Tooltip/index.js";
import { getResizeObserver } from "@patternfly/react-core/dist/esm/helpers/resizeObserver.js";
import { Truncate } from "cockpit-components-truncate";
import { type JSX, type RefObject, useEffect, useRef, useState } from "react";

// Chromium fits a line in units of 1/64 of a layout px.
const LAYOUT_UNITS_PER_PX = 64;

// Chromium draws a text one unit wider than its box whole, with no ellipsis.
const UNITS_DRAWN_WHOLE = 1;

type TooltipTrigger = NonNullable<TooltipProps["triggerRef"]>;

/**
 * The tooltip's anchor, the link or heading holding the text, and how it opens: PatternFly's hover and focus on an
 * interactive holder, or shown by the holder's own hover state where the focus is the page's.
 */
type TruncatedTooltip =
    | { readonly triggerRef: TooltipTrigger; readonly trigger?: never; readonly isVisible?: never }
    | { readonly triggerRef: TooltipTrigger; readonly trigger: "manual"; readonly isVisible: boolean };

export interface TruncatedTextProps {
    readonly text: string;
    readonly tooltip: TruncatedTooltip;
}

/**
 * Whether a text `textWidth` wide is cut in a box `boxWidth` wide, both in CSS px as the DOM's rectangles report them
 * at `devicePixelRatio`: the overflow counted in layout units and rounded, since the rectangles come through a float
 * conversion of layout px into CSS px, is more than the one unit Chromium draws whole.
 */
export function textCut(textWidth: number, boxWidth: number, devicePixelRatio: number): boolean {
    const units = Math.round((textWidth - boxWidth) * devicePixelRatio * LAYOUT_UNITS_PER_PX);

    return units > UNITS_DRAWN_WHOLE;
}

/**
 * Whether the clipping span under `wrapper` (Cockpit's Truncate: its outer span, then the one that clips) holds wider
 * text than it shows, the text's laid-out width (a Range over it) against the span's own: read at mount, on a change
 * of the text, and whenever the span resizes.
 */
function useCut(wrapper: RefObject<HTMLElement>, text: string): boolean {
    const [cut, setCut] = useState(false);
    useEffect(() => {
        const clipping = wrapper.current?.firstElementChild?.firstElementChild;
        if (!(clipping instanceof HTMLElement)) return;
        const read = (): void => {
            const range = clipping.ownerDocument.createRange();
            range.selectNodeContents(clipping);
            const text = range.getBoundingClientRect().width;
            setCut(textCut(text, clipping.getBoundingClientRect().width, window.devicePixelRatio));
        };
        read();

        return getResizeObserver(clipping, read, true);
    }, [wrapper, text]);

    return cut;
}

/** One line of `text`, cut to an ellipsis where it must be, the whole of it in a tooltip on the trigger while cut. */
export function TruncatedText({ text, tooltip }: TruncatedTextProps): JSX.Element {
    const wrapper = useRef<HTMLSpanElement>(null);
    const cut = useCut(wrapper, text);

    return (
        <>
            <span ref={wrapper} className="truncated-text">
                <Truncate content={text} />
            </span>
            {cut && <Tooltip content={text} {...tooltip} />}
        </>
    );
}

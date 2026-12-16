// Where the keyboard focus goes when the control it was on is gone: a dialog closes after BlueZ removed the device
// it was about, or the row of the focused control unmounts. The list's search field is the landmark that stays.
// A dialog's focus return is owed from the moment a row opens the dialog, naming its device, and is paid once the
// dialog host has rendered without a dialog, since the modal's focus trap holds the focus until then: that row pays
// it to its toggle if it is still there, else the list pays it to the search field. The debt lives as long as the
// list that holds the rows: none is taken while no list is mounted, and a list that unmounts drops the one owed.
// Recording the debt at the opening, not at the answer, makes the close render find it whichever runs first, the
// render or the answer's continuation.
// The page has one rule of its own, after a dialog closes or the ready page leaves: a focus that fell (on nothing,
// the body, or a node out of the document) lands by the page's state, on the search field when ready, else on the
// host panel's first control, else on the page's title.

/** The id of the list's search input, the focus landmark. */
export const SEARCH_INPUT_ID = "device-search";
/** The id of the page's title, the landing when nothing else is there. */
export const PAGE_TITLE_ID = "bluetooth-page-title";

/** The returns owed, over a `land` that moves the focus: to the element given if it is still in the document, else to the landmark. */
export interface FocusReturns {
    /** The list mounted: returns may be owed. */
    readonly openScope: () => void;
    /** The list unmounted: no return outlives it. */
    readonly closeScope: () => void;
    /** A row is opening a dialog for the device at `origin`: a return is owed to it. */
    readonly owe: (origin: string) => void;
    /** The host rendered without a dialog and the originating row is still there: pay to its `toggle`. */
    readonly pay: (origin: string, toggle: Element | null) => void;
    /** The host rendered without a dialog and no row paid (its device is gone): pay to the landmark. */
    readonly payOrphan: () => void;
}

export function createFocusReturns(land: (previous: Element | null) => void): FocusReturns {
    let listMounted = false;
    let owedTo: string | null = null;

    return {
        openScope: () => {
            listMounted = true;
        },
        closeScope: () => {
            listMounted = false;
            owedTo = null;
        },
        owe: (origin) => {
            if (listMounted) owedTo = origin;
        },
        pay: (origin, toggle) => {
            if (owedTo !== origin) return;
            owedTo = null;
            land(toggle);
        },
        payOrphan: () => {
            if (owedTo === null) return;
            owedTo = null;
            land(null);
        },
    };
}

/** Focus `previous` if it is still in the document and takes the focus (a disabled control does not), else the search field. */
export function keepFocus(previous: Element | null): void {
    if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus();
        if (document.activeElement === previous) return;
    }
    document.getElementById(SEARCH_INPUT_ID)?.focus();
}

/** The page's returns, landing on the real focus. */
export const focusReturns: FocusReturns = createFocusReturns(keepFocus);

/** Whether the focus has nowhere to be: on nothing, on the body, or on a node no longer in the document. */
export function focusFell(): boolean {
    const active = document.activeElement;
    return active === null || active === document.body || !active.isConnected;
}

/** Lands a fallen focus by the page's state: the search field when ready, else the panel's first control, else the title. */
export function landFocus(ready: boolean, panel: Element | null): void {
    const target = ready
        ? document.getElementById(SEARCH_INPUT_ID)
        : panel?.querySelector<HTMLElement>("button, a[href], input, [tabindex='0']");
    (target ?? document.getElementById(PAGE_TITLE_ID))?.focus();
}

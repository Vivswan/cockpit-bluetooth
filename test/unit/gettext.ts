// cockpit.gettext for the unit tests' Cockpit mocks: identity, until a test swaps a translation in through
// gettext.withImplementation, whose async form puts the identity back whatever the body does. One module instance
// serves the whole run, so a page module that bound `_` under another test file's mock still reaches the swap.
import { mock } from "bun:test";

/** The mock's gettext: identity, until a test's withImplementation says otherwise for its body. */
export const gettext = mock((text: string): string => text);

"""Drive the Bluetooth page in Cockpit from the client VM.

STAGE names the last stage to prove: page, adapter, or pair.
The stages past page wait on the selectors the page exposes once its UI lands.
"""

import os

from playwright.sync_api import FrameLocator, Page, expect, sync_playwright

SERVER = os.environ["SERVER"]
STAGE = os.environ["STAGE"]
PEER_ADDRESS = os.environ["PEER_ADDRESS"]
USER = "alice"
PASSWORD = "foobar"
TIMEOUT_MS = 60_000

FRAME = "iframe[name='cockpit1:localhost/bluetooth']"
ADAPTER_CARD = "[data-testid='adapter-card']"
SCAN_BUTTON = "[data-action='scan']"
PEER_ROW = f"[data-testid='device-row'][data-address='{PEER_ADDRESS}']"
PAIR_BUTTON = "[data-action='pair']"
CONFIRM_BUTTON = "[data-testid='pairing-dialog'][data-kind='confirm'] [data-action='confirm']"
MENU_BUTTON = "[data-action='menu']"
FORGET_ITEM = "[data-action='forget']"


def log_in(page: Page) -> None:
    """Log in as the test user with administrative access preselected."""
    page.goto(SERVER)
    page.wait_for_selector("#login-user-input")
    page.evaluate(f"localStorage.setItem('superuser:{USER}', 'any')")
    page.fill("#login-user-input", USER)
    page.fill("#login-password-input", PASSWORD)
    page.click("#login-button")
    page.wait_for_selector("#content")


def open_page(page: Page) -> FrameLocator:
    """Open the Bluetooth page and return its frame once it is shown with its heading."""
    page.goto(f"{SERVER}/bluetooth")
    frame = page.frame_locator(FRAME)
    expect(frame.owner).to_be_visible()
    # exact: the loading panel's "Loading Bluetooth..." heading is a second h1 during the first paint
    expect(frame.get_by_role("heading", name="Bluetooth", exact=True)).to_be_visible()

    return frame


def prove_adapter(frame: FrameLocator) -> None:
    """The adapter card is on screen."""
    expect(frame.locator(ADAPTER_CARD)).to_be_visible()


def prove_pair(frame: FrameLocator) -> None:
    """A scan finds the peer, pairing completes through the confirm dialog, and forget removes the row."""
    frame.locator(SCAN_BUTTON).click()
    row = frame.locator(PEER_ROW)
    expect(row).to_be_visible()

    row.locator(PAIR_BUTTON).click()
    frame.locator(CONFIRM_BUTTON).click()
    expect(row).to_have_attribute("data-paired", "true")

    row.locator(MENU_BUTTON).click()
    frame.locator(FORGET_ITEM).click()
    frame.get_by_role("dialog").get_by_role("button", name="Forget").click()
    expect(row).to_have_count(0)


def main() -> None:
    """Log in, open the page, then run every proof up to STAGE."""
    proofs = [("adapter", prove_adapter), ("pair", prove_pair)]
    stages = ["page"] + [name for name, _ in proofs]
    if STAGE not in stages:
        raise SystemExit(f"STAGE must be one of {stages}, got {STAGE!r}")

    expect.set_options(timeout=TIMEOUT_MS)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chromium", args=["--headless", "--disable-gpu"])
        context = browser.new_context(ignore_https_errors=True)
        context.set_default_timeout(TIMEOUT_MS)
        page = context.new_page()

        log_in(page)
        frame = open_page(page)
        for _, prove in proofs[: stages.index(STAGE)]:
            prove(frame)

        browser.close()


if __name__ == "__main__":
    main()

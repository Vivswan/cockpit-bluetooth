// The one check that the built page loads inside a real Cockpit shell. A manifest the shell rejects, a bundle
// that throws on load, or a stylesheet that hides the card would pass every static gate and fail only here.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";

// Cockpit names each page frame cockpit1:<host>/<package>; the shell keeps other frames mounted beside it.
const PAGE_FRAME = 'iframe[name="cockpit1:localhost/bluetooth"]';

test.describe.configure({ mode: "serial" });

test("the Bluetooth card renders in Cockpit's shell with no axe violations", async ({ page }) => {
    await page.goto("/bluetooth");

    const frame = page.frameLocator(PAGE_FRAME);
    // exact: the loading panel's "Loading Bluetooth..." heading also matches the name during the first paint
    await expect(frame.getByRole("heading", { name: "Bluetooth", exact: true })).toBeVisible();

    const scan = await new AxeBuilder({ page }).include(PAGE_FRAME).analyze();
    expect(scan.violations).toEqual([]);
});

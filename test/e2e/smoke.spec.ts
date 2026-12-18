// The one check that the built page loads inside a real Cockpit shell. A manifest the shell rejects, a bundle
// that throws on load, or a stylesheet that hides the card would pass every static gate and fail only here.
import { expect, expectAccessible, test } from "./fixtures";

// Cockpit names each page frame cockpit1:<host>/<package>; the shell keeps other frames mounted beside it.
const PAGE_FRAME = 'iframe[name="cockpit1:localhost/bluetooth"]';

test.describe.configure({ mode: "serial" });

test("the Bluetooth card renders in Cockpit's shell with no serious or critical axe violations", async ({ page }) => {
    await page.goto("/bluetooth");

    const frame = page.frameLocator(PAGE_FRAME);
    // exact: the loading panel's "Loading Bluetooth..." heading also matches the name during the first paint
    await expect(frame.getByRole("heading", { name: "Bluetooth", exact: true })).toBeVisible();

    await expectAccessible(page);
});

// One row per catalog under po/. Cockpit serves po.<language>.js by the CockpitLang cookie, which the shell's language
// menu sets, before the browser's own language list; the page then renders its heading from that catalog.
const LANGUAGES = [
    { cookie: "zh-cn", heading: "蓝牙" },
    { cookie: "zh-tw", heading: "藍牙" },
    { cookie: "hi", heading: "ब्लूटूथ" },
] as const;

test("the page's heading follows the session's language for every catalog", async ({ page, baseURL }) => {
    // playwright.config.ts always sets the base URL: the shell's address, which the cookie belongs to
    const url = baseURL ?? "";
    const frame = page.frameLocator(PAGE_FRAME);
    try {
        for (const { cookie, heading } of LANGUAGES) {
            await page.context().addCookies([{ name: "CockpitLang", value: cookie, url }]);
            await page.goto("/bluetooth");
            await expect(frame.getByRole("heading", { name: heading, exact: true })).toBeVisible();
        }
    } finally {
        // the spec's page is shared: the next test reads English again
        await page.context().clearCookies({ name: "CockpitLang" });
        await page.goto("/bluetooth");
    }
});

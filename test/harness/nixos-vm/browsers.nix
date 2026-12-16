# The chromium build the suite's own Playwright opens. Playwright opens only the browser revision its browsers.json
# names, and nixpkgs's playwright-driver trails package.json's @playwright/test, so the revision is pinned here beside
# the version and built with nixpkgs's own recipe (its patchelf list and font config), for x86_64-linux alone.
# Refreshing the pin after a @playwright/test bump, one line each:
#   playwright                 package.json's @playwright/test
#   revision, browserVersion   node_modules/playwright-core/browsers.json, the chromium entry
#   hash                       lib.fakeHash, then the "got:" line of nix build .#checks.x86_64-linux.vm
{ pkgs, lib }:

let
  pin = {
    playwright = "1.66.0";
    revision = "1259";
    browserVersion = "160.0.8195.19";
    hash = "sha256-UkDj6U5nbAOSaN0iJ8IvoiiyPoAKSdMZEldeOa72d2U=";
  };
  declared = (lib.importJSON ../../../package.json).devDependencies."@playwright/test";

  chromium = pkgs.playwright-driver.components.chromium.overrideAttrs (previousAttrs: {
    src = pkgs.fetchzip {
      url = "https://cdn.playwright.dev/builds/cft/${pin.browserVersion}/linux64/chrome-linux64.zip";
      inherit (pin) hash;
    };
  });
in
assert lib.assertMsg (declared == pin.playwright) ''
  test/harness/nixos-vm/browsers.nix pins Playwright ${pin.playwright}; package.json declares @playwright/test ${declared}. Refresh the pin as the file's header says.
'';
pkgs.linkFarm "playwright-browsers-${pin.playwright}" { "chromium-${pin.revision}" = chromium; }

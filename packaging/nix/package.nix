{
  lib,
  stdenv,
  stdenvNoCC,
  fetchFromGitHub,
  bun,
  nodejs,
  gettext,
  cockpit,
  bluez,
  util-linux,
  nix-update-script,
  src,
}:

let
  packageJson = lib.importJSON (src + "/package.json");
  # The Makefile owns the cockpit pin (AGENTS.md).
  pinLine =
    lib.findFirst (lib.hasPrefix "COCKPIT_REPO_COMMIT =")
      (throw "Makefile: no COCKPIT_REPO_COMMIT line")
      (lib.splitString "\n" (builtins.readFile (src + "/Makefile")));
  cockpitCommit = lib.head (builtins.match "COCKPIT_REPO_COMMIT = ([0-9a-f]{40}).*" pinLine);
in
stdenv.mkDerivation (finalAttrs: {
  pname = "cockpit-bluetooth";
  inherit (packageJson) version;
  inherit src;

  strictDeps = true;
  __structuredAttrs = true;

  nativeBuildInputs = [
    bun
    nodejs
    gettext
  ];

  cockpitLib = finalAttrs.passthru.cockpitLib;
  bunDeps = finalAttrs.passthru.bunDeps;

  postPatch = ''
    mkdir -p pkg tools
    cp -r "$cockpitLib/pkg/lib" pkg
    cp "$cockpitLib/tools/build-debian-copyright" tools
    patchShebangs build.js
  '';

  configurePhase = ''
    runHook preConfigure

    cp -r "$bunDeps/node_modules" node_modules
    chmod -R u+w node_modules

    runHook postConfigure
  '';

  buildPhase = ''
    runHook preBuild

    NODE_ENV=production node ./build.js

    runHook postBuild
  '';

  installFlags = [ "PREFIX=${placeholder "out"}" ];

  passthru = {
    cockpitLib = fetchFromGitHub {
      owner = "cockpit-project";
      repo = "cockpit";
      rev = cockpitCommit;
      sparseCheckout = [
        "pkg/lib"
        "tools/build-debian-copyright"
      ];
      hash = "sha256-s+PSjgIz4vMt7tI6mi/p42xnJKi36MC8B90rVmPev8E=";
    };

    bunDeps = stdenvNoCC.mkDerivation {
      pname = "${finalAttrs.pname}-bun-deps";
      inherit (finalAttrs) version src;

      strictDeps = true;
      __structuredAttrs = true;

      nativeBuildInputs = [ bun ];

      dontConfigure = true;
      dontFixup = true;

      buildPhase = ''
        runHook preBuild

        export BUN_INSTALL_CACHE_DIR="$(mktemp -d)"
        bun install --frozen-lockfile --ignore-scripts --no-progress --cpu="*" --os="*" --libc="*"

        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall

        rm -rf node_modules/.cache
        mkdir -p "$out"
        cp -r node_modules "$out/node_modules"

        runHook postInstall
      '';

      outputHash = "sha256-jCLKb7dAyqaTO+rp4wN5arvSUOIbUc0qPkT1B/ThYOI=";
      outputHashAlgo = "sha256";
      outputHashMode = "recursive";
    };

    cockpitPath = cockpit.cockpitPath ++ [
      bluez
      util-linux
    ];

    updateScript = nix-update-script {
      extraArgs = [
        "--version=skip"
        "--custom-dep"
        "bunDeps"
        "--custom-dep"
        "cockpitLib"
      ];
    };
  };

  meta = {
    description = "Cockpit page for Bluetooth: scan, pair, trust, connect, block and forget devices";
    homepage = "https://github.com/Vivswan/cockpit-bluetooth";
    changelog = "https://github.com/Vivswan/cockpit-bluetooth/releases/tag/v${finalAttrs.version}";
    license = {
      shortName = "iso-1.1.0";
      fullName = "Individual and Small Organization License 1.1.0";
      url = "https://github.com/Vivswan/licenses/blob/main/individual-small-organization-license/1.1.0/LICENSE.md";
      free = false;
      redistributable = false;
    };
    platforms = lib.platforms.linux;
    maintainers = [ ];
  };
})

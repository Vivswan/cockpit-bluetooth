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
}:

stdenv.mkDerivation (finalAttrs: {
  pname = "cockpit-bluetooth";
  version = "0.0.0";

  src = fetchFromGitHub {
    owner = "Vivswan";
    repo = "cockpit-bluetooth";
    tag = "v${finalAttrs.version}";
    hash = lib.fakeHash;
  };

  strictDeps = true;
  __structuredAttrs = true;

  nativeBuildInputs = [
    bun
    nodejs
    gettext
  ];

  cockpitSrc = cockpit.src;
  bunDeps = finalAttrs.passthru.bunDeps;

  postPatch = ''
    mkdir -p pkg
    cp -r "$cockpitSrc/pkg/lib" pkg
    patchShebangs build.js
  '';

  configurePhase = ''
    runHook preConfigure

    cp -r "$bunDeps/node_modules" node_modules
    chmod -R u+w node_modules
    # The Makefile keys its bun install on this stamp; without it, make install reruns bun install and an unminified build.
    touch node_modules/.installed

    runHook postConfigure
  '';

  buildPhase = ''
    runHook preBuild

    NODE_ENV=production node ./build.js

    runHook postBuild
  '';

  installFlags = [ "PREFIX=${placeholder "out"}" ];

  passthru = {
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

      outputHash = "sha256-eoW86kvZb2Y+nLJJV39ItQ6IKS2PneeFERuDdq7MlJA=";
      outputHashAlgo = "sha256";
      outputHashMode = "recursive";
    };

    cockpitPath = cockpit.cockpitPath ++ [
      bluez
      util-linux
    ];

    updateScript = nix-update-script {
      extraArgs = [
        "--subpackage"
        "bunDeps"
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

# release-please bumps the version default with each release; the src hash is filled when the nixpkgs PR is prepared.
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
  version ? "1.0.0", # x-release-please-version
  packageSrc ? null,
  cockpitCommit ? "755d9b71e39fdfafa50e6535efe349740dfc5974",
  cockpitLibHash ? "sha256-s+PSjgIz4vMt7tI6mi/p42xnJKi36MC8B90rVmPev8E=",
  bunDepsHash ? "sha256-qQaFzer7RC2l8/kaCEy7pIdCkR9DmTGrXYJjNEukym0=",
  extraUpdateArgs ? [ ],
}:

stdenv.mkDerivation (finalAttrs: {
  pname = "cockpit-bluetooth";
  inherit version;

  src =
    if packageSrc == null then
      fetchFromGitHub {
        owner = "Vivswan";
        repo = "cockpit-bluetooth";
        tag = "v${finalAttrs.version}";
        hash = lib.fakeHash;
      }
    else
      packageSrc;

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
      hash = cockpitLibHash;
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

      outputHash = bunDepsHash;
      outputHashAlgo = "sha256";
      outputHashMode = "recursive";
    };

    cockpitPath = cockpit.cockpitPath ++ [
      bluez
      util-linux
    ];

    updateScript = nix-update-script {
      extraArgs = extraUpdateArgs ++ [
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

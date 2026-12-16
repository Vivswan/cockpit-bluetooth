{
  lib,
  callPackage,
  packageSrc,
}:

let
  packageJson = lib.importJSON (packageSrc + "/package.json");
  # The Makefile owns the cockpit pin (AGENTS.md).
  pinLine =
    lib.findFirst (lib.hasPrefix "COCKPIT_REPO_COMMIT =")
      (throw "Makefile: no COCKPIT_REPO_COMMIT line")
      (lib.splitString "\n" (builtins.readFile (packageSrc + "/Makefile")));
  cockpitCommit = lib.head (builtins.match "COCKPIT_REPO_COMMIT = ([0-9a-f]{40}).*" pinLine);
in
callPackage ./package-nixpkgs.nix {
  inherit packageSrc cockpitCommit;
  inherit (packageJson) version;
  extraUpdateArgs = [ "--version=skip" ];
}

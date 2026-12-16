{
  description = "Cockpit page for Bluetooth";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forEachSystem = nixpkgs.lib.genAttrs systems;
      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          overlays = [ self.overlays.default ];
          config.allowUnfreePackages = [ "cockpit-bluetooth" ];
        };
    in
    {
      overlays.default = final: prev: {
        cockpit-bluetooth = final.callPackage ./packaging/nix/package.nix { packageSrc = self; };
        bluez-btvirt = final.callPackage ./packaging/nix/bluez-btvirt.nix { };
      };

      nixosModules.default = {
        imports = [ ./packaging/nix/module.nix ];
        nixpkgs.overlays = [ self.overlays.default ];
      };

      packages = forEachSystem (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.cockpit-bluetooth;
          inherit (pkgs) cockpit-bluetooth bluez-btvirt;
          bunDeps = pkgs.cockpit-bluetooth.bunDeps;
        }
      );

      checks = forEachSystem (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          package = pkgs.cockpit-bluetooth;
        }
        # x86_64-linux alone: test/harness/nixos-vm/browsers.nix pins that platform's chromium build, and the gate's KVM runners are x86_64.
        // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
          vm = pkgs.testers.runNixOSTest ./test/harness/nixos-vm/test.nix;
        }
      );

      formatter = forEachSystem (system: (pkgsFor system).nixfmt);
    };
}

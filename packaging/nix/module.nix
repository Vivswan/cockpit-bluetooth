{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.cockpit.bluetooth;
in
{
  options.services.cockpit.bluetooth = {
    enable = lib.mkEnableOption "the Bluetooth page in Cockpit";

    package = lib.mkPackageOption pkgs "cockpit-bluetooth" {
      extraDescription = "The package is unfree: list it in `nixpkgs.config.allowUnfreePackages` or set `nixpkgs.config.allowUnfree`.";
    };
  };

  config = lib.mkIf cfg.enable {
    services.cockpit.enable = true;
    services.cockpit.plugins = [ cfg.package ];
    hardware.bluetooth.enable = lib.mkDefault true;
  };
}

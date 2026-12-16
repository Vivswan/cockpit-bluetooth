{ pkgs, ... }:

let
  port = 7890;
  origin = "https://server:${toString port}";
  btvirtPort = 45550;
  airPort = 45551;
  stage = "page";

  vhci = {
    boot.kernelModules = [ "hci_vhci" ];
    hardware.bluetooth = {
      enable = true;
      package = pkgs.bluez-btvirt;
    };
  };
in
{
  name = "cockpit-bluetooth-vm";

  nodes = {
    server =
      { config, ... }:
      {
        imports = [
          vhci
          ../../../packaging/nix/module.nix
          (pkgs.path + "/nixos/tests/common/user-account.nix")
        ];

        security.polkit.enable = true;
        users.users.alice.extraGroups = [ "wheel" ];

        services.cockpit = {
          inherit port;
          openFirewall = true;
          allowed-origins = [ origin ];
          bluetooth.enable = true;
        };

        networking.firewall.allowedTCPPorts = [ airPort ];

        systemd.services.btvirt = {
          wantedBy = [ "multi-user.target" ];
          before = [ "bluetooth.service" ];
          after = [ "systemd-modules-load.service" ];
          serviceConfig.ExecStart = "${pkgs.bluez-btvirt}/bin/btvirt -l -t${toString btvirtPort}";
        };

        # btvirt binds its TCP server to 127.0.0.1 only (emulator/server.c, open_tcp), so the peer reaches it through a socket proxy.
        systemd.sockets.btvirt-air = {
          wantedBy = [ "sockets.target" ];
          listenStreams = [ "0.0.0.0:${toString airPort}" ];
        };
        systemd.services.btvirt-air = {
          requires = [ "btvirt.service" ];
          after = [ "btvirt.service" ];
          serviceConfig.ExecStart = "${config.systemd.package}/lib/systemd/systemd-socket-proxyd 127.0.0.1:${toString btvirtPort}";
        };
      };

    peer =
      { nodes, ... }:
      {
        imports = [ vhci ];

        systemd.services.btproxy = {
          wantedBy = [ "multi-user.target" ];
          before = [ "bluetooth.service" ];
          after = [
            "systemd-modules-load.service"
            "network-online.target"
          ];
          wants = [ "network-online.target" ];
          serviceConfig = {
            ExecStart = "${pkgs.bluez-btvirt}/bin/btproxy -c ${nodes.server.networking.primaryIPAddress} -p ${toString airPort}";
            Restart = "on-failure";
            RestartSec = 1;
          };
        };
      };

    client = {
      environment.systemPackages = [ (pkgs.python3.withPackages (p: [ p.playwright ])) ];
      environment.variables.PLAYWRIGHT_BROWSERS_PATH = pkgs.playwright-driver.browsers-chromium;
      virtualisation.cores = 2;
      virtualisation.memorySize = 4096;
    };
  };

  testScript = ''
    start_all()

    server.wait_for_unit("cockpit.socket")
    server.wait_for_unit("bluetooth.service")
    server.wait_until_succeeds("bluetoothctl list | grep -q Controller")

    peer.wait_for_unit("bluetooth.service")
    peer.wait_until_succeeds("bluetoothctl list | grep -q Controller")
    peer_address = peer.succeed("bluetoothctl list").split()[1]
    peer.succeed("bluetoothctl power on", "bluetoothctl pairable on", "bluetoothctl discoverable on")
    peer.succeed("systemd-run --unit agent -E PYTHONUNBUFFERED=1 sh -c '${pkgs.coreutils}/bin/yes yes | ${pkgs.bluez-btvirt.test}/bin/bluez-simple-agent -c DisplayYesNo'")
    peer.wait_until_succeeds("journalctl -u agent | grep -q 'Agent registered'")

    client.wait_until_succeeds("curl -k ${origin} -o /dev/null")
    client.succeed(f"SERVER=${origin} STAGE=${stage} PEER_ADDRESS={peer_address} python3 ${./drive.py}")
  '';
}

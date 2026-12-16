# Three NixOS nodes: the server runs the page on its real Cockpit over real bluetoothd with a btvirt controller, the
# peer is a second btvirt controller the server pairs with, and the client runs the browser suite (test/e2e) against
# the server with HARNESS_REAL_BLUEZ=1, one playwright run per spec file, then prints the per-spec table and copies
# the reports to $out/e2e. drive.py pairs through the page first, until the suite's pairing spec
# covers that on real BlueZ.
{ pkgs, lib, ... }:

let
  port = 7890;
  origin = "https://server:${toString port}";
  btvirtPort = 45550;
  airPort = 45551;
  stage = "pair";
  # user-account.nix's user; the fixtures preselect administrative access at the login, as the container's root has it
  login = "alice:foobar";
  specs = lib.pipe (builtins.readDir ../../e2e) [
    (lib.filterAttrs (name: kind: kind == "regular" && lib.hasSuffix ".spec.ts" name))
    builtins.attrNames
    (map (lib.removeSuffix ".spec.ts"))
  ];
  browsers = import ./browsers.nix { inherit pkgs lib; };
  # The suite as the client runs it: the repository's tests beside the dependency tree the package build vendors.
  suite = pkgs.runCommand "cockpit-bluetooth-e2e" { } ''
    mkdir -p "$out"
    cp -r ${../../..}/{package.json,playwright.config.ts,tsconfig.json,test} "$out"/
    ln -s ${pkgs.cockpit-bluetooth.bunDeps}/node_modules "$out"/node_modules
  '';
  suiteEnvironment = lib.concatStringsSep " " [
    "HARNESS_REAL_BLUEZ=1"
    "HARNESS_LOGIN=${login}"
    "BASE_URL=${origin}"
    "PLAYWRIGHT_BROWSERS_PATH=${browsers}"
    "PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1"
  ];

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
      environment.systemPackages = [
        pkgs.bun
        (pkgs.python3.withPackages (p: [ p.playwright ]))
      ];
      virtualisation.cores = 2;
      virtualisation.memorySize = 4096;
    };
  };

  testScript = ''
    import re
    import shlex

    start_all()

    server.wait_for_unit("cockpit.socket")
    server.wait_until_succeeds("bluetoothctl list | grep -q Controller")
    server.wait_until_succeeds("ss -Hln4t 'sport = :${toString btvirtPort}' | grep -q .")

    peer.succeed("systemctl start btproxy")
    peer.wait_until_succeeds("bluetoothctl list | grep -q Controller")
    peer_address = peer.succeed("bluetoothctl list").split()[1]
    peer.succeed("bluetoothctl power on", "bluetoothctl pairable on", "bluetoothctl discoverable on")
    peer.succeed("systemd-run --unit agent -E PYTHONUNBUFFERED=1 sh -c '${pkgs.coreutils}/bin/yes yes | ${pkgs.bluez-btvirt.test}/bin/bluez-simple-agent -c DisplayYesNo'")
    peer.wait_until_succeeds("journalctl -u agent | grep -q 'Agent registered'")

    client.wait_until_succeeds("curl -k ${origin} -o /dev/null")
    client.succeed(f"PLAYWRIGHT_BROWSERS_PATH=${pkgs.playwright-driver.browsers-chromium} SERVER=${origin} STAGE=${stage} PEER_ADDRESS={peer_address} python3 ${./drive.py}")

    failed = []
    for spec in ${builtins.toJSON specs}:
        # playwright reads the positional argument as a regular expression over file paths
        spec_file = shlex.quote(re.escape(f"test/e2e/{spec}.spec.ts"))
        playwright = f"bun node_modules/.bin/playwright test {spec_file} --output /tmp/e2e/results/{spec}"
        status, output = client.execute(f"cd ${suite} && ${suiteEnvironment} HARNESS_REPORT=/tmp/e2e/{spec}.json {playwright} 2>&1")
        print(output)
        if status != 0:
            failed.append(spec)

    summary = client.succeed("bun ${suite}/test/harness/nixos-vm/report.ts /tmp/e2e/*.json | tee /tmp/e2e/summary.md")
    print("<!-- e2e-summary -->\n" + summary + "<!-- /e2e-summary -->")
    client.copy_from_machine("/tmp/e2e")
    assert failed == [], f"playwright failed on {failed}"
  '';
}

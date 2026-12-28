# Three NixOS nodes: the server runs the page on its real Cockpit over real bluetoothd with a btvirt controller, the
# peer is a second btvirt controller the server pairs with, and the client runs the browser suite (test/e2e) against
# the server with HARNESS_REAL_BLUEZ=1, one playwright run per spec file and one more pairing run per peer agent
# kind, then prints the per-spec table. The server then records that bluetoothd's contract (test/contract/record.py)
# into $out/contract, and the reports go to $out/e2e.
{ pkgs, lib, ... }:

let
  port = 7890;
  origin = "https://server:${toString port}";
  btvirtPort = 45550;
  airPort = 45551;
  # user-account.nix's user; the fixtures preselect administrative access at the login, as the container's root has it
  login = "alice:foobar";
  # What the peer's agent answers blind (yes piped into bluez-simple-agent): a yes/no question, or nothing at all.
  # KeyboardOnly and DisplayOnly would need a passkey typed or read on the peer, so they are not run.
  peerCapabilities = [
    "DisplayYesNo"
    "NoInputNoOutput"
  ];
  notRun = "not run: peer agent kinds KeyboardOnly and DisplayOnly (a passkey to type or read on the peer)";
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
    "HARNESS_SERVER=root@server"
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

        # test/contract/record.py asks this bluetoothd the fake's questions over dbus-python
        environment.systemPackages = [ (pkgs.python3.withPackages (p: [ p.dbus-python ])) ];

        # ssh from the client, for the suite's busctl, systemctl and rfkill (test/e2e/fixtures.ts); the key is minted
        # in the client VM at test time, since the VMs exist for the length of this build and belong to nobody
        services.openssh.enable = true;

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
      environment.systemPackages = [ pkgs.bun ];
      # the server's host key is minted at its first boot, so there is nothing to pin it against
      programs.ssh.extraConfig = ''
        Host server
          StrictHostKeyChecking no
          UserKnownHostsFile /dev/null
          LogLevel ERROR
      '';
      virtualisation.cores = 2;
      virtualisation.memorySize = 4096;
    };
  };

  testScript = ''
    import re
    import shlex
    from itertools import pairwise


    def start_agent(capability):
        """The peer's agent answering every question with yes, registered as its default agent."""
        peer.succeed(f"systemd-run --unit agent-{capability} -E PYTHONUNBUFFERED=1 sh -c '${pkgs.coreutils}/bin/yes yes | ${pkgs.bluez-btvirt.test}/bin/bluez-simple-agent -c {capability}'")
        peer.wait_until_succeeds(f"journalctl -u agent-{capability} | grep -q 'Agent registered'")


    def assert_unbonded(machine):
        """bluetoothctl lists no paired device on `machine`; the command itself must succeed, since an empty reading
        alone decides nothing.
        """
        paired = machine.succeed("bluetoothctl devices Paired")
        assert paired.strip() == "", f"{machine.name} still has a bond: {paired}"


    def forget_all(machine):
        """Every device `machine`'s bluetoothd remembers goes, bond included: its adapter keeps its address across
        the controllers below, and with it its storage.
        """
        for line in machine.succeed("bluetoothctl devices").strip().splitlines():
            machine.succeed(f"bluetoothctl remove {line.split()[1]}")


    def peer_ready(capability, previous=None):
        """The peer's one controller, powered, pairable and discoverable, bonded to nothing, with the agent of
        `capability` registered: on the first call as btproxy brings it up, afterwards on controllers btvirt serves
        afresh on both machines. The address is read as found.
        """
        if previous is not None:
            peer.succeed(f"systemctl stop agent-{previous}")
            forget_all(peer)
            peer.succeed("systemctl stop btproxy")
            # every emulated controller afresh: with the peer's alone replaced, btvirt 5.87 crashed on the next pairing (SIGSEGV in mainloop_run)
            server.succeed("systemctl restart btvirt")
        server.wait_until_succeeds("bluetoothctl list | grep -q Controller")
        server.wait_until_succeeds("ss -Hln4t 'sport = :${toString btvirtPort}' | grep -q .")
        peer.succeed("systemctl start btproxy")
        peer.wait_until_succeeds("bluetoothctl list | grep -q Controller")
        controllers = peer.succeed("bluetoothctl list").strip().splitlines()
        assert len(controllers) == 1, f"the peer lists {controllers}"
        peer.succeed("bluetoothctl power on", "bluetoothctl pairable on", "bluetoothctl discoverable on")
        assert_unbonded(peer)
        start_agent(capability)
        return controllers[0].split()[1]


    def run(spec, capability):
        """One playwright run of a spec file against the server; the run, and its JSON report, carry the capability
        past the first. A red run also prints the context playwright wrote for each failure, the page snapshot
        included when it took one: a red build leaves no result link, so the artifact holds this log alone.
        """
        name = spec if capability == ${builtins.toJSON (lib.head peerCapabilities)} else f"{spec}-{capability}"
        # playwright reads the positional argument as a regular expression over file paths
        spec_file = shlex.quote(re.escape(f"test/e2e/{spec}.spec.ts"))
        environment = f"${suiteEnvironment} HARNESS_PEER_ADDRESS={peer_address} HARNESS_PEER_CAPABILITY={capability} HARNESS_REPORT=/tmp/e2e/{name}.json"
        playwright = f"bun node_modules/.bin/playwright test {spec_file} --output /tmp/e2e/results/{name}"
        status, output = client.execute(f"cd ${suite} && {environment} {playwright} 2>&1")
        print(output)
        if status == 0:
            return []

        print(client.execute(f"tail -n +1 /tmp/e2e/results/{name}/*/error-context.md 2>&1")[1])
        return [name]


    start_all()

    server.wait_for_unit("cockpit.socket")

    capabilities = ${builtins.toJSON peerCapabilities}
    peer_address = peer_ready(capabilities[0])

    client.wait_until_succeeds("curl -k ${origin} -o /dev/null")
    client.succeed('ssh-keygen -q -t ed25519 -N "" -f /root/.ssh/id_ed25519')
    public_key = client.succeed("cat /root/.ssh/id_ed25519.pub").strip()
    server.succeed("mkdir -p -m 700 /root/.ssh", f"echo '{public_key}' >> /root/.ssh/authorized_keys")
    client.wait_until_succeeds("ssh -o BatchMode=yes root@server true")

    failed = []
    for spec in ${builtins.toJSON specs}:
        failed += run(spec, capabilities[0])

    for previous, capability in pairwise(capabilities):
        # the previous kind's run ended with Forget: neither side may hold a bond into the next
        assert_unbonded(server)
        peer_address = peer_ready(capability, previous)
        failed += run("pairing", capability)

    summary = client.succeed("bun ${suite}/test/harness/nixos-vm/report.ts /tmp/e2e/*.json | tee /tmp/e2e/summary.md")
    not_run = ${builtins.toJSON notRun}
    client.succeed(f"printf '%s\n' {shlex.quote(not_run)} >> /tmp/e2e/summary.md")
    print("<!-- e2e-summary -->\n" + summary + not_run + "\n<!-- /e2e-summary -->")
    client.copy_from_machine("/tmp/e2e")

    # the contract recording of this bluetoothd (test/contract/record.py), with the peer the suite paired with; it
    # blocks the radio for a few seconds, forgets the peer and sets the adapter's timeouts, so it runs after the suite
    peer.succeed("bluetoothctl discoverable on")
    server.succeed(f"python3 ${suite}/test/contract/record.py --out /tmp/contract --peer-address {peer_address}")
    server.copy_from_machine("/tmp/contract")
    assert failed == [], f"playwright failed on {failed}"
  '';
}

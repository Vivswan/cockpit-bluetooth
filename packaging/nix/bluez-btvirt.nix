{ bluez }:

bluez.overrideAttrs (previousAttrs: {
  pname = "bluez-btvirt";

  configureFlags = previousAttrs.configureFlags ++ [ "--enable-testing" ];

  postInstall = previousAttrs.postInstall + ''
    install -Dm755 emulator/btvirt $out/bin/btvirt
  '';
})

# Changelog

## [1.1.1](https://github.com/Vivswan/cockpit-bluetooth/compare/v1.1.0...v1.1.1) (2026-12-28)


### Bug Fixes

* **pairing:** the notices name the device as its row does ([#24](https://github.com/Vivswan/cockpit-bluetooth/issues/24)) ([3bba2d7](https://github.com/Vivswan/cockpit-bluetooth/commit/3bba2d7779cbc299b186c7a3c793bc36dfbecbd9))

## [1.1.0](https://github.com/Vivswan/cockpit-bluetooth/compare/v1.0.0...v1.1.0) (2026-12-18)


### Features

* **i18n:** the page in Simplified Chinese, Traditional Chinese and Hindi ([40a6db0](https://github.com/Vivswan/cockpit-bluetooth/commit/40a6db0952cf9efb37dc7ef81c3a7183346cf227))

## 1.0.0 (2026-12-17)


### Features

* **adapter:** page shell, adapter card, scan bar ([0aef728](https://github.com/Vivswan/cockpit-bluetooth/commit/0aef7281567e2b2327a48a4f6036ef40ad9090c9))
* **adapter:** the page's scan runs five minutes ([98e1690](https://github.com/Vivswan/cockpit-bluetooth/commit/98e1690127b425592a4e002c3f3d2d3e814351c2))
* **bluez:** d-bus client, types, errors, decoders ([868a0e0](https://github.com/Vivswan/cockpit-bluetooth/commit/868a0e009f870fe36fd27d73588d391421204b2d))
* **dev:** battery and signal sliders, the fault picks, incoming pairing rows ([bd9e05d](https://github.com/Vivswan/cockpit-bluetooth/commit/bd9e05d4b640b08065365504d0c8b51c4dc09f36))
* **dev:** bun run dev with the control panel ([c423c22](https://github.com/Vivswan/cockpit-bluetooth/commit/c423c22d58e588b9aa2de2b60e9ce7485fcde3a9))
* **devices:** details drawer ([9d62521](https://github.com/Vivswan/cockpit-bluetooth/commit/9d625215d62056ceb616048aacb69312ad2f064f))
* **devices:** list, rows, actions ([606638f](https://github.com/Vivswan/cockpit-bluetooth/commit/606638f7899914ae04c697c575493dcc7bd2bed5))
* **devices:** one table for both groups ([615d854](https://github.com/Vivswan/cockpit-bluetooth/commit/615d8546b0712fab0d5c5f66d55ab06f4cb4ff7f))
* **devices:** paired and other devices in two cards, the scan with the other devices ([01fe9a7](https://github.com/Vivswan/cockpit-bluetooth/commit/01fe9a79e1d51957d874b268b0114d50a2744d94))
* **devices:** the drawer's service actions under an Advanced expander ([ad49a82](https://github.com/Vivswan/cockpit-bluetooth/commit/ad49a8232ad5945351426a6abb72f0df238ce3cd))
* **devices:** wire the details drawer and unblock into the page ([c841598](https://github.com/Vivswan/cockpit-bluetooth/commit/c841598407d9869444d554e67e5f2903eef512fe))
* **dev:** page-state rows: service stopped, radio switched off, bluetooth not installed ([4207420](https://github.com/Vivswan/cockpit-bluetooth/commit/4207420f2c77a564c188e9220a0dc6da7195ac2b))
* **fake-bluez:** the armed PIN is the one a PIN prompt pairs on ([b57546a](https://github.com/Vivswan/cockpit-bluetooth/commit/b57546a218a8e0a2f4deaf430f03639d587e85c7))
* **host:** rfkill unblock ([1708b31](https://github.com/Vivswan/cockpit-bluetooth/commit/1708b31b501ede04a3252a432d32bf02e0b46088))
* **host:** service, install offer, rfkill state ([818d2e1](https://github.com/Vivswan/cockpit-bluetooth/commit/818d2e16a394a1931ed6288d01dfeae0a8d9a77e))
* **nix:** package, module and flake ([f21f926](https://github.com/Vivswan/cockpit-bluetooth/commit/f21f926464ca55c7030d7f143f696ee37ef02893))
* page skeleton and test harness ([315f111](https://github.com/Vivswan/cockpit-bluetooth/commit/315f1115c59d2247ff1291621de71a11109fc899))
* **pairing:** agent helper and protocol ([b8649cb](https://github.com/Vivswan/cockpit-bluetooth/commit/b8649cb2c63e6c1513ba70ee351c13b230856aa2))
* **pairing:** dialogs and provider ([cd8aee7](https://github.com/Vivswan/cockpit-bluetooth/commit/cd8aee7a66ee88c8e9bed1010109e9e460747239))
* **pairing:** wire the pairing provider into the page ([f572641](https://github.com/Vivswan/cockpit-bluetooth/commit/f5726419d06212f9f0d3a138b5908b0b1fdef1de))


### Bug Fixes

* **adapter:** name a scan another program started ([b460621](https://github.com/Vivswan/cockpit-bluetooth/commit/b460621ddbac69bef7a13f5433d9715b8bfea742))
* **adapter:** no Try again on a failed scan start while the adapter is off ([97fcfc5](https://github.com/Vivswan/cockpit-bluetooth/commit/97fcfc578ade8c28eb8836a829a95341ae71e3b0))
* **adapter:** the settings line up, the picker keeps the title, and View logs is one link ([588f280](https://github.com/Vivswan/cockpit-bluetooth/commit/588f2802cb3f0424e5eb3a614ad24ffc3096640e))
* **adapter:** the settings summary leaves with the power, and a spinner turns while scanning ([f984530](https://github.com/Vivswan/cockpit-bluetooth/commit/f9845307b30f5d4d05b79ef00e4ad2675c157772))
* **bluez:** follow an owner that appears after a failed first read ([f10dd0a](https://github.com/Vivswan/cockpit-bluetooth/commit/f10dd0a17fb07054039835a9b3cafc46c3e40678))
* **bluez:** name three more services ([557daaf](https://github.com/Vivswan/cockpit-bluetooth/commit/557daafdd8a07d4fc4099d7a95559cd916d889b3))
* **bluez:** the decoders carry the words the page shows ([49ab6cb](https://github.com/Vivswan/cockpit-bluetooth/commit/49ab6cbd7698eb87d93d2817141b518792b32d27))
* **containers:** pull the official base images from the AWS public mirror ([3e51150](https://github.com/Vivswan/cockpit-bluetooth/commit/3e51150c0ec3f8a6e8de4e3a291c6f6baefbefd9))
* declare the page language ([464c904](https://github.com/Vivswan/cockpit-bluetooth/commit/464c904a185ba2c7916bfa414994611968821ded))
* **dev:** a failed press answers with a pointer, the calls pane carries the error ([39a5dd8](https://github.com/Vivswan/cockpit-bluetooth/commit/39a5dd8e10e57593c3c6d4d0ccfb86a6e4454d9e))
* **devices:** a long name keeps one line, cut to an ellipsis, in the row and the details title ([213e7fc](https://github.com/Vivswan/cockpit-bluetooth/commit/213e7fce7e398954ab394e4eec5209ee6d620a9b))
* **devices:** columns, stacked cells, the toolbar and the name cell hold their shape ([275e918](https://github.com/Vivswan/cockpit-bluetooth/commit/275e918dd7f22732585613c728314a563404464d))
* **devices:** name the vendor from the SIG company id ([afefca0](https://github.com/Vivswan/cockpit-bluetooth/commit/afefca009fd9457707681499347eb0d36e3cffe3))
* **devices:** one width for the main action buttons, and one Device column width in both cards ([3df9e06](https://github.com/Vivswan/cockpit-bluetooth/commit/3df9e06951e9ac45353ad706c061f05edbf92a9f))
* **devices:** the details drawer sits beside the table from the md width ([8f8c636](https://github.com/Vivswan/cockpit-bluetooth/commit/8f8c6363d9b23c32dfae1e016256f7cbb7209c9d))
* **devices:** the row's button takes the width of the labels shown at rest ([7693bc9](https://github.com/Vivswan/cockpit-bluetooth/commit/7693bc95db77c8a6217fdbec2246a2e0c5b62ac6))
* **devices:** the stacked row's actions take a row of their own under its cells ([6a13b8b](https://github.com/Vivswan/cockpit-bluetooth/commit/6a13b8b64fc68f24475e91c501c9da06bdf4f245))
* **devices:** translate the service names at render ([9829b72](https://github.com/Vivswan/cockpit-bluetooth/commit/9829b72f839e8a80a3a9b5d95d100c94df22c7fc))
* **dev:** the deadline line excludes completed removals by ID ([5041987](https://github.com/Vivswan/cockpit-bluetooth/commit/50419875fec57bae8386152782a51f5b598f40b8))
* **dev:** the panel's websocket follows the page's scheme ([47d37e1](https://github.com/Vivswan/cockpit-bluetooth/commit/47d37e1d22727de0a7baaadd0d1703c8ba4d34d8))
* **fake-bluez:** answer ConnectProfile as bluetoothd does ([7f33800](https://github.com/Vivswan/cockpit-bluetooth/commit/7f33800de3182b2bdff000be6e8a36581e47564b))
* **fake-bluez:** discoverability goes with the power and with its timeout ([2e8a5cb](https://github.com/Vivswan/cockpit-bluetooth/commit/2e8a5cb2b904ca93460b7c909c9df9a6f9b4f6e6))
* **fake-bluez:** drop the template's misplaced methods from the root ([8d251b4](https://github.com/Vivswan/cockpit-bluetooth/commit/8d251b4be34b71036407eaed3fddac3a0871f723))
* **fake-bluez:** every device carries Bonded and CablePairing ([e626602](https://github.com/Vivswan/cockpit-bluetooth/commit/e626602f805c39147721ebe5a489dd3f279541ce))
* **fuzz:** one report per failing property, with the error message ([626d62d](https://github.com/Vivswan/cockpit-bluetooth/commit/626d62d7c86de00d85d0528156c14980c4cbe031))
* **harness:** a session bus for the bridge ([32e29e8](https://github.com/Vivswan/cockpit-bluetooth/commit/32e29e8c16d891286845ca99017b706683effb1b))
* **harness:** exact heading match in the vm driver ([953de7e](https://github.com/Vivswan/cockpit-bluetooth/commit/953de7e40df3965ef239c425215fc89798d92921))
* **harness:** keep the container log and the bus warnings when a spec dies ([d846917](https://github.com/Vivswan/cockpit-bluetooth/commit/d8469177287eac85c3de4241ab5c78d80dc7bfca))
* **harness:** pick the admin group before creating the login user ([7213cbf](https://github.com/Vivswan/cockpit-bluetooth/commit/7213cbfe6cd522b8a008c1db96eb254a724a27b4))
* **harness:** retry the apt steps of the image builds ([1bfa446](https://github.com/Vivswan/cockpit-bluetooth/commit/1bfa446954a232352f0ffa0d4c2a96842498edf4))
* **host:** one shape for the empty-state titles and the progress captions ([3ea5085](https://github.com/Vivswan/cockpit-bluetooth/commit/3ea5085642a4bd4ddaca35f6d9bd52ca82be3eb3))
* **host:** read the radio switch again while the adapter is off ([41be736](https://github.com/Vivswan/cockpit-bluetooth/commit/41be7362575dff75ba0893e07bc79223270b427e))
* **host:** the unblock alert sits one gutter under the radio-off banner ([98d99b3](https://github.com/Vivswan/cockpit-bluetooth/commit/98d99b39e1543604e3ac790675343ae527f8d24a))
* **i18n:** labels held at module scope translate when they are used ([11f3234](https://github.com/Vivswan/cockpit-bluetooth/commit/11f32347fd258059b41579be6d9705aaecef61c8))
* **lint:** carry the pairing fake's threshold exemption in pyproject ([5bb6d8f](https://github.com/Vivswan/cockpit-bluetooth/commit/5bb6d8ffdfd10ef88f827fad9d961dd330d4e0d1))
* **nix:** pin bun deps to the skeleton lockfile and start btproxy after btvirt listens ([c7cec84](https://github.com/Vivswan/cockpit-bluetooth/commit/c7cec848977c00c0f0f196dda98981542bb9202f))
* **nix:** refresh the bun dependency hash ([557b4f6](https://github.com/Vivswan/cockpit-bluetooth/commit/557b4f68c71158866ec10cf805cddeb8be563bd9))
* **nix:** vendor pkg/lib from the pinned cockpit commit ([6b56031](https://github.com/Vivswan/cockpit-bluetooth/commit/6b56031b5f3d955009e6c28b1024d2a283098a8e))
* **pairing:** a pair finishing before its alias read names the device by its address ([5bb6c1f](https://github.com/Vivswan/cockpit-bluetooth/commit/5bb6c1f38c5aae3b5fb1343c113761b40f0f37fe))
* **pairing:** the prompts call a nameless device by its address, as its row does ([77fb415](https://github.com/Vivswan/cockpit-bluetooth/commit/77fb415a5e8d0fdb93e79dd2289e528ff15eae40))
* **pairing:** the prompts open at the top, answer first, and set addresses in monospace ([58bc3f9](https://github.com/Vivswan/cockpit-bluetooth/commit/58bc3f9b92f497be2d89edb063525b432ec0c5df))
* **style:** keep the drawer's row from scrolling when the details title takes focus ([fa5013b](https://github.com/Vivswan/cockpit-bluetooth/commit/fa5013b7cf7d1c6392ba93673cae6c435f84de25))
* **style:** load the PatternFly utilities the page uses ([3996e9a](https://github.com/Vivswan/cockpit-bluetooth/commit/3996e9aae62b125bc01599e02cd25a447499228d))
* **style:** the adapter's address under its name, and the kind badge's gap ([e1e9ea2](https://github.com/Vivswan/cockpit-bluetooth/commit/e1e9ea2ff2e6be34d0683cfe5692ff0b89c67f3d))
* **test:** keep bun's runtime globals under the shared dom preload ([726ad3b](https://github.com/Vivswan/cockpit-bluetooth/commit/726ad3b71aad0a8e4349c638d83c9fea11fdcdd6))
* **test:** run the fake scripts with the test interpreter ([891b363](https://github.com/Vivswan/cockpit-bluetooth/commit/891b363523f53c1b68633b3d5d310e78450cb603))


### Documentation

* **readme:** screenshot, troubleshooting rows and the package test lines ([8fe2e94](https://github.com/Vivswan/cockpit-bluetooth/commit/8fe2e94944980d7fb5b3f49bf44e1511d95b8be9))

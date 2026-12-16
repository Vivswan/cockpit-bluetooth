// One document for the whole unit run, bun's documented happy-dom setup, loaded through bunfig.toml's preload. A file
// registering its own DOM cannot give it back whole: happy-dom's unregister removes the string-keyed globals alone,
// and React's act flag has no owner to clear it, so the next file inherits both.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

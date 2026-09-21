import { installHistorySaveGuard } from "./lib/history-save-guard";

// Window popstate listeners run in registration order, even with capture.
// Register synchronously before Next's listener can unmount an unsaved editor.
installHistorySaveGuard();

interface SaveGuard {
  hasPendingChanges: () => boolean;
  save: (destination: string) => Promise<boolean>;
  onNavigate?: (destination: string) => void;
}

let activeGuard: SaveGuard | null = null;

export function registerHistorySaveGuard(guard: SaveGuard) {
  activeGuard = guard;
  return () => { if (activeGuard === guard) activeGuard = null; };
}

// Track entries before hydration, before any editor is opened. Unlike a
// sentinel pushState, indices preserve Forward and multi-entry history jumps.
export function installHistorySaveGuard() {
  const history = window.history;
  const key = "__tistoryStudioHistory";
  const existing = history.state?.[key] as { scope?: string; index?: number } | undefined;
  const reusable = typeof existing?.scope === "string" && Number.isInteger(existing.index);
  const scope = reusable ? existing.scope! : crypto.randomUUID();
  const originalPush = history.pushState;
  const originalReplace = history.replaceState;
  let disposed = false;
  let index = reusable ? existing.index! : 0;
  let lastUrl = window.location.href;
  let lastState = history.state;
  let blocked: {
    origin: number; target: number; targetUrl: string; guard: SaveGuard;
    saving: boolean; result: boolean | null; replaying: boolean;
  } | null = null;

  const entryIndex = (state: Record<string, unknown> | null): number | null => {
    const marker = state?.[key] as { scope?: string; index?: number } | undefined;
    return marker?.scope === scope && Number.isInteger(marker.index) ? marker.index! : null;
  };
  const push: History["pushState"] = function(data, unused, url) {
    if (disposed) return originalPush.call(history, data, unused, url);
    const next = index + 1;
    originalPush.call(history, { ...data, [key]: { scope, index: next } }, unused, url);
    index = next;
    lastUrl = window.location.href;
    lastState = history.state;
    blocked = null;
  };
  const replace: History["replaceState"] = function(data, unused, url) {
    if (disposed) return originalReplace.call(history, data, unused, url);
    const previousUrl = window.location.href;
    originalReplace.call(history, { ...data, [key]: { scope, index } }, unused, url);
    lastUrl = window.location.href;
    lastState = history.state;
    if (window.location.href !== previousUrl) blocked = null;
  };
  history.pushState = push;
  history.replaceState = replace;
  replace(history.state, "");

  const resume = () => {
    const pending = blocked;
    if (!pending || entryIndex(history.state) !== pending.origin || pending.replaying) return;
    if (pending.guard !== activeGuard || pending.result === false) {
      blocked = null;
    } else if (pending.result === true) {
      pending.replaying = true;
      history.go(pending.target - pending.origin);
    } else if (!pending.saving) {
      pending.saving = true;
      void pending.guard.save(pending.targetUrl).catch(() => false).then((saved) => {
        if (disposed || blocked !== pending) return;
        pending.result = saved;
        resume();
      });
    }
  };

  const onPopState = (event: PopStateEvent) => {
    const target = entryIndex(event.state);
    if (target === null) {
      // Native fragment links create entries without calling pushState. Tag
      // them in place so later history.go distances still count every entry.
      const previous = new URL(lastUrl);
      const current = new URL(window.location.href);
      if (previous.origin === current.origin && previous.pathname === current.pathname &&
          previous.search === current.search && previous.hash !== current.hash) {
        index++;
        replace(lastState, "");
      }
      return;
    }
    if (blocked && blocked.guard !== activeGuard) blocked = null;
    if (blocked?.result === true && target === blocked.target && !blocked.guard.hasPendingChanges()) {
      blocked = null;
    } else if (blocked) {
      event.stopImmediatePropagation();
      if (target === blocked.origin) {
        resume();
      } else {
        blocked.replaying = false;
        // An edit arriving after a successful flush needs another flush.
        if (blocked.result === true) { blocked.result = null; blocked.saving = false; }
        history.go(blocked.origin - target);
      }
      return;
    } else if (activeGuard?.hasPendingChanges() && target !== index) {
      // popstate is not cancelable. Restore the entry without letting Next
      // unmount the editor, then replay the traversal only after saving succeeds.
      event.stopImmediatePropagation();
      blocked = { origin: index, target, targetUrl: window.location.href, guard: activeGuard, saving: false, result: null, replaying: false };
      history.go(index - target);
      return;
    }
    index = target;
    lastUrl = window.location.href;
    lastState = history.state;
    activeGuard?.onNavigate?.(lastUrl);
  };
  window.addEventListener("popstate", onPopState, true);
  return () => {
    disposed = true;
    blocked = null;
    window.removeEventListener("popstate", onPopState, true);
    if (history.pushState === push) history.pushState = originalPush;
    if (history.replaceState === replace) history.replaceState = originalReplace;
  };
}

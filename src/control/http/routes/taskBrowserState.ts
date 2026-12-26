import type { TabRecord } from "../../browser/tabs.js";
import type { AppContext } from "../../context.js";
import { MAC_SHELL_TOOLS } from "../../macShell.js";

/** What a task's card shows of its browser and phone. */
export function taskBrowserState(context: AppContext) {
  const { db } = context;

  // -------------------------------------------------------- conversations

  // One read of the tab record shows, per task, whether it has tabs, is waiting for
  // the person in the browser, or is being driven by the person right now.
  // A task feed must not wait on a slow sandbox: past two seconds it shows tasks without browser state.
  const MAC_SHELL_TOOL_NAMES = new Set(MAC_SHELL_TOOLS.map((tool) => tool.name));
  // A task card shows the phone while it is the device its agent used last: an execution
  // conversation carries on across related tasks, and once the agent is back in a browser
  // (or the Mac's Chrome), a wait is about that browser, not the phone.
  const usedPhone = (conversationId: string): boolean => {
    if (!context.phone) return false;
    const calls = db.prepare(`SELECT payload FROM events WHERE conversation_id=? AND type='item/started' AND (payload LIKE '%"server":"aio_phone"%' OR payload LIKE '%"server":"aio_tabs"%' OR payload LIKE '%"server":"aio_mac_native"%') ORDER BY id DESC`).iterate(conversationId) as Iterable<{ payload: string }>;
    for (const { payload } of calls) {
      const item = (JSON.parse(payload) as { item?: { server?: string; tool?: string } }).item;
      // aio_phone: tasks from before the Mac's tools were one server.
      if (item?.server === "aio_phone" || item?.tool?.startsWith("mobile_")) return true;
      // The Mac's terminal is neither a phone nor a browser.
      if (item?.server === "aio_mac_native" && MAC_SHELL_TOOL_NAMES.has(item.tool ?? "")) continue;
      return false;
    }
    return false;
  };
  // A sign-in the vault is doing by itself is not asked of the person: its tab shows as the agent's, working.
  const personal = <T extends TabRecord>(tab: T): T => (tab.request && context.vaultSigningIn?.(tab) ? { ...tab, request: null } : tab);
  const browserState = async (userId: string) => {
    const tabs = (context.tabs ? await Promise.race([context.tabs.list().catch(() => []), new Promise<[]>((r) => setTimeout(() => r([]), 2000).unref())]) : []).map(personal);
    const byKey = new Map<string, typeof tabs>();
    for (const tab of tabs) byKey.set(tab.key, [...(byKey.get(tab.key) ?? []), tab]);
    const asking = [...byKey].filter(([, own]) => own.some((t) => t.request && t.holder === "ai")).map(([key]) => key);
    const decorate = <T extends { mergedInto?: string | null; conversationId: string }>(found: T) => {
      const phoned = !found.mergedInto && usedPhone(found.conversationId) ? { ...found, phone: true } : found;
      // The page it works in on the AI's Chrome on the user's Mac, if any (UserBrowserGateway).
      const userBrowser = phoned.mergedInto ? null : context.userBrowser?.view(userId, phoned.conversationId);
      const task = userBrowser ? { ...phoned, userBrowser } : phoned;
      const own = task.mergedInto ? undefined : byKey.get(task.conversationId);
      if (!own?.length) {
        // Its tab is closed now: the page it last showed stays on the card, to be opened again.
        const last = task.mergedInto ? null : context.tabs?.lastPage?.(task.conversationId);
        return last ? { ...task, browser: { tabs: 0, request: null, human: false, last } } : task;
      }
      const requested = own.find((t) => t.request && t.holder === "ai");
      return { ...task, browser: { tabs: own.length, request: requested?.request?.reason ?? null, human: own.some((t) => t.holder === "human") } };
    };
    return { asking, decorate };
  };
  return { personal, browserState };
}

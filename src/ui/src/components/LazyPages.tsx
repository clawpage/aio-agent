import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import { InlineLoading } from "./Brand";
import { t } from "../i18n";

type Pages = typeof import("./pages");

/**
 * The pages beyond the main session (pages.ts), fetched once the console is on screen. A connection that
 * drops the file is asked again, more slowly each time: a page that waits shows the loading mark, and
 * nothing already on screen is lost.
 */
let loading: Promise<Pages> | null = null;
function pages(): Promise<Pages> {
  loading ??= (async () => {
    // After a deploy that removed the file, main.tsx loads the deployed console instead.
    let got: Pages | null = await import("./pages").catch(() => null);
    // The browser remembers that this address failed: each next try asks for the file (named in the page, vite.config.ts) under another.
    const file = document.querySelector<HTMLMetaElement>('meta[name="aio-pages"]')?.content;
    for (let wait = 1000, n = 1; ; wait = Math.min(wait * 2, 15_000), n++) {
      if (got) return got;
      await new Promise((r) => setTimeout(r, wait));
      if (file) got = await import(/* @vite-ignore */ `${file}?retry=${n}`).then((m) => m as Pages, () => null);
    }
  })();
  return loading;
}

const PageWaiting = () => <div className="page-waiting"><InlineLoading label={t.common.loading} /></div>;

function page<P extends object>(pick: (all: Pages) => ComponentType<P>, waiting: (props: P) => ReactNode = () => <PageWaiting />) {
  const Page = lazy(async () => ({ default: pick(await pages()) })) as unknown as ComponentType<P>;
  return (props: P) => <Suspense fallback={waiting(props)}><Page {...props} /></Suspense>;
}

export const AnalyticsDashboard = page((all) => all.AnalyticsDashboard);
export const Chat = page((all) => all.Chat);
export const ClawpageList = page((all) => all.ClawpageList);
export const FileLibrary = page((all) => all.FileLibrary);
export const KnowledgeList = page((all) => all.KnowledgeList);
export const LegacyApp = page((all) => all.LegacyApp);
export const MemberSettings = page((all) => all.MemberSettings);
export const ScheduleList = page((all) => all.ScheduleList);
export const Settings = page((all) => all.Settings);
export const TaskList = page((all) => all.TaskList);
export const VaultList = page((all) => all.VaultList);
/** Always there, over the page once opened: waiting shows only while it is open. */
export const Workspace = page((all) => all.Workspace, (props) => (props.open ? <PageWaiting /> : null));

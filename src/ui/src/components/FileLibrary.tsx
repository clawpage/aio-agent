import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import type { FileMessage } from "../types";
import { FILE_SHELVES, fileShelf, libraryFiles, type FileShelf, type LibraryFile } from "../fileLibrary";
import { FileCard } from "./FileCard";
import { FilePreview } from "./FilePreview";
import { PopupPresence } from "./PopupMotion";
import { EmptyState, ListSkeleton, LoadError, PageHead } from "./Page";
import { InlineLoading } from "./Brand";
import { MessageTime, useDisplayClock } from "./MessageTime";
import { dateBucket } from "../taskGroups";
import { t } from "../i18n";

/**
 * Every file the AI made in the main session in one place, newest first and by day, on a few
 * shelves by type and searchable by its name or the task it came from. The server sends the messages that hold files a page at a time; the next
 * page is asked for as the end of the list scrolls into view (and keeps coming
 * while a shelf or a search has too few to fill the screen). Coming back to the page reads it
 * again from the top, so a file from a reply just finished is there.
 */
export function FileLibrary({ active, onOpenTask, onOpenLink, onOpenFileInBrowser, onStart, onExpired }: {
  active: boolean;
  onOpenTask: (taskId: string) => void;
  onOpenLink: (url: string) => void;
  onOpenFileInBrowser?: (path: string) => void;
  /** To the main session, where files are asked for. */
  onStart: () => void;
  onExpired: () => void;
}) {
  const [shelf, setShelf] = useState<FileShelf>("all");
  const [query, setQuery] = useState("");
  const [messages, setMessages] = useState<FileMessage[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const seq = useRef(0);
  /** The page last asked for: retried as it was after a failure. */
  const asked = useRef<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  const fetchPage = useCallback(async (before: number | null) => {
    const ticket = ++seq.current;
    asked.current = before;
    setLoading(true);
    try {
      const page = await api.mainFiles(before ?? undefined);
      if (ticket !== seq.current) return;
      setMessages((old) => before === null ? page.messages : [...old, ...page.messages]);
      setNext(page.nextBefore);
      setLoaded(true);
      setError(null);
    } catch (err) {
      if (ticket !== seq.current) return;
      if (err instanceof ApiError && err.status === 401) onExpired();
      setError(err instanceof Error ? err.message : t.library.loadFailed);
    } finally {
      if (ticket === seq.current) setLoading(false);
    }
  }, [onExpired]);

  useEffect(() => { if (active) void fetchPage(null); }, [active, fetchPage]);

  const state = useRef({ next, loading, error });
  state.current = { next, loading, error };
  const more = useCallback(() => {
    const s = state.current, box = scroller.current, end = sentinel.current;
    if (!active || s.next === null || s.loading || s.error || !box || !end) return;
    if (end.getBoundingClientRect().top - box.getBoundingClientRect().bottom < 400) void fetchPage(s.next);
  }, [active, fetchPage]);
  useEffect(() => {
    const box = scroller.current, end = sentinel.current;
    if (!box || !end) return;
    const observer = new IntersectionObserver(() => more(), { root: box, rootMargin: "0px 0px 400px 0px" });
    observer.observe(end);
    return () => observer.disconnect();
  }, [more]);
  // A shelf with few files leaves the end in view without a scroll: keep filling.
  useEffect(() => { if (!loading) more(); }, [messages, next, loading, shelf, query, more]);

  const files = useMemo(() => libraryFiles(messages), [messages]);
  const now = useDisplayClock();
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files.filter((file) => (shelf === "all" || fileShelf(file.kind) === shelf)
      && (!q || [file.name, file.title, file.taskTitle].some((text) => text?.toLowerCase().includes(q))));
  }, [files, shelf, query]);
  const days = useMemo(() => {
    const groups = new Map<string, { label: string; files: LibraryFile[] }>();
    for (const file of shown) {
      const { key, label } = dateBucket(file.at, now);
      const group = groups.get(key);
      if (group) group.files.push(file); else groups.set(key, { label, files: [file] });
    }
    return [...groups];
  }, [shown, now]);
  const grid = shelf === "images";
  const source = (file: LibraryFile) => <div className="library-source muted tiny">
    <button type="button" className="library-task" onClick={() => onOpenTask(file.taskId)} title={t.library.openTask(file.taskTitle)} aria-label={t.library.openTask(file.taskTitle)}>{file.taskTitle}</button>
    <MessageTime at={file.at} now={now}/>
  </div>;

  return <section className="library-page" aria-label={t.library.title}>
    <PageHead title={t.library.title} note={t.library.sub}/>
    <div className="task-list-scroll" ref={scroller}>
      {!loaded && !error && <ListSkeleton label={t.library.loading}/>}
      {loaded && files.length === 0 && next === null && !error && <EmptyState icon="files" title={t.library.emptyTitle} action={<button type="button" className="primary" onClick={onStart}>{t.common.toMain}</button>}>{t.library.emptyBody}</EmptyState>}
      {files.length > 0 && <div className="task-list-tools">
        <div className="task-filters" role="group" aria-label={t.library.shelfGroup}>{FILE_SHELVES.map((id) => <button key={id} type="button" className="task-filter" aria-pressed={shelf === id} onClick={() => setShelf(id)}>{t.library.shelves[id]}</button>)}</div>
        <input type="search" className="task-search" placeholder={t.library.search} aria-label={t.library.search} value={query} onChange={(event) => setQuery(event.target.value)}/>
      </div>}
      {files.length > 0 && shown.length === 0 && next === null && !loading && <EmptyState title={query.trim() ? t.library.noMatch : t.library.shelfEmpty}/>}
      {shown.length > 0 && <div data-testid="library-files">{days.map(([key, day]) => <section key={key} className="task-group" aria-label={day.label}>
        <h3 className="task-group-head">{day.label}</h3>
        <ul className={grid ? "library-grid" : "library-list"}>
          {day.files.map((file) => <li key={file.path} className="library-item" data-path={file.path}>
            <FileCard path={file.path} name={file.name} title={file.title} kind={file.kind} onOpen={setPreview} media={grid} aside={source(file)}/>
            {grid && source(file)}
          </li>)}
        </ul>
      </section>)}</div>}
      {error && <LoadError text={error} busy={loading} onRetry={() => void fetchPage(asked.current)}/>}
      <div ref={sentinel} className="task-list-end" aria-live="polite">{loading && loaded ? <span className="muted tiny"><InlineLoading label={t.library.loading}/></span> : shown.length > 0 && next === null ? <span className="muted tiny">{t.library.noMore}</span> : null}</div>
    </div>
    <PopupPresence>{preview && <FilePreview path={preview} onClose={() => setPreview(null)} onOpenLink={onOpenLink} onOpenInBrowser={onOpenFileInBrowser}/>}</PopupPresence>
  </section>;
}

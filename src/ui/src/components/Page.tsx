import type { ReactNode } from "react";
import { t } from "../i18n";
import { NavIcon, type NavIconName } from "./NavIcon";

/** The bar every page starts with: its name, a quiet word on its state, and what can be done from here. */
export function PageHead({ title, id, note, children }: { title: string; id?: string; note?: ReactNode; children?: ReactNode }) {
  return <header className="chat-head">
    <div className="chat-title"><h2 id={id}>{title}</h2>{note && <span className="task-list-sub muted tiny">{note}</span>}</div>
    {children && <div className="chat-head-actions">{children}</div>}
  </header>;
}

/** Nothing here yet: what this page is for and, where there is one, the way to a first entry. */
export function EmptyState({ icon, title, children, action }: { icon?: NavIconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty">
    {icon && <span className="empty-icon" aria-hidden="true"><NavIcon name={icon}/></span>}
    <h3>{title}</h3>
    {children && <p>{children}</p>}
    {action && <div className="empty-action">{action}</div>}
  </div>;
}

/** Something could not be read: what went wrong, and trying again. */
export function LoadError({ text, onRetry, busy }: { text: string; onRetry?: () => void; busy?: boolean }) {
  return <div className="banner error" role="alert"><span>{text}</span>
    {onRetry && <button type="button" disabled={busy} onClick={onRetry}>{t.common.retry}</button>}
  </div>;
}

/** The shape of a list on its way: quiet cards where the rows will be. */
export function ListSkeleton({ label, rows = 3 }: { label: string; rows?: number }) {
  return <div className="list-skeleton" role="status" aria-label={label}>
    {Array.from({ length: rows }, (_, i) => <span key={i} aria-hidden="true"/>)}
  </div>;
}

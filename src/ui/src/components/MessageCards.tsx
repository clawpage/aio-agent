import { useMemo } from "react";
import { FileCard } from "./FileCard";
import { ShareCard } from "./ShareCard";
import { extractShareLinks } from "../shareLinks";
import { VideoEmbed } from "./VideoEmbed";
import { extractVideoLinks } from "../videoLinks";
import { extractFileRefs, attachmentRefs, embedMediaLinks } from "../fileRefs";

/**
 * Cards for the workspace files one agent message points at, the share pages it
 * links to, and players for the YouTube and Bilibili videos it links to.
 *
 * Extraction is memoised on the message text: an incremental `stream.delta`
 * appends text, so React reconciles the existing cards (keyed by path) instead of
 * rebuilding the list — the cards never flicker or reset mid-stream. Extraction
 * itself is pure, so a delta that adds no new reference produces the same array.
 */
export function MessageFileCards({ text, onOpen, onOpenLink }: { text: string; onOpen: (path: string) => void; onOpenLink?: (url: string) => void }) {
  // Embedded images, videos and audio already show inside the message; everything else gets a card.
  const refs = useMemo(() => extractFileRefs(embedMediaLinks(text)).filter((ref) => !(ref.image && (ref.kind === "image" || ref.kind === "video" || ref.kind === "audio"))), [text]);
  const shares = useMemo(() => extractShareLinks(text), [text]);
  const videos = useMemo(() => extractVideoLinks(text), [text]);
  if (refs.length === 0 && shares.length === 0 && videos.length === 0) return null;
  return (
    <>
      {videos.length > 0 && (
        <div className="video-embeds" data-testid="message-videos">
          {videos.map((video) => <VideoEmbed key={video.key} video={video} />)}
        </div>
      )}
      {shares.length > 0 && (
        <div className="share-cards" data-testid="message-share-cards">
          {shares.map((link) => <ShareCard key={link.url} link={link} onOpenLink={onOpenLink} />)}
        </div>
      )}
      {refs.length > 0 && (
        <div className="file-cards" data-testid="message-file-cards">
          {refs.map((ref) => (
            <FileCard key={ref.path} path={ref.path} name={ref.name} title={ref.title} kind={ref.kind} onOpen={onOpen} />
          ))}
        </div>
      )}
    </>
  );
}

/** Cards for the files attached to a user turn (uploaded or pasted paths). */
export function AttachmentCards({
  attachments,
  onOpen,
}: {
  attachments: ReadonlyArray<{ path?: string; name?: string; kind?: string }>;
  onOpen: (path: string) => void;
}) {
  const refs = useMemo(() => attachmentRefs(attachments), [attachments]);
  if (refs.length === 0) return null;
  // What the person sent reads like a chat app: pictures as pictures, other files as cards below them.
  const images = refs.filter((ref) => ref.kind === "image"), files = refs.filter((ref) => ref.kind !== "image");
  return (
    <div className="file-cards sent" data-testid="message-attachment-cards">
      {images.length > 0 && (
        <div className="sent-media" data-count={Math.min(images.length, 4)}>
          {images.map((ref) => <FileCard key={ref.path} path={ref.path} name={ref.name} title={ref.title} kind={ref.kind} onOpen={onOpen} media />)}
        </div>
      )}
      {files.map((ref) => (
        <FileCard key={ref.path} path={ref.path} name={ref.name} title={ref.title} kind={ref.kind} onOpen={onOpen} />
      ))}
    </div>
  );
}

import type { gadget as zh } from "../zh/gadget";

export const gadget: typeof zh = {
  unboundTitle: "The gadget has no account of its own",
  emptyHint: "Say something to the gadget and the exchange shows up here.",
  fallbackTitle: "Voice gadget",
  subtitle: "Voice gadget conversations · Read-only",
  logLabel: (title: string) => `Conversation with ${title}`,
  readFailed: "Couldn't load conversations",
  loading: "Loading conversations…",
  unbound: "Its messages are in the main chat. Once it is bound to its own account, they show here instead.",
  empty: "No conversations yet.",
  loadingOlder: "Loading…",
  loadOlder: "Load earlier conversations",
  failed: {
    failed: "Reply failed",
    unknown: "Result unknown",
    interrupted: "Stopped",
  },
  noReply: "No reply",
  errorDetail: (error: string) => `: ${error}`,
  answering: "Replying…",
};

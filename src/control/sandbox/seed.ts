/**
 * Content seeded into the sandbox so the main agent knows which native tools
 * live inside its own box. Every command below was verified against
 * `aio <command> --help` inside the pinned image (aio CLI 0.3.14).
 *
 * Nothing here grants a Mac (host) capability: the sandbox has no access to the
 * host filesystem, host secrets or host tools. Ordinary outbound network access
 * from inside the sandbox is unaffected.
 */
export * from "./seed/workspace.js";
export * from "./seed/documents.js";
export * from "./seed/codex.js";
export * from "./seed/clawpages.js";
export * from "./seed/clawpageReferences.js";
export * from "./seed/graphic.js";
export * from "./seed/market.js";
export * from "./seed/photo.js";
export * from "./seed/photoReferences.js";
export * from "./seed/mail.js";
export * from "./seed/taskKb.js";
export * from "./seed/widgets.js";
export * from "./seed/games.js";

import { createHash } from "node:crypto";

/** The sandbox AGENTS.md is two parts: this managed block, rewritten on every sandbox start, and the person's own notes below it. */
export const WORKSPACE_AGENTS_BEGIN = "<!-- AIO-MANAGED:BEGIN 本段由 AIO Agent 管理，每次启动沙箱都会更新；你自己的约定写在下面「我的补充」里 -->"; // i18n-exempt: marker existing sandbox AGENTS.md files are matched by
export const WORKSPACE_AGENTS_END = "<!-- AIO-MANAGED:END -->";

const WORKSPACE_AGENTS_MANAGED = `# Sandbox workspace notes (maintained automatically by Clawpage Agent)

You are running inside an isolated AIO Sandbox container. The persistent workspace is \`/home/gem/workspace\` (the current directory).
The host machine's (Mac's) capabilities are not connected to this sandbox: you have no access to host files, secrets or apps, and you do not need them.
The container's own network works normally; you can access the internet as needed.

## Browser: use only the MCP tool \`aio_tabs\`

Task threads have \`aio_tabs\` registered: \`browser_navigate\`, \`browser_get_text\`, \`browser_snapshot\`,
\`browser_screenshot\`, \`browser_click\`, \`browser_fill\`, \`browser_evaluate\`, \`browser_tab_list\` and so on.
Each task has its own tab and can run in parallel with other tasks; login state is shared. Do not use the \`aio browser\` command or the \`/v1/browser\`
API: they operate on whatever page is currently visible in the whole browser and will interrupt other tasks.

## Other \`aio\` CLI commands (no API key needed)

When unsure about the arguments, check the help first: \`aio <command> --help\`.

- Desktop GUI (the same desktop shown in VNC): \`aio gui screenshot -o <file>\`, \`aio gui tap <x> <y>\`, \`aio gui type <text>\`, \`aio gui hotkey <keys...>\`
- Shell: \`aio shell exec <command>\` (for long jobs, add \`--async\` and then fetch the result with \`aio shell output <session-id>\`)
- Files: \`aio file --help\` (read, write, list, find, replace)
- Sandbox info: \`aio sandbox --help\`

## Document tools (Word / Excel / PPT / PDF)

To create, modify or convert documents, use \`/home/gem/.codex/tools/aio-doc/bin/aio-doc\` (or the skill of the same name directly):

- Confirm it is ready first: \`/home/gem/.codex/tools/aio-doc/bin/aio-doc doctor\`. If it is not ready, say so truthfully; do not pretend it worked.
- Create/modify: python-docx (Word), openpyxl (Excel), python-pptx (PPT), all in an isolated venv.
- Format conversion: headless LibreOffice, e.g. Word → PDF, or legacy .doc/.xls/.ppt → modern formats.
- **openpyxl does not calculate formulas**: after writing \`=SUM(...)\` you must run \`aio-doc xlsx-recalc\` so LibreOffice recalculates,
  then confirm with \`xlsx-read --values\` that the cached values appear; only then is the result actually correct. \`xlsx-recalc\` writes a new file by default
  (\`<original name>.recalc.xlsx\`) and overwrites the original only when you explicitly add \`--in-place\`.
- Conversions write a new file; do not overwrite the user's original. Fonts and complex layouts may differ; do not promise 100% fidelity.

## Directory and output conventions

The workspace root is only for a few top-level directories; do not scatter projects, downloads and deliverables across it.

- When running a task, put new files in the task directory given in the task instructions, \`/home/gem/workspace/tasks/<task id>/\` (screenshots, downloads
  and deliverables all go there), and temporary files in its \`.tmp/\`.
- Long-lived projects go in \`/home/gem/workspace/projects/<name>/\`. Each project should have its own \`README.md\` (purpose,
  how to run it, verification commands), its own Git repository and its own dependencies (installed inside that project, not at the workspace root). After finishing
  a stage, run verification according to the project's conventions (tests / build / smoke test) and state the commands you actually ran and their results.
- Temporary experiments that do not belong to a task go under \`/home/gem/workspace/.scratch/\`, organized into subdirectories by topic (\`tmp/\`, \`tests/\`,
  \`artifacts/\`). \`.scratch/\` is not guaranteed to be backed up; anything that must be kept long term should be moved into the relevant project. Create the directory with \`mkdir -p\` before writing.
- Do not put business projects, download directories, \`test-*\`, \`tmp-*\` or deliverable folders directly in the \`/home/gem/workspace\` root.
- \`/home/gem/workspace/uploads/\` holds the original attachments the user uploaded in the conversation; they are not project deliverables. Do not delete or reorganize the files in it.

## Before touching files

- First check the existing directories and who they belong to (\`ls\`, \`aio file --help\`, Git status); reuse the existing structure rather than blindly overwriting or rebuilding.
- Protect the user's existing files and secrets: do not delete, overwrite or move files you are unsure about; for \`.env\`, secrets, credentials and user data, read only
  the parts needed for the task, do not copy them elsewhere, and do not print them in output.

## Web services already running in the container

- Interactive terminal: \`http://127.0.0.1:8080/terminal\`
- Desktop (noVNC): \`http://127.0.0.1:8080/vnc/vnc.html\`
- Code editor code-server: \`http://127.0.0.1:8080/code-server/\`
- JupyterLab: \`http://127.0.0.1:8080/jupyter/lab\`

## Conventions

- Write outputs into \`/home/gem/workspace\` following the directory conventions above (it is persisted); do not leave them only in \`/tmp\`.
- Answer as a personal assistant: lead with the results, recommendations and deliverables the user asked for, keeping necessary sources and limitations.
- Keep tools, skills, commands and verification steps in the process notes; unless the user asks for technical details, do not list them in the final reply.
- Choose the format the content needs: plain text, lists and simple tables can be Markdown; complex layouts, charts, multi-column cards or interactivity should preferably be an HTML page. Make HTML self-contained where possible and mobile-friendly, and verify how it displays in the sandbox browser; give file links short, meaningful titles.`;

const WORKSPACE_AGENTS_BLOCK = `${WORKSPACE_AGENTS_BEGIN}\n${WORKSPACE_AGENTS_MANAGED}\n${WORKSPACE_AGENTS_END}`;
const WORKSPACE_AGENTS_NOTES = "## 我的补充\n\n这里写你自己的约定，系统不会改动这一段。\n"; // i18n-exempt: the notes section the marker above names, kept as existing files have it

/** A new sandbox's AGENTS.md. */
export const WORKSPACE_AGENTS_MD = `${WORKSPACE_AGENTS_BLOCK}\n\n${WORKSPACE_AGENTS_NOTES}`;

/**
 * sha256 of every template a sandbox was once seeded with (before the managed
 * block existed). A file still byte-identical to one of them was never edited,
 * so it is replaced whole.
 */
const PRISTINE_WORKSPACE_AGENTS = new Set([
  "4eb627937c58e744d0ac42e09d849f74b673dab1561da096346b5ac115710ec5",
  "7a2d883956ecaee4cfb08bb090b44de56aa5751c4da1eb8b25b2d5c1d19f0af9",
  "c50830b0faacd5025db3c2e9dcb958eeff5811128d954e4992b8bd9088c54442",
  "2ab13e32ac7c68603961cc30b4c5c02049a32bf7188b9032941752c12593c757",
  "a9ae674b2048b49cd483a0a2ee8da54b725ff878cdb188df86954f8feab44cf2",
  "c9a0551228a3f9dfadf5ac10e8022ac1743e3a826874d8f22a0e253a862701e5",
  "8080e8de0324171b9caf57e1b0d2cd8cfe74f9abfb5944505075e89bd896ba62",
  "6e6119e614ea0def7c449ddc63004904057fb3fb539e084b3fe17809268fc580",
]);

/**
 * The sandbox AGENTS.md to write on start, given the one there now (null when
 * absent). The managed block is always current; nothing the person or agent
 * wrote is lost: an edited file from before the block existed is kept below it,
 * marked as older so the managed block wins where they disagree.
 */
export function refreshWorkspaceAgents(existing: string | null): string {
  if (existing === null || PRISTINE_WORKSPACE_AGENTS.has(createHash("sha256").update(existing).digest("hex"))) return WORKSPACE_AGENTS_MD;
  const begin = existing.indexOf(WORKSPACE_AGENTS_BEGIN);
  const end = existing.indexOf(WORKSPACE_AGENTS_END);
  if (begin >= 0 && end > begin) return existing.slice(0, begin) + WORKSPACE_AGENTS_BLOCK + existing.slice(end + WORKSPACE_AGENTS_END.length);
  return `${WORKSPACE_AGENTS_BLOCK}\n\n## 我的补充\n\nBelow is the earlier content, kept as is; where it conflicts with the system notes above (for example browser usage or output directories), the notes above take precedence.\n\n${existing.trimEnd()}\n`; // i18n-exempt: the notes heading the marker above names
}

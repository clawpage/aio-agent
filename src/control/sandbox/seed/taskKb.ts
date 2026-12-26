/**
 * The personal knowledge base for whatever does not call MCP tools (terminals, scripts,
 * sub-agents): a small CLI on the same read-and-propose URL the executor has, and a skill
 * that says when to use it. Neither can write knowledge; only the control plane does.
 */
export const TASK_KB_TOOL_DIR = "tools/aio-kb";
export const TASK_KB_SKILL_DIR = "skills/aio-kb";
export const TASK_KB_CLI_PY = String.raw`#!/usr/bin/env python3
"""aio-kb: read the personal knowledge base and send proposals to its maintainer (Clawpage Agent)."""
import json, os, sys, urllib.request

CONFIG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
USAGE = """usage:
  aio-kb.py search <words> [--domain D] [--kind K] [--limit N]
  aio-kb.py get <node id>
  aio-kb.py neighbors <node id> [--depth 1|2]
  aio-kb.py source <source id>
  aio-kb.py libraries
  aio-kb.py propose '<json: {"type","task","target","library","text","reason","evidence":[{"quote","path"|"url"}]}>'
  aio-kb.py status <proposal id>"""

def call(tool, args):
    try:
        url = json.load(open(CONFIG))["url"]
    except Exception:
        sys.exit("aio-kb: the knowledge base is not connected in this sandbox (KB_NOT_CONFIGURED)")
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}}).encode()
    req = urllib.request.Request(url, data=body, headers={"content-type": "application/json", "accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as res:
        result = json.load(res).get("result", {})
    text = "".join(c.get("text", "") for c in result.get("content", []))
    print(text)
    sys.exit(1 if result.get("isError") else 0)

def flags(argv):
    out, rest, i = {}, [], 0
    while i < len(argv):
        if argv[i].startswith("--") and i + 1 < len(argv):
            out[argv[i][2:]] = argv[i + 1]; i += 2
        else:
            rest.append(argv[i]); i += 1
    return out, rest

def main():
    if len(sys.argv) < 2:
        sys.exit(USAGE)
    cmd, (opts, rest) = sys.argv[1], flags(sys.argv[2:])
    if cmd == "search":
        args = {"query": " ".join(rest)}
        for k in ("domain", "kind"):
            if k in opts: args[k] = opts[k]
        if "limit" in opts: args["limit"] = int(opts["limit"])
        call("kb_search", args)
    elif cmd == "get" and rest:
        call("kb_get", {"id": rest[0]})
    elif cmd == "neighbors" and rest:
        call("kb_neighbors", {"id": rest[0], "depth": int(opts.get("depth", "1"))})
    elif cmd == "source" and rest:
        call("kb_source", {"id": rest[0]})
    elif cmd == "libraries":
        call("kb_libraries", {})
    elif cmd == "propose" and rest:
        call("kb_propose", json.loads(rest[0]))
    elif cmd == "status" and rest:
        call("kb_propose_status", {"id": rest[0]})
    else:
        sys.exit(USAGE)

if __name__ == "__main__":
    main()
`;

export function taskKbSkillMd(cliPath: string): string {
  return `---
name: aio-kb
description: The user's personal knowledge base, built from this account's earlier tasks (people, products, stores, websites and apps, procedures, pitfalls, facts). Use it before redoing something that may have been done before, when the user refers to earlier work, or when a script or terminal needs that knowledge; send the knowledge maintainer a proposal when something in it is wrong or a task found something the record will not show.
---

# Personal knowledge base

The knowledge base is kept by the account's knowledge maintainer from finished tasks. Every claim has sources (a task, a file in its directory, or a page it opened, with the exact words). You cannot edit it; the files under \`kb/\` in the workspace are a generated copy (\`kb/INDEX.md\` lists every node by domain, \`kb/wiki/\` holds checked quick references).

## Reading

Prefer the aio_task_kb tools when they are available (kb_search, kb_get, kb_neighbors, kb_source). From a terminal or script:

\`\`\`bash
python3 ${cliPath} search Costco returns          # nodes by relevance
python3 ${cliPath} get <node id>                    # claims, sources, links, pending corrections
python3 ${cliPath} neighbors <node id> --depth 2
python3 ${cliPath} source <source id>               # the evidence, and whether it is still current
\`\`\`

## Shared knowledge bases

The person may also belong to shared knowledge bases kept with other people (a family, a project). Searches and reads cover them too, and each result names its library; \`python3 ${cliPath} libraries\` lists them with their rules. Only quotes of a shared claim's sources are kept, with who contributed them. When the user asks to record something in a shared library by name, propose type add with \`"library": "<its name>"\`; otherwise the maintainer decides after the task what is shared.

How far to trust a claim: user_said > observed > inferred. recheck=true (prices, hours, availability, or past its verify date) and nodes with pending corrections must be checked again before use. Family members' records in the family knowledge base (aio_kb) take precedence.

## Proposing

The maintainer reads every finished task by itself, so do not report routine results. Propose only:

- **add**: something worth reusing that the task record will not show (the wording of a policy you read, a pitfall and how you got past it);
- **correct**: a claim differs from what you see now;
- **outdated**: a procedure, link or arrangement no longer works;
- **wrong**: the user corrected it.

\`\`\`bash
python3 ${cliPath} propose '{"type":"correct","task":"<this task id>","target":"<node or claim id>","text":"Opening hours are now 9:00-18:00","evidence":[{"quote":"Hours: 9:00 AM - 6:00 PM","url":"https://example.com/store"}]}'
\`\`\`

Evidence must be the exact words, from a file in this task's directory (\`path\`), a page this task opened (\`url\`), or the user's own words in this task. Never propose passwords, codes, identity or card numbers, or one-off details.
`;
}

import { Logger } from "../../src/common/logger.js";
import { envTool } from "../../src/control/envs/catalog.js";
import { OnDemandEnv, type EnvDriver, type OnDemandOptions } from "../../src/control/envs/onDemand.js";

/**
 * A stand-in for a future media environment (docs/EXEC-ENVS.md, "Environments on demand"): machines are
 * maps of files, "rendering" writes a new one. `hold` lets a test stop a step until it says so, `fail`
 * makes one fail; `log` is every step asked of a machine.
 */
export function fakeStudio(existing: string[] = []) {
  const machines = new Map<string, Map<string, Buffer>>(existing.map((id) => [id, new Map([["left.mov", Buffer.from("someone's")]])]));
  const log: string[] = [];
  const fail = new Set<string>();
  const hold = new Map<string, Promise<unknown>>();
  const step = async (name: string, id: string) => {
    log.push(`${name} ${id}`);
    await hold.get(name);
    if (fail.has(name)) throw new Error(`${name} failed`);
  };
  const driver: EnvDriver = {
    create: async (id) => { await step("create", id); machines.set(id, new Map()); },
    call: async (id, tool, args) => {
      await step(tool, id);
      const files = machines.get(id);
      if (!files) throw new Error("no such machine");
      switch (tool) {
        case "files_push": files.set(String(args.name), Buffer.from(String(args.data), "base64")); return { ok: true, result: { saved: args.name } };
        case "files_list": return { ok: true, result: { files: [...files.keys()].map((name) => ({ name })) } };
        case "files_pull": { const bytes = files.get(String(args.name)); return bytes ? { ok: true, result: { name: args.name, data: bytes.toString("base64") } } : { ok: false, code: "not_found" }; }
        case "video_render": {
          const clip = files.get(String(args.clip));
          if (!clip) return { ok: false, code: "not_found" };
          const name = String(args.clip).replace(/\.\w+$/, ".mp4");
          files.set(name, Buffer.from(`rendered ${clip.toString()}`));
          return { ok: true, result: { name } };
        }
        default: return { ok: false, code: "unknown_tool" };
      }
    },
    wipe: async (id) => { await step("wipe", id); machines.get(id)?.clear(); },
    destroy: async (id) => { await step("destroy", id); machines.delete(id); },
    list: async () => { await step("list", "-"); return [...machines.keys()]; },
  };
  const env = (over: Partial<OnDemandOptions> = {}) => new OnDemandEnv({
    log: new Logger("error", undefined, false), driver, id: "media:studio", kind: "media", name: "Studio", capabilities: ["files", "video"], max: 1, allowed: () => true,
    tools: [envTool("video_render", "Render a clip", "video", "Render a clip that is on the environment to mp4.", { clip: { type: "string" } }, ["clip"])],
    ...over,
  });
  return { machines, log, fail, hold, driver, env };
}

import type http from "node:http";
import type { Capability, EnvAnswer, EnvInfo, EnvTool } from "./catalog.js";

/**
 * What an execution environment is to the rest of the control plane (docs/EXEC-ENVS.md, "One interface"):
 * something a provider lists for an account and carries tool calls to. The sandbox, the web pages, the
 * user's devices and environments started on demand all implement this and nothing else; the registry and
 * aio_env know no kind by name.
 */

/** Who is calling: the account comes from its capability URL, never from what the sandbox says; the task's headers only tell its own tasks apart. */
export interface EnvCaller { username: string; headers: http.IncomingHttpHeaders }

export interface EnvCallRequest {
  userId: string;
  caller: EnvCaller;
  /** The environment, one of those the provider lists for this account now. */
  envId: string;
  tool: string;
  args: Record<string, unknown>;
  /** What the tool needs the environment to be able to do. */
  capability: Capability;
}

/** `refused`: no answer came from the environment; the message tells the agent why and what to do, `reason` is for the log. */
export type EnvCall =
  | { status: "answered"; env: EnvInfo; answer: EnvAnswer }
  | { status: "missing" }
  | { status: "refused"; env: EnvInfo; reason: string; message: string; log?: Record<string, unknown> };

export interface EnvProvider {
  /** The kinds it provides; no two providers share one. */
  readonly kinds: readonly string[];
  /** Tools beyond aio_env's own that its environments answer; fixed for the provider's life (an executor lists tools once per thread). */
  readonly tools?: readonly EnvTool[];
  /** The environments this account may use, as known right now. An environment not listed here cannot be called. */
  snapshot(userId: string): EnvInfo[];
  /** Wait until what is still being learnt about the account's environments is known. */
  settle?(userId: string): Promise<void>;
  call(request: EnvCallRequest): Promise<EnvCall>;
  /** A task's turn is over: give back whatever it held. */
  finish?(userId: string, task: string): Promise<void>;
  /** The control plane is stopping. */
  close?(): Promise<void>;
}

import type { EnvInfo } from "./catalog.js";
import type { EnvCall, EnvCallRequest, EnvProvider } from "./provider.js";

/**
 * The environments an executor is already inside of, so it uses them with its own tools: the account's
 * sandbox, and the web pages open in that sandbox's browser (the ones the person sees and takes over in
 * the console). They are listed like any other; a call through aio_env would only be a detour through the
 * host, and says which tools to use instead. Always the account's own, and its runtime wakes them on use.
 */
export class OwnEnv implements EnvProvider {
  readonly kinds: readonly string[];
  #message: string;

  constructor(private info: EnvInfo, message: string) {
    this.kinds = [info.kind];
    this.#message = message;
  }

  snapshot(): EnvInfo[] {
    return [{ ...this.info, capabilities: [...this.info.capabilities] }];
  }

  async call(_request: EnvCallRequest): Promise<EnvCall> {
    return { status: "refused", env: this.info, reason: this.info.kind, message: this.#message };
  }
}

export const sandboxEnv = () => new OwnEnv(
  { id: "sandbox", kind: "sandbox", name: "Sandbox", online: true, foreground: false, capabilities: ["browser", "files", "shell"] },
  "The sandbox is used with your own tools (the sandbox browser, shell and files), not through aio_env.",
);

export const webEnv = () => new OwnEnv(
  { id: "web", kind: "web", name: "Web pages", online: true, foreground: false, capabilities: ["browser"], note: "pages in the sandbox's own browser, which the user sees and can take over in the console: use your aio_tabs tools" },
  "Web pages in the sandbox's browser are used with your own aio_tabs tools, not through aio_env.",
);

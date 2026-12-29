type Env = { CONSOLE_HOST: string; SITE_HOST: string };
export function pageOf(url: URL, acceptLanguage: string | null, env: Env): string | null;
export function language(asked: string | null, accepted: string | null): string;
declare const worker: { fetch(request: Request, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void }): Promise<Response> };
export default worker;

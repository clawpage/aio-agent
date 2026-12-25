import {createHash} from 'node:crypto';
import type {Config} from '../config.js';
export const userNamespace=(id:string)=>createHash('sha256').update(id).digest('hex').slice(0,20);
/**
 * Without PA_WORKSPACE_ACCOUNT_HOSTS every account's workspace shares the one companion origin; a path
 * prefix names the account by username (`/u/<username>`), like the console's own addresses. Container and volume names keep using
 * `userNamespace`: renaming them would orphan existing data.
 */
export const workspacePrefix=(username:string)=>`/u/${username}`;
/**
 * `/u/<username>` (or, for links made before, `/u/<namespace>`) at the start of a
 * request URL, followed by `/`, `?` or the end.
 */
export const WORKSPACE_PREFIX=/^\/u\/([A-Za-z0-9_-]{2,40})(?=[/?]|$)/;
/**
 * With PA_WORKSPACE_ACCOUNT_HOSTS (`aw-*.example.com`) each account's workspace has its own host, the `*` being
 * its `userNamespace`: pages one account's agent makes never share an origin, storage or cookies with another's.
 * The shared companion host then serves only the public share pages.
 */
export const accountHost=(pattern:string,userId:string)=>pattern.replace('*',userNamespace(userId));
/** The `userNamespace` an account host names, or null for any other host. */
export function accountHostNamespace(pattern:string,hostname:string):string|null {
 const [head,tail]=pattern.split('*');
 if(tail===undefined||!hostname.startsWith(head!)||!hostname.endsWith(tail))return null;
 const middle=hostname.slice(head!.length,hostname.length-tail.length);
 return /^[0-9a-f]{20}$/.test(middle)?middle:null;
}
export function workspaceConfig(cfg:Config):Config {
 return {...cfg,memberRuntime:true};
}

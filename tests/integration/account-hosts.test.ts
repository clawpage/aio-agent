import {it,expect} from 'vitest';
import {startHarness,login,rawUpgrade} from '../helpers/harness.js';
import {createMember} from '../../src/control/auth/owner.js';
import {ShareStore} from '../../src/control/share.js';
import {accountHost,workspaceConfig} from '../../src/control/auth/workspaceHost.js';

const PATTERN='aw-*.example.com';
type Harness=Awaited<ReturnType<typeof startHarness>>;

/** An owner and one member, each with its own sandbox, behind per-account workspace hosts. */
async function twoAccounts():Promise<{root:Harness;member:Harness;userId:string;primary:(o:{ownerId:string})=>Record<string,string>}> {
 const root=await startHarness(),member=await startHarness();
 root.ctx.cfg.workspaceAccountHosts=PATTERN;
 const user=await createMember(root.ctx.db,'alice','member-secret-123');
 member.ctx.sessions=root.ctx.sessions;member.ctx.tickets=root.ctx.tickets;
 member.ctx.cfg={...member.ctx.cfg,...workspaceConfig(root.ctx.cfg),sandbox:member.ctx.cfg.sandbox};
 root.ctx.runtimeForUser=async id=>{if(id==='owner_1')return root.ctx;if(id===user.id)return member.ctx;throw Error('unknown');};
 const primary=({ownerId}:{ownerId:string})=>{
  const s=root.ctx.sessions.create(ownerId,'primary');
  return {cookie:`pa_session=${s.token}; pa_csrf=${s.csrfToken}`,'x-csrf-token':s.csrfToken,'content-type':'application/json',origin:`https://${root.ctx.cfg.primaryHost}`};
 };
 return {root,member,userId:user.id,primary};
}

async function openWorkspace(root:Harness,headers:Record<string,string>):Promise<{url:URL;cookie:string;location:string|null}> {
 const ticket=await root.request('/api/workspace/ticket',{method:'POST',hostHeader:root.ctx.cfg.primaryHost,headers,body:JSON.stringify({next:'/terminal'})});
 expect(ticket.status).toBe(200);
 const url=new URL((await ticket.json() as {url:string}).url);
 const boot=await root.request(url.pathname+url.search,{hostHeader:url.host,headers:{origin:''}});
 expect(boot.status).toBe(303);
 const set=boot.headers.getSetCookie();
 expect(set.join(' ')).not.toMatch(/domain=/i);
 return {url,cookie:set.map(c=>c.split(';')[0]!).join('; '),location:boot.headers.get('location')};
}

it('gives each account a workspace host of its own, which no other account can use or read',async()=>{
 const {root,member,userId,primary}=await twoAccounts();
 try{
  const ownerHost=accountHost(PATTERN,'owner_1'),aliceHost=accountHost(PATTERN,userId);
  expect(ownerHost).not.toBe(aliceHost);
  const owner=await openWorkspace(root,primary({ownerId:'owner_1'})),alice=await openWorkspace(root,primary({ownerId:userId}));
  expect([owner.url.host,alice.url.host]).toEqual([ownerHost,aliceHost]);
  expect([alice.url.pathname,alice.location]).toEqual(['/_bootstrap','/terminal']);
  const get=(host:string,path:string,cookie:string,headers:Record<string,string>={})=>root.request(path,{hostHeader:host,headers:{cookie,origin:'',...headers}});

  // Each on its own host reaches its own sandbox, with or without the old path prefix.
  expect((await get(aliceHost,'/set-cookie?a',alice.cookie)).status).toBe(200);
  expect((await get(aliceHost,'/u/alice/set-cookie?b',alice.cookie)).status).toBe(200);
  expect((await get(ownerHost,'/set-cookie?o',owner.cookie)).status).toBe(200);
  expect(member.sandbox.requests.filter(r=>r.url.startsWith('/set-cookie')).map(r=>r.url)).toEqual(['/set-cookie?a','/set-cookie?b']);
  expect(root.sandbox.requests.filter(r=>r.url.startsWith('/set-cookie')).map(r=>r.url)).toEqual(['/set-cookie?o']);

  // A session is good on its own account's host only, a host naming no account does not exist.
  expect((await get(ownerHost,'/set-cookie',alice.cookie)).status).toBe(401);
  expect((await get(aliceHost,'/set-cookie',owner.cookie)).status).toBe(401);
  expect((await get(aliceHost,'/u/owner/set-cookie',owner.cookie)).status).toBe(401);
  expect((await get(PATTERN.replace('*','0'.repeat(20)),'/set-cookie',alice.cookie)).status).toBe(404);
  // A ticket cannot sign its account in on another account's host.
  const other=await root.request('/api/workspace/ticket',{method:'POST',hostHeader:root.ctx.cfg.primaryHost,headers:primary({ownerId:userId}),body:'{}'});
  const link=new URL((await other.json() as {url:string}).url);
  expect((await get(ownerHost,link.pathname+link.search,'')).status).toBe(403);

  // Another account's page is the same site, so the cookie comes along: it may neither write, read nor open a socket.
  const from={origin:`https://${aliceHost}`};
  expect((await root.request('/v1/shell/exec',{method:'POST',hostHeader:ownerHost,headers:{cookie:owner.cookie,...from},body:'{}'})).status).toBe(403);
  expect((await get(ownerHost,'/set-cookie',owner.cookie,from)).status).toBe(403);
  expect((await get(ownerHost,'/set-cookie',owner.cookie,{'sec-fetch-site':'same-site','sec-fetch-mode':'no-cors'})).status).toBe(403);
  expect((await get(ownerHost,'/set-cookie',owner.cookie,{'sec-fetch-site':'same-site','sec-fetch-mode':'navigate'})).status).toBe(200);
  expect((await get(ownerHost,'/set-cookie',owner.cookie,{'sec-fetch-site':'same-origin','sec-fetch-mode':'cors'})).status).toBe(200);
  const upgrade=(origin:string)=>rawUpgrade(root.primaryPort,'/v1/shell/ws',{Host:ownerHost,Origin:origin,Cookie:owner.cookie,'Sec-WebSocket-Key':'isolation'});
  expect((await upgrade(`https://${aliceHost}`)).statusLine).toContain('403');
  expect((await upgrade(`https://${ownerHost}`)).statusLine).toContain('101');

  // The console checks and renews the companion session across origins; another workspace may not.
  const console_={origin:`https://${root.ctx.cfg.primaryHost}`};
  expect(await (await get(aliceHost,'/api/workspace/session',alice.cookie,console_)).json()).toMatchObject({authenticated:true,username:'alice'});
  const renew=(origin:string)=>root.request('/api/workspace/refresh',{method:'POST',hostHeader:aliceHost,headers:{cookie:alice.cookie,origin}});
  expect((await renew(console_.origin)).status).toBe(200);
  expect((await renew(`https://${ownerHost}`)).status).toBe(403);
 }finally{await member.shutdown();await root.shutdown();}
});

it('keeps no session on the shared host, moves its old workspace links and keeps an old console off the new hosts',async()=>{
 const {root,member,userId,primary}=await twoAccounts();
 root.ctx.share=new ShareStore({cfg:root.ctx.cfg,port:0,usernameOf:id=>id===userId?'alice':'owner',userIdOf:name=>name==='alice'?userId:null});
 try{
  const shared=root.ctx.cfg.workspaceHost,aliceHost=accountHost(PATTERN,userId);
  const alice=await openWorkspace(root,primary({ownerId:userId}));
  const page={cookie:alice.cookie,origin:'',accept:'text/html','sec-fetch-mode':'navigate','sec-fetch-dest':'document'};
  const moved=await root.request('/u/alice/terminal?x=1',{hostHeader:shared,headers:page});
  expect([moved.status,moved.headers.get('location')]).toEqual([302,`https://${aliceHost}/terminal?x=1`]);
  expect((await root.request('/terminal',{hostHeader:shared,headers:page})).status).toBe(401);
  expect((await root.request('/u/alice/set-cookie',{hostHeader:shared,headers:{cookie:alice.cookie,origin:''}})).status).toBe(401);
  expect(member.sandbox.requests.some(r=>r.url.startsWith('/set-cookie'))).toBe(false);
  // Public share pages stay on the shared host and are not served on an account's.
  const missing=await root.request('/u/alice/share/nothing/',{hostHeader:shared,headers:{origin:''}});
  expect([missing.status,missing.headers.get('location')]).toEqual([404,null]);
  expect((await root.request('/u/alice/share/nothing/',{hostHeader:aliceHost,headers:{origin:''}})).status).toBe(401);
  expect(await (await root.request('/api/version')).json()).toMatchObject({api:16,apiMin:16});
  // Loopback (local health checks and development) keeps the one companion origin.
  const owner=await login(root);
  const local=await (await root.request('/api/workspace/ticket',{method:'POST',headers:{cookie:owner.cookie,'x-csrf-token':owner.csrf,'content-type':'application/json'},body:'{}'})).json() as {url:string};
  expect(local.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/u\/owner\/_bootstrap/);
 }finally{await member.shutdown();await root.shutdown();}
});

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPlexPathsIdle, plexRequest } from '../src/lib/server/plex-management';
const keys = ['BATCH_DIR', 'MEDIA_ROOT', 'MOVIES_DIR', 'TV_DIR', 'WATCHTHROUGHS_DIR', 'PLEX_URL', 'PLEX_TOKEN'];
const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
let root: string;
let server: ReturnType<typeof Bun.serve>;
let calls: Array<{ method: string; path: string; query: Record<string, string>; token: string | null }>;
let handler: (request: Request) => Response | Promise<Response>;
const token = 'plex-token-that-must-stay-private';
const signal = () => AbortSignal.timeout(5000);
const args = (method: 'GET'|'PUT'|'POST'|'DELETE', path: string, query: Array<{name:string;value:string}> = []) => ({ method, path, query, reason: 'User requested this media operation' });
const media = (key = '113') => ({ ratingKey: key, type: 'episode', title: 'Revival', index: 113, parentIndex: 2, viewCount: 1, viewOffset: 1000, thumb: '/library/metadata/113/thumb/123', Media: [{ Part: [{ file: join(root, 'Watchthroughs/Chronology/Season 02/episode.mkv') }] }] });
beforeEach(async () => {
 root = await mkdtemp(join(tmpdir(), 'torplex-plex-admin-'));
 process.env.BATCH_DIR = join(root, 'state'); process.env.MEDIA_ROOT = root;
 for (const k of ['MOVIES_DIR', 'TV_DIR', 'WATCHTHROUGHS_DIR']) delete process.env[k];
 process.env.PLEX_TOKEN = token; calls=[];
 handler = () => Response.json({MediaContainer:{Metadata:[]}});
 server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(request) {
   const url = new URL(request.url);
   calls.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), token: request.headers.get('X-Plex-Token') });
   return handler(request);
 }});
 process.env.PLEX_URL = `http://127.0.0.1:${server.port}`;
});
afterEach(async () => {
 server.stop(true); await rm(root,{recursive:true,force:true});
 for (const [k,v] of Object.entries(saved)) { if(v===undefined)delete process.env[k];else process.env[k]=v; }
});
test('existing hand-built chronology can be reordered by stable ratingKey while metadata, artwork and watched state remain intact', async () => {
 const entry = media();
 handler = request => {
  const url = new URL(request.url);
  if(request.method==='GET')return Response.json({MediaContainer:{Metadata:[entry]}});
  expect(url.pathname).toBe('/library/sections/3/all');
  expect(Object.fromEntries(url.searchParams)).toEqual({type:'4',id:'113','index.value':'101','index.locked':'1'});
  entry.index = Number(url.searchParams.get('index.value'));
  return new Response(null,{status:200});
 };
 const change=args('PUT','/library/sections/3/all',[{name:'type',value:'4'},{name:'id',value:'113'},{name:'index.value',value:'101'},{name:'index.locked',value:'1'}]);
 const result=await plexRequest(change,signal(),'request:reorder-one');
 const read=await plexRequest(args('GET','/library/metadata/113'),signal());
 expect(read.data.MediaContainer.Metadata[0]).toMatchObject({ratingKey:'113',index:101,viewCount:1,viewOffset:1000,title:'Revival',thumb:'/library/metadata/113/thumb/123'});
 expect(calls.every(c=>c.token===token&&!('X-Plex-Token' in c.query))).toBe(true);
 const dir=join(root,'state/administration/plex');const receipt=JSON.parse(await readFile(join(dir,(await readdir(dir))[0]),'utf8'));
 expect(receipt.before.data.MediaContainer.Metadata[0].index).toBe(113);
 expect(receipt.status).toBe('applied');expect(JSON.stringify(receipt)).not.toContain(token);
 expect((await stat(join(dir,receipt.auditId+'.json'))).mode&0o777).toBe(0o600);
 expect((await plexRequest(change,signal(),'request:reorder-one')).replayed).toBe(true);
 expect(calls.filter(c=>c.method==='PUT')).toHaveLength(1);
 expect(result.auditId).toBeTruthy();
});
test('delete inspects show descendants and active sessions before the requested Plex removal', async () => {
 handler=request=>{const u=new URL(request.url);
  if(u.pathname==='/status/sessions')return Response.json({MediaContainer:{Metadata:[]}});
  if(u.pathname.endsWith('/allLeaves'))return Response.json({MediaContainer:{Metadata:[media()],totalSize:1}});
  if(request.method==='GET')return Response.json({MediaContainer:{Metadata:[{ratingKey:'9',type:'show',title:'Chronology'}]}});
  return new Response(null,{status:204});
 };
 expect((await plexRequest(args('DELETE','/library/metadata/9'),signal(),'request:delete')).status).toBe(204);
 expect(calls.map(c=>c.method+' '+c.path)).toEqual(['GET /library/metadata/9','GET /status/sessions','GET /library/metadata/9/allLeaves','DELETE /library/metadata/9']);
});
test('active playback protects exact media files, containing folders and show deletion', async()=>{
 handler=request=>Response.json({MediaContainer:{Metadata:[{...media(),grandparentRatingKey:'9'}]}});
 await expect(assertPlexPathsIdle([join(root,'Watchthroughs/Chronology')],signal())).rejects.toThrow('currently playing');
 await expect(plexRequest(args('DELETE','/library/metadata/9'),signal())).rejects.toThrow('currently playing');
 expect(calls.some(c=>c.method==='DELETE')).toBe(false);
});
test('limits service scope, filesystem roots, symlink escapes, credentials and unrelated settings',async()=>{
 for(const path of ['https://evil.test/library','//evil.test/library','/library/../:/prefs','/library/%252e%252e/:/prefs','/library\\metadata/1','/plugins/install','/system/restart','/library/metadata/1?X-Plex-Token=x']) await expect(plexRequest(args('PUT',path),signal())).rejects.toThrow();
 await expect(plexRequest(args('GET','/library/sections',[{name:'X-Plex-Token',value:'stolen'}]),signal())).rejects.toThrow('server-managed');
 await expect(plexRequest(args('POST','/library/sections',[{name:'location',value:'/etc'}]),signal())).rejects.toThrow('outside');
 await symlink('/etc',join(root,'TV Shows'));
 await expect(plexRequest(args('POST','/library/sections',[{name:'location',value:join(root,'TV Shows/passwd')}]),signal())).rejects.toThrow('symlink');
 await expect(plexRequest(args('PUT','/:/prefs',[{name:'customConnections',value:'http://evil.test'}]),signal())).rejects.toThrow('protected');
 await expect(plexRequest(args('POST','/library/metadata/113/posters',[{name:'url',value:'file:///etc/passwd'}]),signal())).rejects.toThrow('HTTP(S)');
 expect(calls).toHaveLength(0);
});
test('redacts JSON and XML credentials, denies redirects, and does not forward server error bodies',async()=>{
 handler=()=>Response.json({token,MediaContainer:{Setting:[{id:'PlexOnlineToken',value:'another-secret',default:'hidden'}],message:`key=${token}`}});
 let result=await plexRequest(args('GET','/:/prefs'),signal());expect(JSON.stringify(result)).not.toContain(token);expect(JSON.stringify(result)).not.toContain('another-secret');
 handler=()=>new Response(`<MediaContainer token="another-secret" token2="${token}"><Setting id="ThirdPartyToken" value="different-secret"/></MediaContainer>`,{headers:{'Content-Type':'application/xml'}});
 result=await plexRequest(args('GET','/identity'),signal());expect(JSON.stringify(result)).not.toContain(token);expect(JSON.stringify(result)).not.toContain('another-secret');expect(JSON.stringify(result)).not.toContain('different-secret');
 handler=()=>new Response(token,{status:500});await expect(plexRequest(args('GET','/library/sections'),signal())).rejects.toThrow('HTTP 500');
 handler=()=>Response.redirect('http://127.0.0.1:1',302);await expect(plexRequest(args('GET','/library/sections'),signal())).rejects.toThrow('failed');
});
test('an interrupted or failed POST is recorded and never repeated blindly',async()=>{
 let attempts=0;handler=()=>{attempts++;return new Response(token,{status:502});};
 const request=args('POST','/playlists',[{name:'title',value:'New chronology'},{name:'type',value:'video'}]);
 await expect(plexRequest(request,signal(),'request:playlist-create')).rejects.toThrow('HTTP 502');
 await expect(plexRequest(request,signal(),'request:playlist-create')).rejects.toThrow('uncertain outcome');
 expect(attempts).toBe(1);
 await expect(plexRequest({...request,reason:'different'},signal(),'request:playlist-create')).rejects.toThrow('different arguments');
});


test('media mutations fail closed when active playback cannot be mapped to a file',async()=>{
 handler=()=>Response.json({MediaContainer:{size:1,Metadata:[{ratingKey:'999',type:'episode'}]}});
 await expect(assertPlexPathsIdle([join(root,'TV Shows/Example')],signal())).rejects.toThrow('no verifiable file path');
 handler=()=>Response.json({MediaContainer:{size:1}});
 await expect(assertPlexPathsIdle([join(root,'TV Shows/Example')],signal())).rejects.toThrow('incomplete');
});

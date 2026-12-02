import { createHash } from 'node:crypto';
import { catalogKey, unitKey, type IngestWork } from './ingest-model';
export function workId(work: Pick<IngestWork,'title'|'year'|'type'>) { return 'media-'+createHash('sha256').update(catalogKey(work)).digest('hex').slice(0,20); }
export function released(date:string|undefined, now=new Date()) {
  if(!date || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(date))return false;
  // Exact airtimes are preferred; a date-only release is eligible on that UTC date.
  return Number.isFinite(Date.parse(date)) && Date.parse(date)<=now.getTime();
}
export function evidenceUrls(value:string[]) {
  return [...new Set(value.map(raw=>{const url=new URL(raw);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('Evidence must be public HTTP(S) URLs');return url.href;}))];
}
async function tvmaze(path:string,signal:AbortSignal){
  const response=await fetch(`https://api.tvmaze.com${path}`,{headers:{Accept:'application/json'},signal:AbortSignal.any([signal,AbortSignal.timeout(20_000)])});
  if(!response.ok)throw new Error(`Episode guide HTTP ${response.status}`);return response.json();
}
export async function researchShow(title:string,year:number|null,id:number|null,signal:AbortSignal) {
  let show:any;
  if(id)show=await tvmaze(`/shows/${id}`,signal);
  else {
    const matches=(await tvmaze(`/search/shows?q=${encodeURIComponent(title)}`,signal)).map((r:any)=>r.show);
    const exact=matches.filter((s:any)=>s.name.toLowerCase()===title.toLowerCase()&&(year===null||Number(s.premiered?.slice(0,4))===year));
    if(exact.length!==1)return {matches:matches.map((s:any)=>({id:s.id,title:s.name,premiered:s.premiered,url:s.url})),message:'Choose an exact TVmaze ID from these results, or research another catalog on the web.'};
    show=exact[0];
  }
  const episodes:any[]=await tvmaze(`/shows/${show.id}/episodes?specials=1`,signal);
  const regular=episodes.filter(e=>Number.isInteger(e.number)&&e.number>0&&Number.isInteger(e.season));
  const available=regular.filter(e=>released(e.airstamp||e.airdate));
  const work:IngestWork={id:'',title:show.name,year:Number(show.premiered?.slice(0,4))||year,type:'show',searchQuery:show.name,notes:'',requiredSeasons:[...new Set(available.map(e=>e.season))],allSeasons:true,catalogComplete:true,catalogId:show.id,guideUrl:show.url,evidence:[show.url],units:available.map(e=>({key:unitKey(e.season,e.number),title:e.name,season:e.season,episode:e.number,airdate:e.airstamp||e.airdate,evidence:[e.url||show.url],status:'missing'}))};
  work.id=workId(work);
  return {work,futureCount:regular.length-available.length,excludedUnnumbered:episodes.length-regular.length};
}

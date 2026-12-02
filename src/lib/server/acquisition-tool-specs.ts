import { plexManagementTools } from './plex-management';
import { mediaManagementTools } from './media-management';
import { torplexManagementTools } from './torplex-management';
import { acquisitionDownloadTools } from './acquisition-download-tools';
import { acquisitionFallbackTools } from './acquisition-fallbacks';
type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; items?: Schema; enum?: unknown[]; minimum?: number; maximum?: number; maxLength?: number; maxItems?: number };
const text: Schema={type:'string',maxLength:6000};
const integer: Schema={type:'integer',minimum:0,maximum:100000};
const nullableText: Schema={type:['string','null'],maxLength:6000};
const list=(items:Schema,maxItems=500):Schema=>({type:'array',items,maxItems});
const object=(properties:Record<string,Schema>):Schema=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const entry=object({key:text,title:text,season:integer,episode:integer,releaseDate:text});
const presentationEntry=object({workId:text,unitKey:text,season:integer,episode:integer,title:text,summary:text,evidence:list(text,20)});
const tool=(name:string,description:string,properties:Record<string,Schema>)=>({type:'function' as const,name,description,strict:true,parameters:object(properties)});
export const acquisitionTools=[
  ...plexManagementTools,
  ...mediaManagementTools,
  ...torplexManagementTools,
  ...acquisitionDownloadTools,
  ...acquisitionFallbackTools,
  tool('read_conversation','Read older user instructions and assistant replies from this single conversation. Search with query or use an empty query and offset for chronological pages.',{query:text,offset:integer}),
  tool('ask_user','Ask a concise question only when required information is missing. Stops AI work until the user replies in this conversation; queued downloads continue.',{question:text}),
  tool('answer_user','Finish an informational conversation turn with a direct answer. Use only when the user asked a question or made a conversational remark, with no requested acquisition or download changes left to perform. For acquisition work use finish instead. This does not mark missing media complete.',{answer:text,reason:text}),
  tool('get_state','Read the current request, existing requests, Plex inventory and presentation summaries. Query filters titles; use read_catalog to inspect full manifests.',{query:nullableText}),
  tool('set_quality','Set playback/source preferences explicitly requested by the user. Preserve defaults otherwise; never relax quality just to force a match.',{preset:{type:'string',enum:['balanced','compatibility','compact','maximum','custom']},preferredResolution:integer,minimumResolution:integer,maximumResolution:integer,hdrMode:{type:'string',enum:['allow','avoid','prefer']},codec:{type:'string',enum:['any','h264','h265']},directPlay:{type:'boolean'},maxSourceGiB:{type:'number',minimum:0}}),
  tool('lookup_show','Research TVmaze by title/year or exact TVmaze ID. Returns a catalog handle with released episodes only, plus separately counted future episodes. Does not add media to the request.',{title:text,year:{type:['integer','null']},tvmazeId:{type:['integer','null'],minimum:1}}),
  tool('read_catalog','Read a page of episodes from a researched catalog or saved work; necessary when constructing episode-level custom chronology. offset starts at zero.',{id:text,offset:integer}),
  tool('save_work','Add or extend a normal Plex movie/show manifest. With catalogId use researched episodes; empty seasons/unitKeys selects all released episodes. Without a catalog, supply researched released episodes (mergeable batches), or a movie releaseDate. Cite research evidence. Future releases are excluded. No downloads yet.',{title:text,year:{type:['integer','null']},type:{type:'string',enum:['movie','show']},catalogId:nullableText,seasons:list(integer),unitKeys:list(text),episodes:list(entry),releaseDate:nullableText,evidence:list(text,30),notes:text}),
  tool('adopt_request','Continue an existing saved request. Imports its works, source links and presentations, preserving existing mappings. Use for follow-up prompts such as adding a newly released season; then add the new scope. The predecessor is replaced in the UI only when this manifest is sealed.',{requestId:text}),
  tool('search_sources','Search all configured torrent providers using a human-chosen query for one saved work. Returns names, seeders, size and quality observations; results are cached. Refine queries for missing seasons/episodes rather than repeatedly searching the same thing. Offset pages cached results.',{workId:text,query:text,offset:integer}),
  tool('search_episodes','Search exact missing episode codes in a batch when packs fail. Queries run with limited concurrency and return candidate listings, including plain-title fallback matches. Inspect promising results before marking episodes unresolved.',{workId:text,unitKeys:list(text,12)}),
  tool('inspect_source','Read actual torrent file metadata for a discovered candidate, including file indexes. Inspect before queueing. A timeout is returned to you so you can try another source.',{candidateId:text,offset:integer}),
  tool('inspect_sources','Inspect up to six promising candidates in one bounded batch to compare actual filenames, coverage and quality. Results include the first 100 files; use inspect_source for additional pages.',{candidateIds:list(text,6)}),
  tool('reopen_units','Explicitly retry previously unresolved entries after the user asks to continue or find better sources. Already downloaded or queued entries are preserved.',{workId:text,unitKeys:list(text),reason:text}),
  tool('queue_source','Queue an inspected source now. Interpret its name and files against the requested work. Provide your reason and optional explicit file-to-unit mappings for unusual names. Empty mappings uses episode numbers in filenames. Only requested missing units can be queued; paths always go to normal Plex libraries.',{candidateId:text,reason:text,mappings:list(object({fileIndex:integer,unitKeys:list(text,100)}),500)}),
  tool('mark_unresolved','After reasonable search alternatives fail, record exactly which missing entries could not be acquired and why. Do not use for future releases, which are excluded. This is visible incompleteness, never successful coverage.',{workId:text,unitKeys:list(text),reason:text}),
  tool('save_presentation','Create or extend an ADDITIONAL custom Plex show. Normal entries are retained. Entries reference saved work/unit IDs. Send batches for large shows. The same slot cannot be reassigned to a different item, preserving existing watch state. One media item can belong to multiple presentations. Cite chronology/grouping evidence.',{id:text,title:text,summary:text,seasons:list(object({number:integer,title:text}),100),entries:list(presentationEntry)}),
  tool('seal_manifest','Confirm all user selection, exclusion, grouping and presentation criteria were researched and represented. List any criteria that cannot be satisfied with reasons; never silently omit them. Subsequent manifest edits unseal it.',{summary:text,unresolvedCriteria:list(text,100)}),
  tool('finish_management','Finish a Plex/Torplex library or maintenance task after reading back its results. Does not mark acquisition gaps complete. Include successful call IDs from this user turn that verify the outcome; describe remaining limitations explicitly. Use finish for acquiring media.',{summary:text,verifiedCallIds:list(text,100),unresolved:list(text,100)}),
  tool('finish','Finish ONLY after every requested released item is already verified, queued, or explicitly unresolved, and presentation definitions are saved. Missing items reject this call and return control to you.',{summary:text}),
];

// Validate at the execution boundary too: strict model schemas are not a trust boundary.
export function validateToolArguments(name:string,args:unknown) {
  const spec=acquisitionTools.find(t=>t.name===name); if(!spec) throw new Error(`Unknown tool: ${name}`);
  const visit=(value:any,s:Schema,path:string)=>{
    const types=Array.isArray(s.type)?s.type:[s.type];
    const actual=value===null?'null':Array.isArray(value)?'array':typeof value==='number'&&Number.isInteger(value)?'integer':typeof value;
    if(!types.includes(actual)&&!(actual==='integer'&&types.includes('number')))throw new Error(`${path}: expected ${types.join('/')}`);
    if(s.enum&&!s.enum.includes(value))throw new Error(`${path}: invalid value`);
    if(typeof value==='number'&&(!Number.isFinite(value)||(s.minimum!==undefined&&value<s.minimum)||(s.maximum!==undefined&&value>s.maximum)))throw new Error(`${path}: out of range`);
    if(typeof value==='string'&&value.length>(s.maxLength||6000))throw new Error(`${path}: too long`);
    if(Array.isArray(value)){if(value.length>(s.maxItems||500))throw new Error(`${path}: too many entries; use batches`);value.forEach((v,i)=>visit(v,s.items!,`${path}[${i}]`));}
    if(value&&actual==='object'){for(const key of s.required||[])if(!(key in value))throw new Error(`${path}.${key}: required`);for(const key of Object.keys(value)){if(!s.properties?.[key])throw new Error(`${path}.${key}: unexpected`);visit(value[key],s.properties[key],`${path}.${key}`);}}
  };
  visit(args,spec.parameters,name);
}

import { assessPlexMediaQuality, qualityView, type SearchQualityProfile } from '../search-quality';
import type { IngestFile } from './ingest-files';
import type { ProbeResult } from './acquisition-source-probe';

/** A partial probe is evidence for its primary file only, never for an entire season pack. */
export function probedMediaQuality(profile:SearchQualityProfile,probe:ProbeResult|undefined,files:IngestFile[],selectedFiles:number[]) {
  const media=probe?.media as any;
  if(!probe||media?.status!=='readable-partial')return null;
  const primary=files.find(file=>probe.selectedFiles.includes(file.index)&&/\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i.test(file.path));
  if(!primary||!selectedFiles.includes(primary.index))return null;
  const video=media.streams?.find((stream:any)=>stream.codec_type==='video');
  if(!video)return null;
  const hdr=/^(smpte2084|arib-std-b67)$/i.test(video.color_transfer||'');
  const tenBit=/(?:p10|p12|p16|p010|p012|p016)/i.test(video.pix_fmt||'');
  const assessment=assessPlexMediaQuality(profile,{videoCodec:video.codec_name,height:video.height,videoProfile:`${hdr?'HDR ':''}${tenBit?'10bit':''}`});
  return {fileIndex:primary.index,path:primary.path,...qualityView(assessment),evidence:'Downloaded media headers; other files still require their own verification'};
}
export function assertProbedMediaQuality(profile:SearchQualityProfile,probe:ProbeResult|undefined,files:IngestFile[],selectedFiles:number[]) {
  const quality=probedMediaQuality(profile,probe,files,selectedFiles);
  if(quality?.status==='incompatible')throw new Error(`Actual downloaded media conflicts with playback preferences: ${quality.violations.join('; ')}`);
  return quality;
}

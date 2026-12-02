import {expect,test} from 'bun:test';
import {normalizeQualityProfile} from '../src/lib/search-quality';
import {assertProbedMediaQuality} from '../src/lib/server/acquisition-evidence';

test('measured incompatible video overrides a misleading release filename',()=>{
 const probe:any={selectedFiles:[1],media:{status:'readable-partial',streams:[{codec_type:'video',codec_name:'hevc',height:2160,pix_fmt:'yuv420p10le',color_transfer:'smpte2084'}]}};
 const files=[{index:1,path:'Film.1080p.x264.mkv',length:1000}];
 expect(()=>assertProbedMediaQuality(normalizeQualityProfile(undefined),probe,files,[1])).toThrow('Actual downloaded media');
});
test('partial inspection never claims evidence for a different selected episode',()=>{
 const probe:any={selectedFiles:[1,2],media:{status:'readable-partial',streams:[{codec_type:'video',codec_name:'hevc',height:2160}]}};
 const files=[{index:1,path:'S01E01.mkv',length:1000},{index:2,path:'S01E02.mkv',length:1000}];
 expect(assertProbedMediaQuality(normalizeQualityProfile(undefined),probe,files,[2])).toBeNull();
 expect(assertProbedMediaQuality(normalizeQualityProfile(undefined),{...probe,media:{status:'insufficient-data'}},files,[1])).toBeNull();
});
test('compatible media headers can establish compatibility despite an uninformative filename',()=>{
 const probe:any={selectedFiles:[1],media:{status:'readable-partial',streams:[{codec_type:'video',codec_name:'h264',height:1080,pix_fmt:'yuv420p',color_transfer:'bt709'}]}};
 expect(assertProbedMediaQuality(normalizeQualityProfile(undefined),probe,[{index:1,path:'Movie.mp4',length:1000}],[1])?.status).toBe('compatible');
});

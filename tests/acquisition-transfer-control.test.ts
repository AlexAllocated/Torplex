import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beginTransferReplacement, reconcileTransferReplacements, requestTransferReplacementPhase, transferIsHeld, waitForTransferReplacement, requestDownloadControl, reconcileDownloadControls, waitForDownloadControl } from '../src/lib/server/acquisition-transfer-control';

async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'torplex-handoff-'));const states:Record<string,Record<string,string>>={old:{status:'active'}};const items=[{id:'old'}];const running=new Set(['old']);let signals=0;
  const save=async()=>{await writeFile(join(root,'state.json'),JSON.stringify({items:states}));await writeFile(join(root,'manifest.json'),JSON.stringify({items}));};await save();
  await mkdir(join(root,'staging','old'),{recursive:true});await writeFile(join(root,'staging','old','video.mp4'),'partial bytes');await writeFile(join(root,'staging','old','video.mp4.aria2'),'piece state');
  const runtime={root,items,states,running,signalDownload:()=>{signals++;return true;},updateState:async(id:string,values:Record<string,string|null>)=>{states[id]||={};for(const [key,value]of Object.entries(values)){if(value===null)delete states[id][key];else states[id][key]=value;}await save();}};
  return {root,states,items,running,save,runtime,signals:()=>signals,cleanup:()=>rm(root,{recursive:true,force:true})};
}
describe('runner-owned transfer handoff',()=>{
  test('holds both sources until old aria2 exits; commits without deleting any old payload or piece state',async()=>{
    const f=await fixture();try{
      const op=await beginTransferReplacement(f.root,'old','new');
      expect(transferIsHeld(f.root,'old')).toBe(true);expect(transferIsHeld(f.root,'new')).toBe(true);
      await reconcileTransferReplacements(f.runtime);await reconcileTransferReplacements(f.runtime);expect(f.signals()).toBe(1);
      expect(existsSync(join(f.root,'control','replacements',`${op}.ack`))).toBe(false);
      f.running.clear();await reconcileTransferReplacements(f.runtime);expect((await waitForTransferReplacement(f.root,op,'ready')).status).toBe('ready');
      f.items.push({id:'new'});await f.save();await requestTransferReplacementPhase(f.root,op,'commit');await reconcileTransferReplacements(f.runtime);
      expect((await waitForTransferReplacement(f.root,op,'committed')).status).toBe('committed');expect(f.states.old.status).toBe('failed');expect(f.states.old.replacementQueueId).toBe('new');expect(f.states.new.status).toBe('pending');
      expect(transferIsHeld(f.root,'old')).toBe(false);expect(transferIsHeld(f.root,'new')).toBe(false);
      expect(await readFile(join(f.root,'staging','old','video.mp4'),'utf8')).toBe('partial bytes');expect(await readFile(join(f.root,'staging','old','video.mp4.aria2'),'utf8')).toBe('piece state');
      await reconcileTransferReplacements(f.runtime);expect(f.states.new.status).toBe('pending');
    }finally{await f.cleanup();}
  });
  test('an interrupted handoff resumes the original and prevents the provisional source from starting',async()=>{
    const f=await fixture();try{f.running.clear();const op=await beginTransferReplacement(f.root,'old','new');await reconcileTransferReplacements(f.runtime);f.items.push({id:'new'});await f.save();await requestTransferReplacementPhase(f.root,op,'abort');await reconcileTransferReplacements(f.runtime);expect(f.states.old.status).toBe('pending');expect(f.states.new.status).toBe('failed');expect(transferIsHeld(f.root,'old')).toBe(false);expect((await waitForTransferReplacement(f.root,op,'aborted')).status).toBe('aborted');}finally{await f.cleanup();}
  });
  test('expired durable holds recover after a web crash, even while an old graceful stop is still pending',async()=>{
    const f=await fixture();try{const op=await beginTransferReplacement(f.root,'old','new');await reconcileTransferReplacements(f.runtime);const path=join(f.root,'control','replacements',`${op}.json`);const value=JSON.parse(await readFile(path,'utf8'));value.expiresAt=0;await writeFile(path,JSON.stringify(value));await reconcileTransferReplacements(f.runtime);expect(transferIsHeld(f.root,'old')).toBe(false);expect(existsSync(join(f.root,'control','preempt','old'))).toBe(true);expect((await waitForTransferReplacement(f.root,op,'aborted')).status).toBe('aborted');}finally{await f.cleanup();}
  });
  test('protects import and rejects concurrent handoffs on either source',async()=>{
    const f=await fixture();try{f.states.old.status='organizing';await f.save();await expect(beginTransferReplacement(f.root,'old','new')).rejects.toThrow('importing');f.states.old.status='active';await f.save();await beginTransferReplacement(f.root,'old','new');await expect(beginTransferReplacement(f.root,'old','other')).rejects.toThrow('already in progress');}finally{await f.cleanup();}
  });
  test('pause survives restarts, resume releases it, and cancel/retry retain partial data',async()=>{
    const f=await fixture();try{const pause=await requestDownloadControl(f.root,'old','pause','user requested pause');await reconcileDownloadControls(f.runtime);expect(f.signals()).toBe(1);f.running.clear();await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,pause)).applied).toBe(true);expect(transferIsHeld(f.root,'old')).toBe(true);await reconcileDownloadControls(f.runtime);expect(transferIsHeld(f.root,'old')).toBe(true);
      const resume=await requestDownloadControl(f.root,'old','resume','continue this transfer');await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,resume)).applied).toBe(true);expect(transferIsHeld(f.root,'old')).toBe(false);
      const cancel=await requestDownloadControl(f.root,'old','cancel','stop this transfer');await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,cancel)).applied).toBe(true);expect(f.states.old.status).toBe('failed');expect(existsSync(join(f.root,'staging','old','video.mp4.aria2'))).toBe(true);
      const retry=await requestDownloadControl(f.root,'old','retry','retry retained pieces');await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,retry)).applied).toBe(true);expect(f.states.old.status).toBe('pending');
    }finally{await f.cleanup();}
  });
  test('abort re-reads provisional queue entries instead of releasing a stale runner snapshot',async()=>{
    const f=await fixture();try{f.running.clear();const op=await beginTransferReplacement(f.root,'old','new');await reconcileTransferReplacements(f.runtime);const stale={...f.runtime,items:[{id:'old'}],states:{old:{status:'pending'}}};f.items.push({id:'new'});await f.save();await requestTransferReplacementPhase(f.root,op,'abort');await reconcileTransferReplacements(stale);expect(f.states.new.status).toBe('failed');expect(f.states.new.replacementAborted).toBe('true');expect(transferIsHeld(f.root,'new')).toBe(false);await expect(requestDownloadControl(f.root,'new','retry','unsafe duplicate retry')).rejects.toThrow('replace_source');}finally{await f.cleanup();}
  });
  test('import markers survive pending recovery status and protect source replacement and deletion commands',async()=>{
    const f=await fixture();try{f.states.old={status:'pending',importStartedAt:'2026-10-24T00:00:00Z'};await f.save();await expect(beginTransferReplacement(f.root,'old','new')).rejects.toThrow('importing');await expect(requestDownloadControl(f.root,'old','cancel','cancel recovered import')).rejects.toThrow('importing');await expect(requestDownloadControl(f.root,'old','pause','pause recovered import')).rejects.toThrow('importing');f.running.clear();f.states.old.status='failed';await f.save();const retry=await requestDownloadControl(f.root,'old','retry','resume original import receipts');await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,retry)).applied).toBe(true);expect(f.states.old.status).toBe('pending');expect(f.states.old.importStartedAt).toBe('2026-10-24T00:00:00Z');}finally{await f.cleanup();}
  });
  test('recovers terminal command holds and a resume publication interrupted before claiming the paused hold',async()=>{
    const f=await fixture();try{f.running.clear();const pause=await requestDownloadControl(f.root,'old','pause','pause for testing');await reconcileDownloadControls(f.runtime);const hold=join(f.root,'control','hold','old');await writeFile(hold,JSON.stringify({operation:pause,kind:'operator-command'}));await reconcileDownloadControls(f.runtime);expect(JSON.parse(await readFile(hold,'utf8')).kind).toBe('operator-pause');
      const resume=await requestDownloadControl(f.root,'old','resume','resume after interruption');await writeFile(hold,JSON.stringify({operation:pause,kind:'operator-pause'}));await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,resume)).applied).toBe(true);expect(transferIsHeld(f.root,'old')).toBe(false);
      await writeFile(hold,JSON.stringify({operation:resume,kind:'operator-command'}));await reconcileDownloadControls(f.runtime);expect(transferIsHeld(f.root,'old')).toBe(false);
    }finally{await f.cleanup();}
  });
  test('a stale resume cannot undo a newer user pause after an interrupted command publication',async()=>{
    const f=await fixture();try{f.running.clear();const firstPause=await requestDownloadControl(f.root,'old','pause','pause once');await reconcileDownloadControls(f.runtime);const staleResume=await requestDownloadControl(f.root,'old','resume','resume old intent');const hold=join(f.root,'control','hold','old');await writeFile(hold,JSON.stringify({operation:firstPause,kind:'operator-pause'}));const laterPause=await requestDownloadControl(f.root,'old','pause','newer pause intent');await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,laterPause)).applied).toBe(true);await expect(waitForDownloadControl(f.root,staleResume)).rejects.toThrow();expect(transferIsHeld(f.root,'old')).toBe(true);expect(JSON.parse(await readFile(hold,'utf8')).operation).toBe(laterPause);}finally{await f.cleanup();}
  });
  test('replays the acknowledgement of a same-source import retry after its pending state was already saved',async()=>{
    const f=await fixture();try{f.running.clear();f.states.old={status:'failed',importStartedAt:'import-at'};await f.save();const retry=await requestDownloadControl(f.root,'old','retry','continue import recovery');await reconcileDownloadControls(f.runtime);await rm(join(f.root,'control','downloads',`${retry}.ack`));await writeFile(join(f.root,'control','hold','old'),JSON.stringify({operation:retry,kind:'operator-command'}));await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,retry)).applied).toBe(true);expect(f.states.old.status).toBe('pending');expect(f.states.old.importStartedAt).toBe('import-at');expect(transferIsHeld(f.root,'old')).toBe(false);}finally{await f.cleanup();}
  });
  test('tool-call replay reuses its durable acknowledgement without reapplying an obsolete action',async()=>{
    const f=await fixture();try{f.running.clear();const pause=await requestDownloadControl(f.root,'old','pause','pause this download','request:call-one');await reconcileDownloadControls(f.runtime);const resume=await requestDownloadControl(f.root,'old','resume','resume this download','request:call-two');await reconcileDownloadControls(f.runtime);expect((await waitForDownloadControl(f.root,resume)).applied).toBe(true);expect(await requestDownloadControl(f.root,'old','pause','pause this download','request:call-one')).toBe(pause);expect((await waitForDownloadControl(f.root,pause)).applied).toBe(true);await reconcileDownloadControls(f.runtime);expect(transferIsHeld(f.root,'old')).toBe(false);}finally{await f.cleanup();}
  });
});

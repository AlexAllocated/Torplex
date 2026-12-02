import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { newAgentJournal, type AgentJournal } from './acquisition-agent-model';
const path = (id: string) => {
  if (!/^ingest-[a-z0-9-]+$/i.test(id)) throw new Error('Invalid acquisition identifier');
  return join(process.env.BATCH_DIR || '/media/plex/.downloads/torrent-batch', 'agent-sessions', `${id}.json`);
};
export async function loadAgentJournal(id: string): Promise<AgentJournal> {
  try { return JSON.parse(await readFile(path(id),'utf8')); }
  catch(error) { if((error as NodeJS.ErrnoException).code === 'ENOENT') return newAgentJournal(); throw error; }
}
export async function saveAgentJournal(id: string, journal: AgentJournal) {
  const dest=path(id); await mkdir(dirname(dest),{recursive:true});
  const temp=`${dest}.${randomUUID()}.tmp`;
  await writeFile(temp,JSON.stringify(journal),{mode:0o600}); await rename(temp,dest);
}

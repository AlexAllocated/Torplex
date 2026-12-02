import type { IngestRequest, IngestWork } from './ingest-model';
export type IngestSearchTask = {
  id: string; workId: string; kind: 'movie' | 'series' | 'season' | 'episode';
  season?: number; episode?: number;
  status: 'pending' | 'searching' | 'waiting' | 'done';
  attempts: number; nextAttemptAt: string; lastAttemptAt?: string; message?: string;
};
export function taskGaps(work: IngestWork, task: IngestSearchTask) {
  return work.units.filter(unit => unit.status === 'missing'
    && (task.season === undefined || unit.season === task.season)
    && (task.episode === undefined || unit.episode === task.episode));
}
export function syncSearchTasks(request: IngestRequest) {
  const migrate = !request.searchTasks;
  const tasks = request.searchTasks ||= [];
  const add = (work: IngestWork, kind: IngestSearchTask['kind'], suffix: string, season?: number, episode?: number) => {
    const id = `${work.id}:${suffix}`;
    if (!tasks.some(task => task.id === id)) tasks.push({ id, workId: work.id, kind, season, episode, status: 'pending', attempts: 0, nextAttemptAt: '1970-01-01' });
  };
  for (const work of request.works) {
    if (work.type === 'movie') { add(work, 'movie', 'movie'); continue; }
    if (work.requiredSeasons.length > 1) add(work, 'series', 'series');
    // Newer releases tend to have live peers. Interleave seasons so stale early
    // episodes cannot hold up every other season's first attempt.
    const seasons = [...work.requiredSeasons].sort((a,b) => b-a);
    const numbers = [...new Set(work.units.flatMap(unit => unit.episode === undefined ? [] : [unit.episode]))].sort((a,b) => a-b);
    for (const [index, number] of numbers.entries()) {
      for (const season of seasons) {
        if (index === 0) add(work, 'season', `season-${season}`, season);
        const unit = work.units.find(unit => unit.season === season && unit.episode === number);
        if (unit) add(work, 'episode', unit.key, season, number);
      }
    }
  }
  if (migrate) {
    let interrupted: IngestSearchTask | undefined;
    for (const message of request.progress || []) {
      const work = request.works.find(work => message.includes(work.title));
      if (!work) continue;
      const episode = message.match(/\bS(\d+)E(\d+)\b/i);
      const season = message.match(/\bSeason (\d+)\b/i);
      const task = tasks.find(task => task.workId === work.id && (episode
        ? task.kind === 'episode' && task.season === Number(episode[1]) && task.episode === Number(episode[2])
        : season ? task.kind === 'season' && task.season === Number(season[1])
        : message.includes('Complete series') && task.kind === 'series'));
      if (!task) continue;
      if (message.includes('no usable manifest after')) {
        task.status = 'waiting'; task.attempts = 1;
        task.nextAttemptAt = new Date(Date.now() + 30 * 60_000).toISOString();
      } else if (/^(Searching|Checking) /.test(message)) interrupted = task;
    }
    if (interrupted?.status === 'pending') interrupted.status = 'searching';
  }
  for (const task of tasks) {
    const work = request.works.find(work => work.id === task.workId);
    if (!work || !taskGaps(work, task).length) task.status = 'done';
    else if (task.status === 'done') { task.status = 'pending'; task.nextAttemptAt = '1970-01-01'; }
  }
  return tasks;
}
export function nextSearchTask(request: IngestRequest, now = Date.now()) {
  const tasks = syncSearchTasks(request);
  return tasks.find(task => task.status === 'searching')
    || tasks.find(task => task.status === 'pending')
    || tasks.filter(task => task.status === 'waiting' && Date.parse(task.nextAttemptAt) <= now)
      .sort((a,b) => Date.parse(a.nextAttemptAt) - Date.parse(b.nextAttemptAt))[0];
}
export function searchTaskLabel(task: IngestSearchTask) {
  return task.kind === 'episode' ? `S${String(task.season).padStart(2,'0')}E${String(task.episode).padStart(2,'0')}`
    : task.kind === 'season' ? `Season ${task.season} packs` : task.kind === 'series' ? 'Series packs' : 'Movie';
}

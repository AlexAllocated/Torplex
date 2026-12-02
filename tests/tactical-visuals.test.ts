import { describe, expect, test } from 'bun:test';
import { buildTransferVisuals, episodeShape, episodeVisual, seasonColor, shapeMask, shapePath } from '../src/lib/tactical-visuals';
import type { IngestRequest, IngestWork } from '../src/lib/server/ingest-model';

function work(): IngestWork {
  return {
    id: 'show', title: 'Example Show', type: 'show', year: 2020, searchQuery: 'Example Show', notes: '',
    requiredSeasons: [1, 2], catalogComplete: true,
    units: [1, 2].flatMap(season => [1, 2, 3].map(episode => ({
      key: `S0${season}E0${episode}`, season, episode, title: `Episode ${episode}`, status: 'missing' as const,
    }))),
  };
}

function request(): IngestRequest {
  return {
    id: 'request', prompt: 'Example Show', status: 'working', approvedAt: '', createdAt: '', updatedAt: '2026-10-25',
    nextAttemptAt: '', qualityProfile: {} as IngestRequest['qualityProfile'], works: [work()], sources: [], rejectedSources: [], progress: [], message: '',
  };
}

describe('persistent tactical identities', () => {
  test('every season has its own stable color, with no dependence on active transfers', () => {
    const colors = Array.from({ length: 32 }, (_, i) => seasonColor(i + 1));
    expect(new Set(colors).size).toBe(32);
    expect(episodeVisual(3, 1).rgb).toBe(episodeVisual(3, 150).rgb);
    expect(episodeVisual(3, 1).shape).toBe(episodeVisual(11, 1).shape);
    expect(seasonColor(0)).not.toBe(seasonColor(1));
  });

  test('hundreds of episodes have genuinely different glyph paths, including composite shapes', () => {
    const episodes = Array.from({ length: 500 }, (_, i) => episodeShape(i));
    expect(new Set(episodes).size).toBe(500);
    expect(new Set(episodes.map(shapePath)).size).toBe(500);
    expect(shapePath('plus')).not.toBe(shapePath('cross'));
    expect(episodeShape(13)).toBe('circle+circle');
    expect(episodeShape(14)).toBe('circle+diamond');
    expect(episodeShape(157)).toBe('circle+circle+circle');
    expect(shapeMask('ring')).toContain(encodeURIComponent('fill-rule="evenodd"'));
    expect(shapePath('diamond+diamond')).not.toBe(shapePath('diamond'));
  });

  test('queue changes, reorderings, and replacement IDs do not change an episode identity', () => {
    const req = request();
    const first = { id: 'original', ingest: { requestId: req.id, workId: 'show', unitKeys: ['S02E03'] } };
    const second = { id: 'other', ingest: { requestId: req.id, workId: 'show', unitKeys: ['S01E01'] } };
    const original = buildTransferVisuals([first, second], [req]).get('original')!;
    expect(buildTransferVisuals([second, first], [req]).get('original')).toEqual(original);
    expect(buildTransferVisuals([first], [req]).get('original')).toEqual(original);
    const replacement = buildTransferVisuals([{ ...first, id: 'replacement' }], [req]).get('replacement')!;
    expect(replacement).toEqual(original);
    expect(original.members[0]).toMatchObject({ season: 2, episode: 3, unitKey: 'S02E03' });
  });

  test('season packs preserve every episode, and multiseason packs preserve both season colors', () => {
    const req = request();
    req.sources.push({ queueId: 'season', workId: 'show', unitKeys: ['S01E03', 'S01E01', 'S01E02'], sourceUrl: '', addedAt: '' });
    req.sources.push({ queueId: 'series', workId: 'show', unitKeys: req.works[0].units.map(unit => unit.key), sourceUrl: '', addedAt: '' });
    const map = buildTransferVisuals([{ id: 'season' }, { id: 'series' }], [req]);
    const season = map.get('season')!;
    expect(season.shape).toBe('pack');
    expect(season.isPack).toBe(true);
    expect(season.members.map(member => member.episode)).toEqual([1, 2, 3]);
    expect(new Set(season.members.map(member => member.rgb)).size).toBe(1);
    const series = map.get('series')!;
    expect(series.members).toHaveLength(6);
    expect(new Set(series.members.map(member => member.rgb)).size).toBe(2);
    expect(series.members.map(member => member.unitKey)).toEqual(['S01E01', 'S01E02', 'S01E03', 'S02E01', 'S02E02', 'S02E03']);
  });

  test('source and queue associations deduplicate adopted requests without inventing missing membership', () => {
    const req = request();
    req.sources.push({ queueId: 'shared', workId: 'show', unitKeys: ['S01E01', 'missing-key'], sourceUrl: '', addedAt: '' });
    const adopted = structuredClone(req);
    adopted.id = 'adopted';
    adopted.updatedAt = '2026-10-26';
    adopted.works[0].id = 'adopted-show';
    adopted.sources[0].workId = 'adopted-show';
    const item = { id: 'shared', ingest: { requestId: req.id, workId: 'show', catalogKey: 'show:example show:2020', unitKeys: ['S01E01'] } };
    const visual = buildTransferVisuals([item], [req, adopted]).get(item.id)!;
    expect(visual.members).toHaveLength(1);
    expect(visual.members[0].requestId).toBe(adopted.id);
    expect(buildTransferVisuals([item], [adopted, req]).get(item.id)).toEqual(visual);
  });

  test('movies and unassociated torrents retain stable fallbacks without pretending to be episodes', () => {
    const req = request();
    req.works = [{ ...work(), id: 'movie', type: 'movie', title: 'Movie', units: [{ key: 'movie', title: 'Movie', status: 'missing' }] }];
    const movie = { id: 'movie-transfer', ingest: { requestId: req.id, workId: 'movie', unitKeys: ['movie'] } };
    const unknown = { id: 'unknown', title: 'Unlinked Show S01 Complete' };
    const map = buildTransferVisuals([movie, unknown], [req]);
    expect(map.get(movie.id)?.members[0].season).toBeUndefined();
    expect(map.get(movie.id)?.members[0].episode).toBeUndefined();
    expect(map.get(movie.id)?.isPack).toBe(false);
    expect(map.get(unknown.id)?.members).toEqual([]);
    expect(map.get(unknown.id)?.associated).toBe(false);
    expect(buildTransferVisuals([unknown], []).get(unknown.id)).toEqual(map.get(unknown.id));
  });
});

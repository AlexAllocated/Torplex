import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { completeSeasonEpisodes } from '../../src/lib/server/episode-guide';
mock.module('../../src/lib/server/episode-guide', () => ({
  completeSeasonEpisodes,
  loadEpisodeGuide: async () => ({ show: {url:'https://www.tvmaze.com/shows/1'},
    seasons:[{number:1,episodeOrder:2,endDate:'2020-01-02'},{number:2,episodeOrder:1,endDate:'2021-01-01'}],
    episodes:[{season:1,number:1,name:'One',airdate:'2020-01-01'},{season:2,number:1,name:'Two',airdate:'2021-01-01'}] })
}));
const { buildIngestCatalog } = await import('../../src/lib/server/ingest-catalog');
const [work] = await buildIngestCatalog([{id:'test',title:'Example Show',year:2020,type:'show',requiredSeasons:[1,2],searchQuery:'Example Show',notes:''}]);
assert.equal(work.catalogComplete,false);
assert.deepEqual(work.units.map(u=>u.key),['S01E01','S02E01']);
assert.match(work.catalogNote!,/Season 1:/);
console.log('PASS: uncertain season retains known episodes and does not block other seasons');

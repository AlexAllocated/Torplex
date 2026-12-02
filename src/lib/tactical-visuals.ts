import type { IngestRequest, IngestWork } from './server/ingest-model';

/** IDs describe media, never positions in the current transfer queue. */
export type EpisodeVisual = {
  season: number;
  episode: number;
  shape: string;
  rgb: string;
  label: string;
};

export type TacticalMember = {
  identity: string;
  requestId: string;
  workId: string;
  workKey: string;
  workTitle: string;
  unitKey: string;
  season?: number;
  episode?: number;
  shape: string;
  rgb: string;
  label: string;
};

export type TransferVisual = {
  shape: string;
  rgb: string;
  label: string;
  members: TacticalMember[];
  isPack: boolean;
  associated: boolean;
};

export type TacticalTransfer = {
  id: string;
  title?: string;
  name?: string;
  ingest?: { requestId: string; workId: string; catalogKey?: string; unitKeys: string[] };
};

const seasonPalette = [
  '86, 170, 255', '255, 177, 82', '153, 215, 108', '190, 140, 255',
  '255, 112, 136', '67, 218, 205', '247, 224, 105', '150, 174, 255',
  '239, 139, 213', '208, 235, 159', '161, 223, 255', '255, 197, 180',
] as const;

const fallbackRgb = '233, 129, 129';
export const episodeShapes = [
  'circle', 'diamond', 'triangle', 'square', 'hexagon', 'star',
  'plus', 'cross', 'chevron', 'hourglass', 'pentagon', 'ring',
] as const;

function ordinal(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** Additional seasons use a golden-angle hue sequence rather than wrap the palette. */
export function seasonColor(season: number): string {
  const number = ordinal(season, 0);
  if (number === 0) return '202, 205, 220';
  if (number <= seasonPalette.length) return seasonPalette[number - 1];
  const hue = ((number - seasonPalette.length) * 137.507764 + 18) % 360;
  const saturation = .72;
  const lightness = .67;
  const channel = (offset: number) => {
    const k = (offset + hue / 30) % 12;
    const a = saturation * Math.min(lightness, 1 - lightness);
    return Math.round(255 * (lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `${channel(0)}, ${channel(8)}, ${channel(4)}`;
}

export const seasonRgb = seasonColor;

/** Twelve singles, then every ordered pair, then triples, without modulo collisions. */
export function episodeShape(episode: number): string {
  const number = ordinal(episode, 1);
  if (number === 0) return 'episode-zero';
  let index = number - 1;
  let width = 1;
  let count = episodeShapes.length;
  while (index >= count) {
    index -= count;
    width += 1;
    count *= episodeShapes.length;
  }
  const parts: string[] = Array(width);
  for (let position = width - 1; position >= 0; position -= 1) {
    parts[position] = episodeShapes[index % episodeShapes.length];
    index = Math.floor(index / episodeShapes.length);
  }
  return parts.join('+');
}

export function episodeVisual(season: number, episode: number): EpisodeVisual {
  const s = ordinal(season, 0);
  const e = ordinal(episode, 1);
  return {
    season: s,
    episode: e,
    shape: episodeShape(e),
    rgb: seasonColor(s),
    label: `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`,
  };
}

type Point = [number, number];
const rounded = (value: number) => Number(value.toFixed(3));

function primitivePath(shape: string, cx: number, cy: number, radius: number): string {
  const x = (value: number) => rounded(cx + value * radius);
  const y = (value: number) => rounded(cy + value * radius);
  const polygon = (points: Point[]) => points.map(([px, py], index) => `${index ? 'L' : 'M'}${x(px)} ${y(py)}`).join(' ') + ' Z';
  const circle = (r: number) => `M${x(-r)} ${y(0)} A${rounded(radius * r)} ${rounded(radius * r)} 0 1 0 ${x(r)} ${y(0)} A${rounded(radius * r)} ${rounded(radius * r)} 0 1 0 ${x(-r)} ${y(0)} Z`;
  const regular = (sides: number, offset = -Math.PI / 2) => polygon(Array.from({ length: sides }, (_, i) => [Math.cos(offset + i * 2 * Math.PI / sides), Math.sin(offset + i * 2 * Math.PI / sides)]));
  switch (shape) {
    case 'square': return polygon([[-.85, -.85], [.85, -.85], [.85, .85], [-.85, .85]]);
    case 'triangle': return polygon([[0, -1], [1, .85], [-1, .85]]);
    case 'diamond': return polygon([[0, -1], [1, 0], [0, 1], [-1, 0]]);
    case 'pentagon': return regular(5);
    case 'hexagon': return regular(6, 0);
    case 'star': return polygon(Array.from({ length: 10 }, (_, i) => {
      const angle = -Math.PI / 2 + i * Math.PI / 5;
      const r = i % 2 ? .43 : 1;
      return [Math.cos(angle) * r, Math.sin(angle) * r];
    }));
    case 'plus': return polygon([[-.3, -1], [.3, -1], [.3, -.3], [1, -.3], [1, .3], [.3, .3], [.3, 1], [-.3, 1], [-.3, .3], [-1, .3], [-1, -.3], [-.3, -.3]]);
    case 'cross': return polygon([[-.55, -1], [0, -.45], [.55, -1], [1, -.55], [.45, 0], [1, .55], [.55, 1], [0, .45], [-.55, 1], [-1, .55], [-.45, 0], [-1, -.55]]);
    case 'chevron': return polygon([[-1, -1], [0, -1], [1, 0], [0, 1], [-1, 1], [0, 0]]);
    case 'hourglass': return polygon([[-1, -1], [1, -1], [.3, 0], [1, 1], [-1, 1], [-.3, 0]]);
    case 'ring': return `${circle(1)} ${circle(.53)}`;
    case 'episode-zero': return `${circle(1)} ${circle(.6)} ${circle(.2)}`;
    default: return circle(1);
  }
}

/** Use fill-rule="evenodd" in SVG and fill(path, 'evenodd') on canvas. */
export function shapePath(shape: string): string {
  if (shape === 'pack') {
    return 'M2 5 L12 1 L22 5 L12 9 Z M2 10 L12 14 L22 10 L22 14 L12 18 L2 14 Z M2 17 L12 21 L22 17 L22 20 L12 24 L2 20 Z';
  }
  const parts = shape.split('+');
  if (parts.length === 1) return primitivePath(parts[0], 12, 12, 10);
  const spacing = 24 / parts.length;
  const radius = spacing * .45;
  return parts.map((part, i) => primitivePath(part, spacing * (i + .5), 12, radius)).join(' ');
}

export function shapeMask(shape: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="white" fill-rule="evenodd" d="${shapePath(shape)}"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export const glyphMask = shapeMask;

export function tacticalWorkKey(work: Pick<IngestWork, 'type' | 'title' | 'year'>): string {
  const title = work.title.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  return `${work.type}:${title}:${work.year ?? ''}`;
}

function hash(value: string): number {
  let result = 2166136261;
  for (let i = 0; i < value.length; i += 1) result = Math.imul(result ^ value.charCodeAt(i), 16777619);
  return result >>> 0;
}

/** Resolve only explicit manifest coverage; never infer pack membership from torrent names. */
export function buildTransferVisuals(items: readonly TacticalTransfer[], requests: readonly IngestRequest[]): Map<string, TransferVisual> {
  const visuals = new Map<string, TransferVisual>();
  const orderedRequests = [...requests].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  for (const item of items) {
    const members = new Map<string, TacticalMember>();
    for (const request of orderedRequests) {
      const associations = request.sources.filter(source => source.queueId === item.id);
      if (item.ingest?.requestId === request.id) associations.push({
        queueId: item.id,
        workId: item.ingest.workId,
        unitKeys: item.ingest.unitKeys,
        sourceUrl: '',
        addedAt: '',
      });
      // A transferred/adopted request can retain the original queue association.
      if (item.ingest?.catalogKey && item.ingest.requestId !== request.id) {
        for (const work of request.works) {
          if (tacticalWorkKey(work) === item.ingest.catalogKey) associations.push({
            queueId: item.id, workId: work.id, unitKeys: item.ingest.unitKeys, sourceUrl: '', addedAt: '',
          });
        }
      }
      for (const association of associations) {
        const work = request.works.find(candidate => candidate.id === association.workId);
        if (!work) continue;
        const unitKeys = new Set(association.unitKeys);
        for (const unit of work.units) {
          if (!unitKeys.has(unit.key)) continue;
          const identity = `${tacticalWorkKey(work)}:${unit.key}`;
          if (members.has(identity)) continue;
          const episode = work.type === 'show' && unit.season !== undefined && unit.episode !== undefined
            ? episodeVisual(unit.season, unit.episode) : undefined;
          members.set(identity, {
            identity, requestId: request.id, workId: work.id, workKey: tacticalWorkKey(work), workTitle: work.title, unitKey: unit.key,
            season: episode?.season, episode: episode?.episode,
            shape: episode?.shape ?? episodeShapes[hash(identity) % episodeShapes.length],
            rgb: episode?.rgb ?? fallbackRgb,
            label: episode ? `${work.title} · ${episode.label} · ${unit.title}` : work.title,
          });
        }
      }
    }
    const sorted = [...members.values()].sort((a, b) => a.workTitle.localeCompare(b.workTitle)
      || (a.season ?? -1) - (b.season ?? -1) || (a.episode ?? -1) - (b.episode ?? -1)
      || a.identity.localeCompare(b.identity));
    const first = sorted[0];
    const isPack = sorted.length > 1;
    visuals.set(item.id, {
      shape: isPack ? 'pack' : first?.shape ?? episodeShapes[hash(item.id) % episodeShapes.length],
      rgb: first?.rgb ?? fallbackRgb,
      label: isPack ? `${first.workTitle} · ${sorted.length} entries in this transfer` : first?.label ?? item.title ?? item.name ?? item.id,
      members: sorted,
      isPack,
      associated: sorted.length > 0,
    });
  }
  return visuals;
}

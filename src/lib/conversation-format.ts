/** A deliberately small, escaped Markdown subset for conversational replies. */
export type InlinePart = { kind: 'text' | 'bold' | 'code' | 'link'; text: string; href?: string };
export type MessageBlock = { kind: 'paragraph'; parts: InlinePart[] } | { kind: 'list'; ordered: boolean; start: number; items: InlinePart[][] };

export function formatInline(value: string): InlinePart[] {
  const parts: InlinePart[] = [];
  const tokens = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\[\]\n]+)\]\(([^\s()[\]]+)\)/g;
  let end = 0;
  for (const match of value.matchAll(tokens)) {
    const index = match.index!;
    if (index > end) parts.push({ kind: 'text', text: value.slice(end, index) });
    if (match[1] !== undefined) parts.push({ kind: 'bold', text: match[1] });
    else if (match[2] !== undefined) parts.push({ kind: 'code', text: match[2] });
    else {
      let href: string | undefined;
      try { const url = new URL(match[4]); if (['https:', 'http:'].includes(url.protocol)) href = url.href; } catch { /* Invalid links remain literal text. */ }
      parts.push(href ? { kind: 'link', text: match[3], href } : { kind: 'text', text: match[0] });
    }
    end = index + match[0].length;
  }
  if (end < value.length) parts.push({ kind: 'text', text: value.slice(end) });
  return parts;
}

export function formatMessage(value: string): MessageBlock[] {
  const blocks: MessageBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => { if (paragraph.length) { blocks.push({ kind: 'paragraph', parts: formatInline(paragraph.join('\n')) }); paragraph = []; } };
  let currentList: Extract<MessageBlock, { kind: 'list' }> | undefined;
  for (const line of value.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) { flush(); currentList = undefined; continue; }
    const list = line.match(/^\s{0,3}(?:([-*+])|(\d{1,4})[.)])\s+(.+)$/);
    if (list) {
      flush();
      const ordered = !!list[2];
      if (!currentList || currentList.ordered !== ordered) { currentList = { kind: 'list', ordered, start: ordered ? Number(list[2]) : 1, items: [] }; blocks.push(currentList); }
      currentList.items.push(formatInline(list[3]));
    } else { currentList = undefined; paragraph.push(line); }
  }
  flush();
  return blocks;
}

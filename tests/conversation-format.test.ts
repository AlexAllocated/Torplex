import { expect, test } from 'bun:test';
import { formatInline, formatMessage } from '../src/lib/conversation-format';

test('conversational formatting preserves paragraphs, emphasis, code, and list order', () => {
  expect(formatMessage('**Ready.**\n\n- First `episode`\n- Second\n\n3. Third\n4. Fourth')).toEqual([
    { kind: 'paragraph', parts: [{ kind: 'bold', text: 'Ready.' }] },
    { kind: 'list', ordered: false, start: 1, items: [[{ kind: 'text', text: 'First ' }, { kind: 'code', text: 'episode' }], [{ kind: 'text', text: 'Second' }]] },
    { kind: 'list', ordered: true, start: 3, items: [[{ kind: 'text', text: 'Third' }], [{ kind: 'text', text: 'Fourth' }]] },
  ]);
});
test('only absolute HTTP links become anchors; scripts and HTML stay text', () => {
  expect(formatInline('[source](https://example.com/episodes?q=1&year=2026)')).toEqual([{ kind: 'link', text: 'source', href: 'https://example.com/episodes?q=1&year=2026' }]);
  for (const url of ['javascript:alert(1)', 'data:text/html,hello', 'file:///etc/passwd', '//example.com', '/api/conversation']) {
    const parts = formatInline(`[unsafe](${url})`);
    expect(parts.some(part => part.kind === 'link')).toBe(false);
    expect(parts.map(part => part.text).join('')).toBe(`[unsafe](${url})`);
  }
  expect(formatInline('<img src=x onerror=alert(1)>')).toEqual([{ kind: 'text', text: '<img src=x onerror=alert(1)>' }]);
});
test('incomplete streamed formatting stays readable', () => {
  expect(formatInline('Checking **the next')).toEqual([{ kind: 'text', text: 'Checking **the next' }]);
  expect(formatMessage('One line\ncontinues.\n\nNext paragraph.')).toHaveLength(2);
});

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { QuestionWpPreview, readWpFile } from './question-wp';

const text = '    indented code\n\n# 查看记录\n\n- 核对日期\n- 核对数量\n';
function file(name: string, bytes: Uint8Array) {
  return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer } as File;
}
afterEach(cleanup);
it('renders legacy and uploaded Markdown, preserving code indentation and suppressing external resources and raw HTML', async () => {
  const { container } = render(<QuestionWpPreview markdown={`${text}\n![图片说明](https://example.invalid/image.png)\n\n<script>alert(1)</script>\n\n<iframe src="https://example.invalid/"></iframe>`} />);
  expect(await screen.findByRole('heading', { name: '查看记录' })).toBeTruthy();
  expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(2);
  expect(container.querySelector('pre code')?.textContent).toContain('indented code');
  expect(container.querySelector('img,iframe,script')).toBeNull();
  expect(screen.getByText('图片说明')).toBeTruthy();
});
it('accepts UTF-8 Markdown without changing its source and rejects binaries, invalid encoding, oversized or empty files', async () => {
  const bytes = new TextEncoder().encode(text);
  await expect(readWpFile(file('说明.MD', bytes))).resolves.toBe(text);
  for (const invalid of [file('备注.txt', bytes), file('伪装.md', Uint8Array.of(0, 1)), file('损坏.md', Uint8Array.of(0xff)),
    file('空.md', new Uint8Array()), file('长.md', new Uint8Array(96_001))]) await expect(readWpFile(invalid)).rejects.toThrow();
});

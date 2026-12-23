'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import dynamic from 'next/dynamic';
import { useId, useRef } from 'react';
import { Button } from '@/components/ui/button';

const Markdown = dynamic(() => import('react-markdown'), {
  loading: () => <ContentActivity label="正在载入 WP" />,
});

export function QuestionWpPreview({ markdown }: { markdown: string }) {
  return <article aria-label="WP 预览" tabIndex={0} className="max-h-44 min-h-12 overflow-auto rounded-[var(--radius)] border border-border bg-muted/30 p-3 text-sm leading-relaxed [overflow-wrap:anywhere] [&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_h1]:font-bold [&_h2]:font-bold [&_h3]:font-semibold [&_p+p]:mt-2 [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-6 [&_ol]:pl-6 [&_pre]:overflow-auto [&_pre]:bg-muted [&_pre]:p-2 [&_blockquote]:border-l-2 [&_blockquote]:pl-3">
    {markdown ? <Markdown skipHtml components={{
      img: ({ alt }) => alt ? <span>{alt}</span> : null,
      a: ({ children }) => <span>{children}</span>,
      input: () => null,
    }}>{markdown}</Markdown> : <p className="text-muted-foreground">未提供 WP</p>}
  </article>;
}

export function QuestionWpField({ markdown, filename, readonly, onSelect }: {
  markdown: string; filename: string; readonly: boolean; onSelect: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const statusId = useId();
  return <div className="grid gap-2">
    <div className="flex min-w-0 flex-wrap items-center gap-2.5"><strong className="text-sm font-semibold">WP</strong>
    {!readonly && <>
      <input ref={input} type="file" hidden accept=".md,.markdown" aria-label="上传 WP Markdown 文件" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) onSelect(file);
      }} />
      <Button type="button" variant="outline" size="sm" aria-describedby={statusId} onClick={() => input.current?.click()}>
        {markdown ? '更换 WP 文件' : '选择 WP 文件'}
      </Button>
    </>}
      <span id={statusId} aria-live="polite" className="min-w-0 break-all text-sm text-muted-foreground">
        {filename || (markdown ? '已有 WP' : '.md、.markdown')}
      </span>
    </div>
    {markdown && <QuestionWpPreview markdown={markdown} />}
  </div>;
}

export async function readWpFile(file: File): Promise<string> {
  if (!/\.(md|markdown)$/i.test(file.name)) throw new Error('请选择 .md 或 .markdown 文件。');
  if (file.size > 96_000) throw new Error('WP 文件最多 96,000 字节。');
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new Error('无法读取 WP，请使用 UTF-8 编码的 Markdown 文件。'); }
  if (!content.trim() || content.length > 32_000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) throw new Error('WP 需要有效的 Markdown 文本，最多 32,000 字。');
  return content;
}

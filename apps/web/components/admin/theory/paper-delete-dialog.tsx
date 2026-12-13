'use client';

import { Button } from '@/components/ui/button';
import { AdminDialog } from '../shared/admin-dialog';
import { contentApi } from './content-model';
import { ErrorMessage, useTheoryMutation, useTheoryRead, useTheoryRequest } from './workspace';

type DeletePreview = {
  title: string;
  version: number;
  canDelete: boolean;
  hasHistory: boolean;
  tasks: { title: string; className: string }[];
};

export function PaperDeleteDialog({ id, onClose, onDeleted }: {
  id: string;
  onClose: () => void;
  onDeleted: (title: string) => void;
}) {
  const { request } = useTheoryRequest();
  const path = `${contentApi}/papers/${encodeURIComponent(id)}`;
  const preview = useTheoryRead<DeletePreview>(request, `${path}/delete-preview`);
  const mutation = useTheoryMutation();
  const data = preview.data;
  const remove = () => {
    if (!data?.canDelete) return;
    void mutation.run(() => request(`${path}?expectedVersion=${data.version}`, 'DELETE').catch(error => {
      preview.retry();
      throw error;
    }), () => onDeleted(data.title));
  };
  return <AdminDialog open size="compact" title="删除试卷" closeLabel="关闭删除试卷" pending={mutation.busy} returnFocusId={`paper-more-${id}`}
    onOpenChange={open => { if (!open) onClose(); }}
    footer={<>
      <Button type="button" variant="outline" disabled={mutation.busy} onClick={onClose}>{data?.canDelete ? '取消' : '关闭'}</Button>
      {data?.canDelete && <Button type="button" variant="destructive" disabled={mutation.busy} onClick={remove}>确认删除</Button>}
    </>}>
    <div className="grid gap-3 text-sm [overflow-wrap:anywhere]">
      {!data && !preview.error && <p role="status">正在检查任务引用…</p>}
      {data?.canDelete && <>
        <p>确认删除“{data.title}”？</p>
        {data.hasHistory && <p className="text-muted-foreground">已结束的任务仍可查看原卷面和成绩。</p>}
      </>}
      {data && !data.canDelete && <>
        <p>有未结束的任务引用“{data.title}”，暂时无法删除。</p>
        {data.tasks.length > 0 && <ul aria-label="引用试卷的任务" className="grid gap-2">
          {data.tasks.map((task, i) => <li key={i} className="break-words"><strong>{task.title}</strong> · {task.className}</li>)}
        </ul>}
        <p className="text-muted-foreground">任务结束后可以删除。草稿也可以先换一份试卷。</p>
      </>}
      <ErrorMessage message={preview.error} retry={preview.retry} />
      <ErrorMessage message={mutation.error} />
    </div>
  </AdminDialog>;
}

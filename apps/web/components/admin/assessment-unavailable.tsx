import { AdminPageHeader } from './shared/admin-page-header';

export function AssessmentUnavailable({ title }: { title: string }) {
  return <div className="admin-screen"><section className="admin-workbench-surface">
    <AdminPageHeader title={title} description="查看开放的考核与练习。" />
    <p className="mt-2 text-sm text-muted-foreground">考试、练习和成绩会在后续阶段开放。当前没有可开始的任务。</p>
  </section></div>;
}

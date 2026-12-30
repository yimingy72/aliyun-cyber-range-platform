'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { readTheoryDirectory } from '@/lib/theory-directory-read';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { ContentActivity } from '../shared/content-activity';
import { useAbortController, useLatestRef } from '../shared/use-async-helpers';
import { useTeachingWorkspaceScope } from '../teaching-workspace-scope';
import { learningApi, taskKindLabel, type PublishedRecord } from './assessment-model';
import { useResultRefresh } from './learner-task-navigation';
import { dateLabel, ErrorMessage, reason, type PageData } from './workspace';
import workspaceStyles from './workspace.module.css';
import learnerStyles from './learner-assessment.module.css';

const styles = { ...workspaceStyles, ...learnerStyles };

const RECORDS_DIALOG_CLASS = [
  styles.recordsDialog,
  'h-[min(44rem,calc(100dvh-4rem))] max-h-[calc(100dvh-2rem)]',
  '[&>.admin-dialog-body]:flex [&>.admin-dialog-body]:min-h-0',
  '[&>.admin-dialog-body]:flex-col [&>.admin-dialog-body]:overflow-hidden!',
].join(' ');

type RecordsPage = PageData<PublishedRecord> & {
  serverNow: string;
  nextCheckAt?: string | null;
};

function formatAggregateScore(record: PublishedRecord) {
  if (record.aggregateScore === null) return '待核算';
  const mode = record.aggregation === 'highest' ? '最高一次' : '最后一次';
  return `${record.aggregateScore}（${mode}）`;
}

export type LearnerTaskRecordsDialogProps = {
  taskId: string;
  taskTitle?: string;
  returnFocusId?: string;
  onClose: () => void;
};

export function LearnerTaskRecordsDialog({
  taskId,
  taskTitle,
  returnFocusId,
  onClose,
}: LearnerTaskRecordsDialogProps) {
  const { session, source } = useTeachingWorkspaceScope();
  const tokenRef = useLatestRef(session.token);
  const sessionKey = session.token
    ? `${session.profile?.id ?? ''}:${session.sessionGeneration ?? 0}`
    : '';

  const listAbort = useAbortController();
  const detailAbort = useAbortController();

  const [page, setPage] = useState(1);
  const [listTick, setListTick] = useState(0);
  const [recordsPage, setRecordsPage] = useState<RecordsPage | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(null);

  const [detailsByAttempt, setDetailsByAttempt] = useState<Record<string, PublishedRecord>>({});
  const [detailErrorByAttempt, setDetailErrorByAttempt] = useState<Record<string, string>>({});
  const [detailTick, setDetailTick] = useState(0);

  const retryList = useCallback(() => setListTick((value) => value + 1), []);
  const retryDetail = useCallback(() => setDetailTick((value) => value + 1), []);

  useEffect(() => {
    setPage(1);
    setRecordsPage(null);
    setSelectedAttemptId(null);
    setDetailsByAttempt({});
    setDetailErrorByAttempt({});
  }, [taskId, source]);

  useEffect(() => {
    const activeToken = readAdminSession()?.token ?? tokenRef.current;
    if (!activeToken) {
      setListLoading(false);
      setListError('登录状态已失效。');
      return;
    }
    const controller = listAbort.nextSignal();
    setListLoading(true);
    setListError('');
    const query = new URLSearchParams({
      taskId,
      page: String(page),
      pageSize: '20',
    });
    const path = `${learningApi}/records?${query}`;
    void readTheoryDirectory<RecordsPage>(
      resolveAdminApiBaseUrl(),
      activeToken,
      null,
      path,
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setRecordsPage(data);
        setSelectedAttemptId((current) =>
          current && data.items.some((item) => item.attemptId === current)
            ? current
            : (data.items[0]?.attemptId ?? null),
        );
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setListError(reason(failure));
      })
      .finally(() => {
        listAbort.clear(controller);
        if (!controller.signal.aborted) setListLoading(false);
      });
    return () => listAbort.abort();
  }, [taskId, page, listTick, sessionKey, source, listAbort, tokenRef]);

  const refreshDelay = recordsPage?.nextCheckAt
    ? Date.parse(recordsPage.nextCheckAt) - Date.parse(recordsPage.serverNow)
    : null;
  useResultRefresh(recordsPage?.serverNow, refreshDelay, retryList);

  const items = recordsPage?.items ?? [];
  const selectedRecord = items.find((item) => item.attemptId === selectedAttemptId) ?? items[0] ?? null;
  const needsDetail = Boolean(selectedRecord?.kind === 'practice' && selectedRecord.hasExplanations);
  const cachedDetail = selectedRecord ? detailsByAttempt[selectedRecord.attemptId] : undefined;
  const verified = cachedDetail
    && cachedDetail.attemptId === selectedRecord?.attemptId
    && cachedDetail.taskId === selectedRecord.taskId
    ? cachedDetail
    : undefined;
  const detailError = selectedRecord ? detailErrorByAttempt[selectedRecord.attemptId] : undefined;

  const selectedId = selectedRecord?.attemptId ?? null;
  const selectedTaskId = selectedRecord?.taskId ?? null;
  const hasVerified = Boolean(verified);

  useEffect(() => {
    if (!selectedId || !selectedTaskId || !needsDetail || hasVerified) {
      detailAbort.abort();
      return;
    }
    const activeToken = readAdminSession()?.token ?? tokenRef.current;
    if (!activeToken) {
      setDetailErrorByAttempt((prev) => ({ ...prev, [selectedId]: '登录状态已失效。' }));
      return;
    }
    const controller = detailAbort.nextSignal();
    setDetailErrorByAttempt((prev) => {
      if (!(selectedId in prev)) return prev;
      const next = { ...prev };
      delete next[selectedId];
      return next;
    });
    const path = `${learningApi}/records/${encodeURIComponent(selectedId)}`;
    void readTheoryDirectory<PublishedRecord>(
      resolveAdminApiBaseUrl(),
      activeToken,
      null,
      path,
      controller.signal,
    )
      .then((loaded) => {
        if (controller.signal.aborted) return;
        if (loaded.attemptId === selectedId && loaded.taskId === selectedTaskId) {
          setDetailsByAttempt((prev) => ({ ...prev, [selectedId]: loaded }));
        } else {
          setDetailErrorByAttempt((prev) => ({ ...prev, [selectedId]: '无法核对本轮成绩明细。' }));
        }
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setDetailErrorByAttempt((prev) => ({ ...prev, [selectedId]: reason(failure) }));
      })
      .finally(() => {
        detailAbort.clear(controller);
      });
    return () => detailAbort.abort();
  }, [selectedId, selectedTaskId, needsDetail, hasVerified, detailTick, sessionKey, source, detailAbort, tokenRef]);

  const totalPages = recordsPage ? Math.max(1, Math.ceil(recordsPage.total / recordsPage.pageSize)) : 1;
  const dialogTitle = selectedRecord?.taskTitle ?? taskTitle ?? '本场成绩';

  return (
    <AdminDialog
      open
      size="wide"
      title={dialogTitle}
      titleBadge={
        selectedRecord ? (
          <span className="admin-pill admin-pill-neutral">第 {selectedRecord.number} 轮</span>
        ) : undefined
      }
      closeLabel="关闭本场成绩"
      className={RECORDS_DIALOG_CLASS}
      returnFocusId={returnFocusId}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          {recordsPage && totalPages > 1 ? (
            <div className="mr-auto flex items-center gap-2 text-xs text-muted-foreground">
              <span>第 {page} / {totalPages} 页</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page <= 1 || listLoading}
                onClick={() => setPage((value) => Math.max(1, value - 1))}
              >
                上一页
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page >= totalPages || listLoading}
                onClick={() => setPage((value) => Math.min(totalPages, value + 1))}
              >
                下一页
              </Button>
            </div>
          ) : null}
          <Button type="button" variant="outline" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      {listError && !recordsPage ? (
        <ErrorMessage message={listError} retry={retryList} />
      ) : listLoading && !recordsPage ? (
        <ContentActivity label="正在加载本场成绩" />
      ) : !selectedRecord ? (
        <AdminNotice tone="info">
          {recordsPage?.nextCheckAt
            ? '开放时段结束并完成判分后，成绩会自动显示。'
            : '暂无可查看的成绩。'}
        </AdminNotice>
      ) : (
        <>
          <div className={styles.recordsDialogPinned}>
            {listError ? <ErrorMessage message={listError} retry={retryList} /> : null}
            {items.length > 1 ? (
              <div className={styles.roundTabs} role="tablist" aria-label="作答轮次">
                {items.map((item) => {
                  const active = item.attemptId === selectedRecord.attemptId;
                  return (
                    <button
                      key={item.attemptId}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={styles.roundTab}
                      data-active={active || undefined}
                      onClick={() => setSelectedAttemptId(item.attemptId)}
                    >
                      <span>第 {item.number} 轮</span>
                      <span className={styles.number}>
                        {item.score} / {item.totalPoints}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            <p className={styles.recordScore}>
              <span>本轮得分</span>
              <strong className={styles.number}>
                {selectedRecord.score} / {selectedRecord.totalPoints}
              </strong>
            </p>
            <dl className={`admin-dialog-summary ${styles.recordSummaryGrid}`}>
              <div className={styles.recordSummaryItem}>
                <dt>任务类型</dt>
                <dd>{taskKindLabel(selectedRecord.kind)}</dd>
              </div>
              <div className={styles.recordSummaryItem}>
                <dt>所属班级</dt>
                <dd>{selectedRecord.className}</dd>
              </div>
              <div className={styles.recordSummaryItem}>
                <dt>交卷时间</dt>
                <dd className={styles.number}>{dateLabel(selectedRecord.endedAt)}</dd>
              </div>
              <div className={styles.recordSummaryItem}>
                <dt>{selectedRecord.kind === 'practice' ? '当前成绩' : '最终成绩'}</dt>
                <dd>{formatAggregateScore(selectedRecord)}</dd>
              </div>
            </dl>
          </div>
          <div className={styles.recordsDialogScroll} role="tabpanel" aria-label="逐题得分与解析">
            {needsDetail && !verified ? (
              detailError ? (
                <ErrorMessage message={detailError} retry={retryDetail} />
              ) : (
                <ContentActivity label="正在读取本轮解析" />
              )
            ) : null}
            <dl>
              {(verified?.items ?? selectedRecord.items).map((item) => (
                <div
                  key={item.questionId}
                  className={`${styles.line} grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3`}
                >
                  <dt className="min-w-0 break-words">{item.stemPreview ?? item.title}</dt>
                  <dd className={styles.number}>
                    {item.score} / {item.possiblePoints} 分
                  </dd>
                  {needsDetail && verified && item.learnerExplanation ? (
                    <dd className="col-span-2 mt-1 whitespace-pre-wrap break-words text-sm text-muted-foreground">
                      {item.learnerExplanation}
                    </dd>
                  ) : null}
                </div>
              ))}
            </dl>
          </div>
        </>
      )}
    </AdminDialog>
  );
}

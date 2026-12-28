'use client';
import { createClientUuid } from '@/lib/client-uuid';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useId, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Paperclip } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { TeachingConfigSheet } from '../teaching-config-sheet';
import { QuestionTagPicker } from './question-tag-picker';
import { useUnsavedChanges } from '../use-unsaved-changes';
import { contentApi, kinds, type Attachment, type TeachingNodePorts, type Question, type QuestionCategory } from './content-model';
import { blankSubquestion, PracticalSubquestions } from './question-editor-practical';
import { PracticalSourceField, parseDisplayPorts } from './practical-image-field';
import { QuestionWpField, readWpFile } from './question-wp';
import {
  Choice,
  questionsPath,
  ErrorMessage,
  Field,
  returnPath,
  useTheoryMutation,
  useTheoryRead,
  useTheoryRequest,
} from './workspace';
import layout from './content-catalog.module.css';

const judgmentOptions = [{ id: 'true', text: '正确' }, { id: 'false', text: '错误' }];
const emptyChoiceOptions = () => [{ id: 'A', text: '' }, { id: 'B', text: '' }];

type QuestionDialogProps = { back?: string; onDismiss?: () => void; onSaved?: () => void; returnFocusId?: string };

export function QuestionEditor({ id, back: listBack, onDismiss, onSaved, returnFocusId }: { id: string } & QuestionDialogProps) {
  const api = useTheoryRequest();
  const address = `${contentApi}/questions/${encodeURIComponent(id)}`;
  const item = useTheoryRead<Question>(api.request, id === 'new' ? null : address);
  const params = useSearchParams();
  const back = returnPath(listBack ?? params.get('returnTo'), questionsPath);
  const router = useAdminRouter();
  if (id !== 'new' && !item.data) return <TeachingConfigSheet title="题目详情" returnFocusId={returnFocusId}
    onClose={onDismiss ?? (() => router.push(back))}>
    {item.error ? <ErrorMessage message={item.error} retry={item.retry} /> : <ContentActivity label="正在加载题目" />}
  </TeachingConfigSheet>;
  if (id === 'new' && !api.canOpen(`${questionsPath}/new`)) return <TeachingConfigSheet title="新建题目" returnFocusId={returnFocusId}
    onClose={onDismiss ?? (() => router.push(back))}><p>当前账号无权创建题目。</p></TeachingConfigSheet>;
  return <QuestionForm key={`${api.source}:${id}:${item.data?.versionId ?? ''}`} question={item.data} back={back} onDismiss={onDismiss} onSaved={onSaved} returnFocusId={returnFocusId}
    category={params.get('category') === 'practical' || new URL(back, 'https://platform.invalid').searchParams.get('category') === 'practical' ? 'practical' : 'theory'} />;
}

export function QuestionForm({ question, category = 'theory', back, onDismiss, onSaved, returnFocusId }: {
  question?: Question; category?: QuestionCategory; back: string;
} & QuestionDialogProps) {
  const formId = useId();
  const attachmentInput = useRef<HTMLInputElement>(null);
  const api = useTheoryRequest();
  const router = useAdminRouter();
  const mutation = useTheoryMutation();
  const upload = useTheoryMutation();
  const wpUpload = useTheoryMutation();
  const download = useTheoryMutation();
  const practical = question ? question.type === 'practical' : category === 'practical';
  const [draft, setDraft] = useState(() => ({
    title: question?.title ?? '',
    prompt: question?.prompt ?? '',
    type: question?.type ?? (practical ? 'practical' : 'single_choice'),
    options: question && question.type !== 'true_false' ? question.options : emptyChoiceOptions(),
    choiceAnswers: question && question.type !== 'true_false' ? question.correctOptionIds : [],
    judgmentAnswer: question?.type === 'true_false' ? question.correctOptionIds[0] : undefined,
    tags: question?.tags ?? [],
    defaultPoints: String(question?.defaultPoints ?? 1),
    subquestions: question?.subquestions?.map((sub, index) => ({ ...sub, prompt: sub.prompt === `Flag ${index + 1}` ? '' : sub.prompt, points: String(sub.points) })) ?? (practical ? [blankSubquestion()] : []),
    attachments: question?.attachments ?? [],
    image: question?.image ?? null,
    reselectImage: false,
    template: question?.template ?? null,
    visibleNodes: (question?.visibleNodes ?? []).map(node => ({ key: node.key, ports: (node.ports ?? []).join(', ') })),
    ports: question?.ports?.join(', ') ?? '',
    wpFilename: '',
    learnerExplanation: question?.learnerExplanation ?? '',
    teacherWp: question?.teacherWp ?? '',
  }));
  const judgment = draft.type === 'true_false';
  const options = judgment ? judgmentOptions : draft.options;
  const correctOptionIds = judgment ? (draft.judgmentAnswer ? [draft.judgmentAnswer] : []) : draft.choiceAnswers;
  const [localError, setLocalError] = useState('');
  const snapshotQuestionDraft = (value: typeof draft) => JSON.stringify({
    title: value.title,
    prompt: value.prompt,
    type: value.type,
    options: value.type === 'true_false' ? [] : value.options,
    choiceAnswers: value.type === 'true_false' ? [] : value.choiceAnswers,
    judgmentAnswer: value.type === 'true_false' ? value.judgmentAnswer ?? null : null,
    tags: value.tags,
    defaultPoints: value.defaultPoints,
    subquestions: value.subquestions,
    attachmentIds: value.attachments.map(file => file.id),
    imageId: value.image?.id ?? null,
    reselectImage: value.reselectImage,
    templateVersionId: value.template?.versionId ?? null,
    visibleNodes: value.visibleNodes,
    ports: value.ports,
    wpFilename: value.wpFilename,
    learnerExplanation: value.learnerExplanation,
    teacherWp: value.teacherWp,
  });
  const initialSnapshotRef = useRef<string | null>(null);
  const currentSnapshot = snapshotQuestionDraft(draft);
  if (initialSnapshotRef.current === null) initialSnapshotRef.current = currentSnapshot;
  const readonly = Boolean(question && (!question.allowedActions.edit || !api.canOpen(`${questionsPath}/new`)));
  const isDirty = !readonly && currentSnapshot !== initialSnapshotRef.current;
  const leave = useUnsavedChanges({
    when: () => isDirty,
    onClose: onDismiss ?? (() => router.push(back)),
    pending: mutation.busy || upload.busy || wpUpload.busy,
  });
  const update = (values: Partial<typeof draft>) => {
    setLocalError('');
    setDraft((current) => ({ ...current, ...values }));
  };
  function setType(type: Question['type']) {
    update({ type, ...(type === 'single_choice' ? { choiceAnswers: draft.choiceAnswers.slice(0, 1) } : {}) });
    setLocalError('');
  }
  function chooseAnswer(id: string, checked: boolean) {
    setLocalError('');
    if (judgment) update({ judgmentAnswer: id });
    else if (draft.type === 'single_choice') update({ choiceAnswers: [id] });
    else update({ choiceAnswers: checked ? [...draft.choiceAnswers, id] : draft.choiceAnswers.filter(item => item !== id) });
  }
  function save() {
    if (readonly || mutation.busy || upload.busy || wpUpload.busy) return;
    if (!practical && !correctOptionIds.length) {
      setLocalError('请选择正确答案。');
      return;
    }
    if (practical && !draft.image && !draft.template && !draft.attachments.length) {
      setLocalError('请选择实操环境或上传至少一份题目附件。');
      return;
    }
    const ports = parseDisplayPorts(draft.image ? draft.ports : '');
    const visibleNodes: TeachingNodePorts[] = [];
    for (const node of draft.visibleNodes) {
      const values = parseDisplayPorts(node.ports);
      if (!values) {
        setLocalError(`${draft.template?.nodes.find(item => item.key === node.key)?.name ?? '节点'}的端口须为 1 至 65535 之间的不重复整数。`);
        return;
      }
      visibleNodes.push({ key: node.key, ports: values });
    }
    if (!ports) { setLocalError('端口请填写 1 至 65535 之间的不重复整数。'); return; }
    setLocalError('');
    const url = `${contentApi}/questions${question ? `/${encodeURIComponent(question.id)}` : ''}`;
    void mutation.run(
      () =>
        api.request<Question>(url, question ? 'PATCH' : 'POST', {
          ...(practical && { title: draft.title }), prompt: draft.prompt, type: draft.type,
          ...(!practical && (draft.learnerExplanation || question?.learnerExplanation) && { learnerExplanation: draft.learnerExplanation }),
          ...(question ? { description: question.description, knowledgeType: question.knowledgeType, explanation: question.explanation } : {}),
          ...(practical ? {
            subquestions: draft.subquestions.map((sub, index) => ({ ...sub, prompt: sub.prompt || `Flag ${index + 1}`, points: Number(sub.points) })),
            attachmentIds: draft.attachments.map(file => file.id),
            ...((draft.image || question?.image) && { imageAssetId: draft.image?.id ?? null, ports }),
            ...(draft.reselectImage && { reselectImage: true }),
            ...((draft.template || question?.template) && { templateVersionId: draft.template?.versionId ?? null, visibleNodes }),
            ...(draft.wpFilename ? { teacherWpFile: { name: draft.wpFilename, content: draft.teacherWp } } : {}),
          } : { options, correctOptionIds, defaultPoints: Number(draft.defaultPoints) }),
          tags: draft.tags,
          expectedVersion: question?.version,
        }),
      () => {
        initialSnapshotRef.current = snapshotQuestionDraft(draft);
        if (onSaved) {
          onSaved();
          return;
        }
        router.push(question ? back : `${questionsPath}?view=mine-questions${practical ? '&category=practical' : ''}`);
      },
    );
  }
  const tags = <QuestionTagPicker value={draft.tags} onChange={tags => update({ tags })} disabled={readonly || mutation.busy || upload.busy || wpUpload.busy} />;
  const author = question && (readonly || question.createdByUserId !== api.profile?.id) ? question.creator.displayName : undefined;
  return (
    <TeachingConfigSheet returnFocusId={returnFocusId ?? (question ? undefined : 'teaching-library-create-question')} onClose={leave.close} pending={mutation.busy || upload.busy || wpUpload.busy}
      className={practical ? layout.practicalDialog : undefined}
      title={readonly ? practical ? question!.title : '理论题详情' : `${question ? '编辑' : '新建'}${practical ? '实操题' : '理论题'}`}
      headerActions={author && <span className={layout.formAuthor} title={`创建人 · ${author}`}>创建人 · {author}</span>}
      footer={
        <>
          {isDirty && <span className={layout.draftState} role="status">有未保存的修改</span>}
          <Button variant="outline" disabled={mutation.busy || upload.busy || wpUpload.busy} onClick={leave.close}>
            {readonly ? '关闭' : '取消'}
          </Button>
          {!readonly && (
            <Button form={formId} type="submit" disabled={mutation.busy || upload.busy || wpUpload.busy}>
              {mutation.busy ? '正在保存…' : '保存题目'}
            </Button>
          )}
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <fieldset className={`${layout.questionForm} ${practical ? layout.practicalForm : ''}`} disabled={readonly || mutation.busy || upload.busy || wpUpload.busy}>
          {practical && !readonly && <Field label="题名">
            <Input
              required
              maxLength={160}
              value={draft.title}
              onChange={(event) => update({ title: event.target.value })}
            />
          </Field>}
          <Field label="题干">
            <Textarea
              required
              rows={practical ? 3 : 4}
              value={draft.prompt}
              onChange={(event) => update({ prompt: event.target.value })}
            />
          </Field>
          {!practical && <div className={layout.theoryMetadata}>
            <Field label="题型">
              <Choice
                label="题型"
                value={draft.type}
                values={kinds}
                onChange={(value) => setType(value as Question['type'])}
              />
            </Field>
            <Field label="默认分值"><Input required type="number" min=".01" max="10000" step=".01" value={draft.defaultPoints}
              onChange={event => update({ defaultPoints: event.target.value })} /></Field>
            {tags}
          </div>}
          {practical && <div className={layout.practicalMetadata}>
            {tags}
            <PracticalSourceField image={draft.image} ports={draft.ports} template={draft.template} visibleNodes={draft.visibleNodes}
              canSelectImage={!readonly && api.allowed('teaching.image.use')} canSelectTemplate={!readonly && api.allowed('teaching.template.use')} request={api.request}
              onConfirm={(source, reselected) => update({ ...source, reselectImage: !!source.image && source.image.id === question?.image?.id && (draft.reselectImage || reselected) })} />
            {!readonly && <div className={layout.attachments}><strong className={layout.fieldTitle}>题目附件</strong>
              <Button type="button" variant="outline" disabled={draft.attachments.length >= 5} onClick={() => attachmentInput.current?.click()}><Paperclip aria-hidden="true" />上传附件</Button>
              <input ref={attachmentInput} hidden aria-label="上传题目附件" type="file" accept=".txt,.csv,.pdf,.png,.jpg,.jpeg" onChange={event => {
                const file = event.target.files?.[0]; event.currentTarget.value = ''; if (!file) return;
                const data = new FormData(); data.append('file', file);
                void upload.run(() => api.request<Attachment>(`${contentApi}/attachments`, 'POST', data), attachment => update({ attachments: [...draft.attachments, attachment] }));
              }} />
              {draft.attachments.map(file => <div key={file.id} className="flex min-w-0 items-center gap-1 text-sm"><span className="min-w-0 truncate" title={file.name}>{file.name}</span>
                <Button type="button" size="sm" variant="ghost" aria-label={`移除附件 ${file.name}`} onClick={() => update({attachments:draft.attachments.filter(item => item.id !== file.id)})}>移除</Button></div>)}
              {upload.busy && <span role="status">正在上传…</span>}<ErrorMessage message={upload.error} />
            </div>}
          </div>}
          {practical ? <PracticalSubquestions value={draft.subquestions} onChange={subquestions => update({ subquestions })} readonly={readonly} /> : <fieldset className="grid gap-2">
            <legend className="mb-2 font-semibold">选项与正确答案</legend>
            {options.map((option, index) => (
              <div key={`${draft.type}:${option.id}`} className={layout.answerOption}>
                <input
                  type={draft.type === 'multiple_choice' ? 'checkbox' : 'radio'}
                  name={`${formId}-correct-answer`}
                  aria-label={judgment ? option.text : `正确答案 ${index + 1}`}
                  checked={correctOptionIds.includes(option.id)}
                  id={`${formId}-answer-${option.id}`}
                  onChange={event => chooseAnswer(option.id, event.target.checked)}
                />
                {!judgment && <label className={layout.optionLetter} htmlFor={`${formId}-answer-${option.id}`}>{String.fromCharCode(65 + index)}</label>}
                {judgment ? <label htmlFor={`${formId}-answer-${option.id}`}>{option.text}</label> : <Input
                  aria-label={`选项 ${index + 1}`}
                  required
                  value={option.text}
                  onChange={(event) =>
                    update({
                      options: draft.options.map((item) =>
                        item.id === option.id ? { ...item, text: event.target.value } : item,
                      ),
                    })
                  }
                />}
                {!readonly && draft.type !== 'true_false' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={draft.options.length <= 2}
                    onClick={() =>
                      update({
                        options: draft.options.filter((item) => item.id !== option.id),
                        choiceAnswers: draft.choiceAnswers.filter((id) => id !== option.id),
                      })
                    }
                  >
                    移除
                  </Button>
                )}
              </div>
            ))}
            {!readonly && draft.type !== 'true_false' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="justify-self-start"
                disabled={draft.options.length >= 20}
                onClick={() => update({ options: [...draft.options, { id: createClientUuid(), text: '' }] })}
              >
                添加选项
              </Button>
            )}
          </fieldset>}

          {practical && (!readonly || draft.teacherWp) && <div className={layout.wpField}>
            <QuestionWpField markdown={draft.teacherWp} filename={draft.wpFilename || question?.teacherWpFilename || ''} readonly={readonly} onSelect={file => {
              void wpUpload.run(() => readWpFile(file), content => update({ teacherWp: content, wpFilename: file.name }));
            }} />
            <ErrorMessage message={wpUpload.error} />
          </div>}
          {!practical && (!readonly || draft.learnerExplanation) && <details className="border-t border-border pt-2">
            <summary className="cursor-pointer text-sm font-medium">练习解析（学员可见）</summary>
            {readonly ? <p className="mt-2 whitespace-pre-wrap break-words">{draft.learnerExplanation}</p> :
              <Textarea className="mt-2" maxLength={4000} aria-label="练习解析（学员可见）" value={draft.learnerExplanation}
                onChange={event => update({ learnerExplanation: event.target.value })} />}
          </details>}
        </fieldset>
      </form>
      {question && !!question.attachments?.length && <div className="my-3 flex flex-wrap items-center gap-2">
        {question.attachments.filter(file => draft.attachments.some(item => item.id === file.id)).map(file =>
          <Button size="sm" variant="outline" type="button" className="max-w-full" key={file.id} disabled={download.busy}
            onClick={() => { void download.run(() => api.downloadAttachment(
              `${contentApi}/questions/${encodeURIComponent(question.id)}/attachments/${encodeURIComponent(file.id)}?${new URLSearchParams({ versionId: question.versionId })}`,
              file.name), () => {}); }}><span className="truncate" title={file.name}>下载 {file.name}</span></Button>)}
        <ErrorMessage message={download.error} />
      </div>}
      <ErrorMessage message={localError || mutation.error} />
      {leave.confirmation}
    </TeachingConfigSheet>
  );
}

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuestionForm } from './question-editor';
import type { Question } from './content-model';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('./workspace', async importOriginal => ({ ...await importOriginal<typeof import('./workspace')>(), useTheoryRequest: () => ({ request, canOpen: () => true, allowed: (key: string) => ['teaching.image.use', 'teaching.template.use'].includes(key), profile: { id: 'current-teacher' } }) }));
const question: Question = {
  id: 'question-id', versionId: 'version-id', version: 3, title: '协议基础', prompt: '选择协议', type: 'single_choice',
  options: [{ id: 'v4', text: 'IPv4' }, { id: 'v6', text: 'IPv6' }], correctOptionIds: ['v4'], defaultPoints: 5,
  description: '旧简介', knowledgeType: '旧分类', explanation: '旧解析', visibility: 'private', tags: ['已选'],
  creator: { id: 'teacher', displayName: '教师' }, createdByUserId: 'teacher', createdAt: '', updatedAt: '', allowedActions: { edit: true, copy: true, delete: true },
};
beforeEach(() => {
  request.mockReset().mockImplementation(async () => question);
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
});
afterEach(cleanup);
async function changeType(label: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: '题型' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: label }));
}

it('switches answer controls without losing option text and saves a fixed judgment answer with original metadata', async () => {
  render(<QuestionForm question={question} back="/admin/teaching/questions?view=mine" onSaved={() => {}} />);
  expect(screen.getByRole('dialog', { name: '编辑理论题' })).toBeTruthy();
  expect(screen.getByText('创建人 · 教师')).toBeTruthy();
  for (const label of ['简介', '评分说明', '知识类型', '可见性']) expect(screen.queryByLabelText(label)).toBeNull();
  await changeType('多选题');
  fireEvent.click(screen.getByRole('checkbox', { name: '正确答案 2' }));
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
  await changeType('判断题');
  fireEvent.click(screen.getByRole('radio', { name: '错误' }));
  expect(screen.queryByLabelText('选项 1')).toBeNull();
  await changeType('单选题');
  expect((screen.getByLabelText('选项 2') as HTMLInputElement).value).toBe('IPv6');
  fireEvent.click(screen.getByRole('radio', { name: '正确答案 2' }));
  expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(1);
  await changeType('判断题');
  expect(screen.getByRole('radio', { name: '错误', checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/teaching/theory/questions/question-id', 'PATCH', expect.objectContaining({
    type: 'true_false', options: [{ id: 'true', text: '正确' }, { id: 'false', text: '错误' }], correctOptionIds: ['false'],
    description: '旧简介', knowledgeType: '旧分类', explanation: '旧解析', expectedVersion: 3,
  })));
  expect(request.mock.calls.at(-1)?.[2]).not.toHaveProperty('visibility');
});

it('selects multiple question tags, creates one in the draft, and saves practical answers, points and attachments without resending the existing WP', async () => {
  request.mockImplementation(async (url: string) => url.includes('/question-tags') ? { items: ['协议', '认证'], truncated: false } : question);
  render(<QuestionForm question={{ ...question, type: 'practical', subquestions: [{ id: 'sub', prompt: '端口', points: 2, answers: [' A ', 'old-equivalent'] }],
    teacherWp: '教师材料', attachments: [{ id: 'file', name: '记录.txt', size: 24 }] }} back="/admin/teaching/questions" onSaved={() => {}} />);
  expect(screen.queryByRole('button', { name:'添加等价 Flag' })).toBeNull();
  expect(screen.queryByText('练习解析（学员可见）')).toBeNull();
  const trigger = screen.getByRole('button', { name: '选择题目标签' });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: '协议' }));
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '认证' }));
  fireEvent.change(screen.getByLabelText('搜索或新建标签'), { target: { value: '基础' } });
  fireEvent.click(screen.getByRole('button', { name: '添加题目标签' }));
  expect(screen.getByRole('menuitemcheckbox', { name: '基础', checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '已选' }));
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/teaching/theory/questions/question-id', 'PATCH', expect.objectContaining({
    tags: ['协议', '认证', '基础'], attachmentIds: ['file'],
    subquestions: [{ id: 'sub', prompt: '端口', points: 2, answers: [' A ', 'old-equivalent'] }],
  })));
  expect(request.mock.calls.at(-1)?.[2]).not.toHaveProperty('teacherWpFile');
  expect(request.mock.calls.at(-1)?.[2]).not.toHaveProperty('teacherWp');
});

it('shows the author in a read-only detail without enabling any save action', () => {
  render(<QuestionForm question={{ ...question, allowedActions: { ...question.allowedActions, edit: false } }} back="/admin/teaching/questions" />);
  expect(screen.getByText('创建人 · 教师')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存题目' })).toBeNull();
  expect(screen.queryByRole('button', { name: '添加选项' })).toBeNull();
  expect(screen.queryByRole('button', { name: '移除' })).toBeNull();
  expect(screen.getByRole('textbox', { name: '题干' }).closest('fieldset')?.disabled).toBe(true);
});

it('replaces a teacher WP from a Markdown file and keeps it separate from the student attachment IDs', async () => {
  const original = { ...question, type: 'practical' as const, teacherWp: '# 旧记录', subquestions: [{ id: 'a', prompt: '历史题面', points: 3.5, answers: [' 原值 '] }], attachments: [{ id: 'student', name: '资料.txt', size: 5 }] };
  render(<QuestionForm question={original} back="/admin/teaching/questions" onSaved={() => {}} />);
  expect(screen.getByRole('heading', {name:'旧记录'})).toBeTruthy();
  expect(screen.getByText('已有 WP')).toBeTruthy();
  const input = screen.getByLabelText('上传 WP Markdown 文件');
  fireEvent.change(input, { target: { files: [new File(['bad'], '报告.pdf')] } });
  await screen.findByText(/请选择 .md 或 .markdown 文件/);
  expect(screen.getByRole('heading', { name:'旧记录' })).toBeTruthy();
  const content = '# 新记录\n\n    example\n';
  const upload = new File([content], '参考.md', { type: 'text/markdown' });
  Object.defineProperty(upload, 'arrayBuffer', { value: async () => new TextEncoder().encode(content).buffer });
  fireEvent.change(input, { target: { files: [upload] } });
  await screen.findByRole('heading', { name: '新记录' });
  expect(screen.getByText('参考.md')).toBeTruthy();
  fireEvent.change(input, { target: { files: [new File(['bad'], '无效.pdf')] } });
  await screen.findByText(/请选择 .md 或 .markdown 文件/);
  expect(screen.getByText('参考.md')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '新记录' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/teaching/theory/questions/question-id','PATCH',expect.objectContaining({
    attachmentIds:['student'], teacherWpFile:{name:'参考.md',content}, subquestions:original.subquestions,
  })));
});


it('saves and explicitly clears only the separate learner explanation', async () => {
  const q = { ...question, learnerExplanation: '核对资料中的日期。' };
  render(<QuestionForm question={q} back="/admin/teaching/questions" onSaved={() => {}} />);
  fireEvent.click(screen.getByText('练习解析（学员可见）'));
  const field = screen.getByRole('textbox', { name: '练习解析（学员可见）' }) as HTMLTextAreaElement;
  expect(field.value).toBe(q.learnerExplanation);
  expect(field.maxLength).toBe(4000);
  fireEvent.change(field, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/teaching/theory/questions/question-id', 'PATCH',
    expect.objectContaining({ explanation: '旧解析', learnerExplanation: '' })));
});


it('keeps attachments and validates the display ports when changing the approved image', async () => {
  const original = { ...question, type: 'practical' as const, image: { id: 'old', name: '原镜像' }, ports: [80],
    subquestions: [{ id: 'a', prompt: '小题', points: 5, answers: ['A'] }], attachments: [{ id: 'student-file', name: '资料.txt', size: 4 }] };
  request.mockImplementation(async path => path.includes('/image-candidates?')
    ? { items: [{ id: 'east', name: '教学用镜像', regionId: 'cn-hangzhou' },
      { id: 'new', name: '教学用镜像', regionId: 'cn-beijing' }], page: 1, pageSize: 10, total: 2 } : original);
  render(<QuestionForm question={original} back="/admin/teaching/questions" onSaved={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '选择实操环境' }));
  fireEvent.click(await screen.findByRole('button', { name: '教学用镜像 杭州' }));
  fireEvent.click(screen.getByRole('button', {name:'取消'}));
  expect(screen.getByText('原镜像')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name:'选择实操环境'}));
  fireEvent.click(await screen.findByRole('button', {name:'教学用镜像 北京'}));
  const ports = screen.getByLabelText('题面展示端口');
  fireEvent.change(ports, { target: { value: '80，80' } });
  fireEvent.click(screen.getByRole('button', {name:'确认选择'}));
  await screen.findByText(/不重复整数/);
  expect(request.mock.calls.some(([, method]) => method === 'PATCH')).toBe(false);
  fireEvent.change(ports, { target: { value: '80，443' } });
  fireEvent.click(screen.getByRole('button', {name:'确认选择'}));
  fireEvent.click(screen.getByRole('button', {name:'保存题目'}));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/teaching/theory/questions/question-id', 'PATCH',
    expect.objectContaining({ imageAssetId: 'new', ports: [80, 443], attachmentIds: ['student-file'] })));
});


it.each([false, true])('requests a new source for the original image ID only after an explicit reselection (%s)', async reselect => {
  const original = { ...question, type: 'practical' as const, image: { id: 'asset', name: '原镜像' }, ports: [80],
    subquestions: [{ id: 'a', prompt: '小题', points: 5, answers: ['A'] }], attachments: [] };
  request.mockImplementation(async path => path.includes('/image-candidates?')
    ? { items: [{ id: 'asset', name: '已更新的镜像' }], page: 1, pageSize: 10, total: 1 } : original);
  render(<QuestionForm question={original} back="/admin/teaching/questions" onSaved={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '选择实操环境' }));
  if (reselect) {
    fireEvent.click(await screen.findByRole('button', { name: '已更新的镜像' }));
  }
  fireEvent.change(screen.getByLabelText('题面展示端口'), { target: { value: '443' } });
  fireEvent.click(screen.getByRole('button', { name: '确认选择' }));
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(request.mock.calls.some(([, method]) => method === 'PATCH')).toBe(true));
  const payload = request.mock.calls.find(([, method]) => method === 'PATCH')![2];
  expect(payload).toMatchObject({ imageAssetId: 'asset', ports: [443] });
  if (reselect) expect(payload.reselectImage).toBe(true);
  else expect(payload).not.toHaveProperty('reselectImage');
});


it('saves the chosen published template version and only the selected nodes and ports', async () => {
  const selected = { id: 'root', name: '资料服务', versionId: 'fixed', version: '秋季版', publishedAt: '2026-11-01T01:00:00Z' };
  const nodes = [{ key: 'web', name: '资料服务机' }, { key: 'store', name: '文件机' }];
  const original = { ...question, type: 'practical' as const, image: { id: 'original', name: '原镜像' }, ports: [80],
    attachments: [{ id: 'file', name: '手册.txt', size: 5 }], subquestions: [{ id: 'q', prompt: '编号', points: 5, answers: ['A'] }] };
  request.mockImplementation(async path => path.includes('/template-candidates/root?versionId=fixed') ? { ...selected, nodes } : path.includes('/template-candidates?')
    ? { items: [selected], total: 1, page: 1, pageSize: 10 } : original);
  render(<QuestionForm question={original} back="/admin/teaching/questions" onSaved={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '选择实操环境' }));
  fireEvent.click(screen.getByRole('button', { name: '平台编排拓扑' }));
  fireEvent.click(await screen.findByRole('button', { name: /资料服务.*秋季版/ }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '资料服务机' }));
  fireEvent.change(screen.getByLabelText('资料服务机展示端口'), { target: { value: '443，8443' } });
  expect(screen.queryByLabelText('文件机展示端口')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name:'确认选择'}));
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/teaching/theory/questions/question-id', 'PATCH',
    expect.objectContaining({ attachmentIds: ['file'], imageAssetId: null, ports: [], templateVersionId: 'fixed', visibleNodes: [{ key: 'web', ports: [443,8443] }] })));
});


it('distinguishes two versions of the same template even when their labels repeat and an old publication has no timestamp', async () => {
  const frozen = { id: 'collection', name: '文件站', versionId: 'original', version: '教学版', nodes: [{ key: 'old', name: '原文件机' }] };
  const current = { ...frozen, versionId: 'current', nodes: [{ key: 'new', name: '新文件机' }] };
  const original = { ...question, type: 'practical' as const, template: frozen, visibleNodes: [{ key: 'old', ports: [443] }],
    subquestions: [{ id: 'q', prompt: '编号', points: 5, answers: ['A'] }] };
  request.mockImplementation(async path => path.includes('/template-candidates/collection?versionId=current') ? current : path.includes('/template-candidates?') ? { items: [current], total: 1, page: 1, pageSize: 10 } : original);
  render(<QuestionForm question={original} back="/admin/teaching/questions" onSaved={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '选择实操环境' }));
  expect((screen.getByRole('checkbox',{name:'原文件机'}) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: /文件站.*与已选版本不同/ }));
  await screen.findByRole('checkbox',{name:'新文件机'});
  expect(screen.queryByRole('checkbox',{name:'原文件机'})).toBeNull();
  expect((screen.getByRole('checkbox',{name:'新文件机'}) as HTMLInputElement).checked).toBe(false);
});

it('renders practical Flag prompt and single-line answer as aligned inputs and saves updated prompt', async () => {
  const original = {
    ...question,
    type: 'practical' as const,
    image: { id: 'img-1', name: 'OpenStack 容器靶机镜像' },
    ports: [8080],
    subquestions: [{ id: 'sub-1', prompt: '输入容器核验码', points: 50, answers: ['flag{hybrid_ok}'] }],
    attachments: [],
  };
  render(<QuestionForm question={original} back="/admin/teaching/questions?category=practical" onSaved={() => {}} />);
  const promptInput = screen.getByLabelText('Flag 1 小题说明') as HTMLInputElement;
  const answerInput = screen.getByLabelText('Flag 1') as HTMLInputElement;
  expect(promptInput.tagName).toBe('INPUT');
  expect(promptInput.value).toBe('输入容器核验码');
  expect(answerInput.tagName).toBe('INPUT');
  expect(answerInput.value).toBe('flag{hybrid_ok}');
  fireEvent.change(promptInput, { target: { value: '提交容器服务 Flag' } });
  fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith(
    '/admin/teaching/theory/questions/question-id',
    'PATCH',
    expect.objectContaining({
      subquestions: [{ id: 'sub-1', prompt: '提交容器服务 Flag', points: 50, answers: ['flag{hybrid_ok}'] }],
    }),
  ));
});

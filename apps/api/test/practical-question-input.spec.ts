import { newQuestionVersion } from '../src/teaching/theory-content-input';
import { practicalScoringVersion, questionView, scoreAttempt } from '../src/assessment/theory-assessment-paper';

const input = { type: 'practical' as const, title: '读取记录', prompt: '完成两项核对',
  subquestions: [{ id: 'new', points: 10, answers: [' A ', 'B'] }, { id: 'old', prompt: '历史题面', points: 2.5, answers: ['x'] }] };
it('freezes independent Flag values, prompts, and scores while excluding grading material from the student view', () => {
  const question = newQuestionVersion({ ...input, teacherWpFile: { name: '参考.md', content: '    示例\n' } });
  expect(question.teacherWp).toBe('    示例\n'); expect(question.subquestions.map(row => row.prompt)).toEqual(['Flag 1','历史题面']);
  const snapshot = [{ title: question.title, type: question.type, subquestions: question.subquestions, options: [], correctOptionIds: [], teacherWp: question.teacherWp, stem: question.prompt, id: 'q', points: 12.5, attachments: [{ id: 'file', name:'材料.txt', size: 4 }] }];
  const view = JSON.stringify(questionView(snapshot));
  expect(view).toContain('Flag 1'); expect(view).not.toContain(' A '); expect(view).not.toContain('示例'); expect(view).not.toContain('teacherWp');
  for (const [flag, score] of [[' A ',10],['B',10],['A',0],['b',0]] as const) {
    expect(scoreAttempt(practicalScoringVersion, snapshot, [{ questionId:'q:new', selectedOptionIds:[], textAnswer:flag }, { questionId:'q:old', selectedOptionIds:[], textAnswer:'x' }]).score).toBe(score+2.5);
  }
});
it('rejects invalid WP uploads and keeps legacy inline Markdown available without reupload', () => {
  expect(newQuestionVersion({...input, teacherWp:'# 历史参考'}).teacherWp).toBe('# 历史参考');
  for (const [name,content] of [['file.txt','text'],['file.md','\u0000x'],['file.md','\u0001'],['file.md','\ud800'],['file.md','x'.repeat(32_001)],['file.md','  ']]) {
    expect(()=>newQuestionVersion({...input, teacherWpFile:{name,content}})).toThrow();
  }
});

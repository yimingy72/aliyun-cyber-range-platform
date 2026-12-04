import { checkPaper, questionView, scoreAttempt, theoryScoringVersion } from '../src/assessment/theory-assessment-paper';
import { newPaperVersion } from '../src/teaching/theory-content-input';

function questions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`, type: 'single_choice' as const, title: `题目 ${index + 1}`, stem: '请选择',
    points: 1, options: [{ id: 'yes', text: '是' }, { id: 'no', text: '否' }], correctOptionIds: ['yes'],
  }));
}

describe('saved and frozen paper capacity', () => {
  it.each([201, 500])('reads and scores all %i items of a previously savable paper, including the last answer', size => {
    const draft = questions(size);
    const saved = newPaperVersion({ title: '期中测验', items: draft.map(item => ({ questionVersionId: item.id, points: item.points })) });
    expect(saved.items).toHaveLength(size);
    const snapshot = checkPaper(draft);
    const last = draft[size - 1];
    expect(questionView(snapshot).at(-1)).toMatchObject({ id: last.id, points: 1 });
    const result = scoreAttempt(theoryScoringVersion, snapshot, [{ questionId: last.id, selectedOptionIds: ['yes'] }]);
    expect(result.items).toHaveLength(size);
    expect(result.items.at(-1)).toMatchObject({ questionId: last.id, score: 1 });
    expect(result.score).toBe(1);
  });
  it('rejects 501 items when saving, freezing, reading and grading', () => {
    const oversized = questions(501);
    expect(() => newPaperVersion({ title: '超限试卷', items: oversized.map(item => ({ questionVersionId: item.id })) })).toThrow(/500/);
    expect(() => checkPaper(oversized)).toThrow();
    expect(() => questionView(oversized)).toThrow();
    expect(() => scoreAttempt(theoryScoringVersion, oversized, [])).toThrow();
  });
});

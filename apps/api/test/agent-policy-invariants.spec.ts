import { BadRequestException } from '@nestjs/common';

import {
  checkPaper,
  judgeSubmittedAnswers,
  publicQuestions,
  questionView,
  scoreAttempt,
  subquestionAnswerId,
  theoryScoringVersion,
  type FrozenQuestion,
} from '../src/assessment/theory-assessment-paper';
import { newPaperVersion, newQuestionVersion } from '../src/teaching/theory-content-input';

describe('Agent policy invariants (assessment security & scoring contracts)', () => {
  const theorySingle: FrozenQuestion = {
    id: 'q-single',
    type: 'single_choice',
    title: 'Single Choice',
    stem: 'Pick A',
    points: 5,
    options: [
      { id: 'a', text: 'Option A' },
      { id: 'b', text: 'Option B' },
    ],
    correctOptionIds: ['a'],
    learnerExplanation: 'Secret explanation for practice only',
  };

  const theoryMulti: FrozenQuestion = {
    id: 'q-multi',
    type: 'multiple_choice',
    title: 'Multi Choice',
    stem: 'Pick A and B',
    points: 10,
    options: [
      { id: 'a', text: 'A' },
      { id: 'b', text: 'B' },
      { id: 'c', text: 'C' },
    ],
    correctOptionIds: ['a', 'b'],
  };

  const practical: FrozenQuestion = {
    id: 'q-prac',
    type: 'practical',
    title: 'Practical Challenge',
    stem: 'Find both flags',
    points: 30,
    options: [],
    correctOptionIds: [],
    attachments: [{ id: 'att-1', name: 'guide.pdf', size: 1024 }],
    subquestions: [
      { id: 'f1', prompt: 'Flag 1', points: 10, answers: ['FLAG{Case_Exact}', 'FLAG{Alt_Exact}'] },
      { id: 'f2', prompt: 'Flag 2', points: 20, answers: ['FLAG{NoTrim}'] },
    ],
  };

  it('strips correct options, practical flags, explanations, and teacher WP from learner question payloads', () => {
    const leaky = [
      { ...theorySingle, teacherWp: '# Secret WP', teacherWpFilename: 'wp.md' } as FrozenQuestion,
      { ...practical, teacherWp: '# Practical Secret WP', teacherWpFilename: 'sol.md' } as FrozenQuestion,
    ];
    const view = publicQuestions(leaky);
    const serialized = JSON.stringify(view);

    expect(serialized).not.toContain('correctOptionIds');
    expect(serialized).not.toContain('FLAG{Case_Exact}');
    expect(serialized).not.toContain('FLAG{Alt_Exact}');
    expect(serialized).not.toContain('FLAG{NoTrim}');
    expect(serialized).not.toContain('Secret explanation');
    expect(serialized).not.toContain('teacherWp');
    expect(serialized).not.toContain('Secret WP');
  });

  it('matches practical flags with exact case and whitespace sensitivity and scores subquestions independently', () => {
    const id1 = subquestionAnswerId('q-prac', 'f1');
    const id2 = subquestionAnswerId('q-prac', 'f2');

    // Wrong case, leading space, and trailing space must all fail (no username normalization reuse)
    for (const bad of ['flag{case_exact}', ' FLAG{Case_Exact}', 'FLAG{Case_Exact} ', 'FLAG{case_exact}']) {
      const judged = judgeSubmittedAnswers([practical], [{ questionId: id1, selectedOptionIds: [], textAnswer: bad }]);
      expect(judged.get(id1)).toBe(false);
    }

    // Alternate exact answer succeeds independently while f2 is wrong
    const scored = scoreAttempt('exact_set_and_text_v1', [practical] as never, [
      { questionId: id1, selectedOptionIds: [], textAnswer: 'FLAG{Alt_Exact}' },
      { questionId: id2, selectedOptionIds: [], textAnswer: ' FLAG{NoTrim}' },
    ]);
    expect(scored.score).toBe(10);
    expect(scored.items).toEqual([
      expect.objectContaining({ questionId: id1, score: 10, possiblePoints: 10 }),
      expect.objectContaining({ questionId: id2, score: 0, possiblePoints: 20 }),
    ]);
  });

  it('enforces all-or-nothing multiple-choice scoring and throws instead of returning 0 on unknown scoring version', () => {
    const partial = scoreAttempt('exact_set_v1', [theorySingle, theoryMulti] as never, [
      { questionId: 'q-single', selectedOptionIds: ['a'] },
      { questionId: 'q-multi', selectedOptionIds: ['a'] },
    ]);
    expect(partial.score).toBe(5);

    const exact = scoreAttempt('exact_set_v1', [theorySingle, theoryMulti] as never, [
      { questionId: 'q-single', selectedOptionIds: ['a'] },
      { questionId: 'q-multi', selectedOptionIds: ['b', 'a'] },
    ]);
    expect(exact.score).toBe(15);

    expect(() => scoreAttempt('unknown_v99', [theorySingle] as never, [])).toThrow('Unsupported scoring version');
  });

  it('enforces practical question environment exclusivity, attachment limits, and Markdown-only WP', () => {
    const basePractical = {
      type: 'practical' as const,
      title: 'Web Exploit',
      prompt: 'Solve it',
      subquestions: [{ id: 's1', prompt: 'Flag 1', points: 10, answers: ['FLAG{1}'] }],
    };

    expect(() =>
      newQuestionVersion({ ...basePractical, imageAssetId: 'img-1', templateVersionId: 'tpl-1' }),
    ).toThrow(BadRequestException);

    expect(() =>
      newQuestionVersion({ ...basePractical, attachmentIds: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'] }),
    ).toThrow(BadRequestException);

    expect(() =>
      newQuestionVersion({ ...basePractical, teacherWpFile: { name: 'notes.txt', content: '# hello' } }),
    ).toThrow(BadRequestException);

    expect(() =>
      newQuestionVersion({ ...basePractical, teacherWpFile: { name: 'notes.md', content: 'bad\u0000byte' } }),
    ).toThrow(BadRequestException);
  });

  it('supports up to 500 paper questions and rejects 501 across save, freeze, view, and scoring', () => {
    const makeQuestions = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `item-${index}`, type: 'single_choice' as const, title: `题目 ${index + 1}`, stem: '请选择',
        points: 1, options: [{ id: 'yes', text: '是' }, { id: 'no', text: '否' }], correctOptionIds: ['yes'],
      }));
    const draft = makeQuestions(500);
    expect(newPaperVersion({ title: '期中测验', items: draft.map(item => ({ questionVersionId: item.id, points: item.points })) }).items).toHaveLength(500);
    const snapshot = checkPaper(draft);
    const last = draft[499];
    expect(questionView(snapshot).at(-1)).toMatchObject({ id: last.id, points: 1 });
    expect(scoreAttempt(theoryScoringVersion, snapshot, [{ questionId: last.id, selectedOptionIds: ['yes'] }]).score).toBe(1);

    const oversized = makeQuestions(501);
    expect(() => newPaperVersion({ title: '超限试卷', items: oversized.map(item => ({ questionVersionId: item.id })) })).toThrow(/500/);
    expect(() => checkPaper(oversized)).toThrow();
  });
});

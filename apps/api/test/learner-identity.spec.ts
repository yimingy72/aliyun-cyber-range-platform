import { normalizeLearnerUsername, learnerTechnicalUsername } from '../src/identity/learner-identity';

describe('learner login locators', () => {
  it('normalizes compatible Unicode, spaces and case once for lookup and admission', () => {
    expect(normalizeLearnerUsername(' Ａlice_１２ ')).toBe('alice_12');
    expect(normalizeLearnerUsername('Alice_12')).toBe('alice_12');
    expect(normalizeLearnerUsername(' 学员Ａ１２ ')).toBe('学员a12');
    expect(normalizeLearnerUsername('𠀀_学员')).toBe('𠀀_学员');
  });
  it.each([null, {}, '', '*', 'a/b', 'a\nb', '🙂', 'x'.repeat(65)])('rejects invalid alias %s', value => {
    expect(() => normalizeLearnerUsername(value)).toThrow();
  });
  it('derives a directory username from the stable system id, independently of the class alias', () => {
    expect(learnerTechnicalUsername('stable-user-a')).toBe('learner-stable-user-a');
    expect(learnerTechnicalUsername('stable-user-a')).not.toBe(learnerTechnicalUsername('stable-user-b'));
  });
});

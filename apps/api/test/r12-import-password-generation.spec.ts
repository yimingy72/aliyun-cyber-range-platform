import { generateImportPassword, importPasswordIssue, readImportPasswordPolicy } from '../src/teaching/learner-import-password-policy';

describe('R1.2 generated credentials under current directory policy', () => {
  it.each([
    'length(8) and maxLength(12) and digits(2) and lowerCase(2) and upperCase(2) and specialChars(2)',
    'length(8) and maxLength(12) and specialChars(10)',
    'length(256) and maxLength(256) and digits(64) and lowerCase(64) and upperCase(64) and specialChars(64)',
    'maxLength(1) and specialChars(1)',
    '',
  ])('constructs independently random values satisfying %s', policy => {
    const rules = readImportPasswordPolicy(policy);
    const passwords = Array.from({ length: 10 }, () => generateImportPassword(rules));
    for (const password of passwords) expect(importPasswordIssue(password, rules)).toBeNull();
    if (policy !== 'maxLength(1) and specialChars(1)') expect(new Set(passwords).size).toBe(10);
  });
  it.each(['length(13) and maxLength(12)', 'digits(4) and lowerCase(4) and upperCase(4) and specialChars(4) and maxLength(12)', 'length(257)', 'maxLength(0)'])('rejects unsatisfiable %s', policy => {
    expect(() => generateImportPassword(readImportPasswordPolicy(policy))).toThrow('当前密码规则无法在允许的长度内同时满足');
  });
});

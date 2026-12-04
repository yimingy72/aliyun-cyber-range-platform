import { randomInt } from 'node:crypto';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { identityPasswordInputIssue } from '../identity/identity-credential';

type Rule = { name: string; value: number };
export function readImportPasswordPolicy(policy: string): Rule[] {
  if (!policy.trim()) return [];
  return policy.split(/\s+and\s+/).map(part => {
    const match = /^\s*(length|maxLength|digits|lowerCase|upperCase|specialChars)\((\d+)\)\s*$/.exec(part);
    if (!match || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) > 100000) {
      throw new ServiceUnavailableException({ code: 'PASSWORD_POLICY_UNSUPPORTED', message: '当前身份服务包含无法在预检中核验的密码规则，请联系管理员确认。' });
    }
    return { name: match[1], value: Number(match[2]) };
  });
}
export function importPasswordIssue(password: string, rules: Rule[]) {
  const inputIssue = identityPasswordInputIssue(password);
  if (inputIssue) return inputIssue;
  for (const rule of rules) {
    if (rule.name === 'length' && password.length < rule.value) return `密码至少需要 ${rule.value} 位。`;
    if (rule.name === 'maxLength' && password.length > rule.value) return `密码不能超过 ${rule.value} 位。`;
    // Keycloak counts Java UTF-16 chars, including each surrogate as a special character.
    const patterns: Record<string, RegExp> = { digits: /\p{Nd}/u, lowerCase: /\p{Lowercase}/u, upperCase: /\p{Uppercase}/u, specialChars: /[^\p{L}\p{Nd}]/u };
    const labels: Record<string, string> = { digits: '数字', lowerCase: '小写字母', upperCase: '大写字母', specialChars: '特殊字符' };
    if (patterns[rule.name] && password.split('').filter(char => patterns[rule.name].test(char)).length < rule.value) return `密码至少需要 ${rule.value} 个${labels[rule.name]}。`;
  }
  return null;
}

export function generateImportPassword(rules: Rule[]) {
  const alphabet = { digits: '0123456789', lowerCase: 'abcdefghijklmnopqrstuvwxyz', upperCase: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    specialChars: '!#$%&()*+,-./:;<=>?@[]^_{|}~' };
  const required = (name: string) => Math.max(0, ...rules.filter(rule => rule.name === name).map(rule => rule.value));
  const maximum = Math.min(256, ...rules.filter(rule => rule.name === 'maxLength').map(rule => rule.value));
  const minimum = Math.max(1, required('length'));
  const requiredCount = Object.keys(alphabet).reduce((sum, name) => sum + required(name), 0);
  if (minimum > maximum || requiredCount > maximum) throw new ConflictException({ code: 'PASSWORD_POLICY_UNSATISFIABLE', message: '当前密码规则无法在允许的长度内同时满足，请联系管理员调整。' });
  const length = Math.max(minimum, requiredCount, Math.min(32, maximum));
  const characters: string[] = [];
  for (const [name, values] of Object.entries(alphabet)) {
    for (let index = 0; index < required(name); index++) characters.push(values[randomInt(values.length)]);
  }
  const all = Object.values(alphabet).join('');
  while (characters.length < length) characters.push(all[randomInt(all.length)]);
  for (let index = characters.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    [characters[index], characters[other]] = [characters[other], characters[index]];
  }
  return characters.join('');
}

import { describe, expect, it } from 'vitest';
import { managementReturnPath, platformAccountHref, teachingReturnPath, teachingLearnerHref } from './platform-management-navigation';

describe('management detail return navigation', () => {
  it.each(['accounts', 'roles'] as const)('keeps only list filters for %s', section => {
    expect(managementReturnPath(`/admin/workbench/${section}?search=%E5%BC%A0&page=3&pageSize=50&token=secret`, section))
      .toBe(`/admin/workbench/${section}?search=%E5%BC%A0&page=3&pageSize=50`);
  });
  it.each(['https://evil.invalid/admin/workbench/accounts', '//evil.invalid', '/admin/workbench/accounts/other', '/admin/workbench/roles', '/admin/workbench/accounts?search=x#other', '/admin/workbench/accounts?search=\\evil'])('rejects an unsafe return URL %s', value => {
    expect(managementReturnPath(value, 'accounts')).toBe('/admin/workbench/accounts');
  });
  it('encodes both account identity and the validated return query', () => {
    expect(platformAccountHref('user/id', '/admin/workbench/accounts?search=张&page=2'))
      .toBe('/admin/workbench/accounts/user%2Fid?returnTo=%2Fadmin%2Fworkbench%2Faccounts%3Fsearch%3D%25E5%25BC%25A0%26page%3D2');
  });
  it('keeps the learner view and class when a saved account link is reopened', () => {
    expect(managementReturnPath('/admin/workbench/accounts?view=learners&classId=class-a&account=other', 'accounts'))
      .toBe('/admin/workbench/accounts?view=learners&classId=class-a');
  });
});


describe('teaching return navigation', () => {
  it('returns from a roster to the filtered teacher directory using only teacher list fields', () => {
    expect(teachingReturnPath('/admin/teaching/teachers?classId=class-a&search=Li&status=active&page=2&pageSize=50', 'classes'))
      .toBe('/admin/teaching/teachers?search=Li&status=active&page=2&pageSize=50');
    expect(teachingReturnPath('/admin/teaching/teachers/other', 'classes')).toBe('/admin/teaching/classes');
  });
  it('keeps a class member list context and discards secret query fields', () => {
    expect(teachingReturnPath('/admin/teaching/classes/class-1?tab=learners&page=2&token=secret', 'learners'))
      .toBe('/admin/teaching/classes/class-1?page=2&tab=learners');
    expect(teachingLearnerHref('learner/id', '/admin/teaching/learners?classId=c&page=2')).toContain('/learners/learner%2Fid?returnTo=');
  });
  it.each(['//evil.invalid', '/admin/teaching/classes/c/extra', '/admin/teaching/classes/c#secret', '/admin/teaching/learners/other', '/admin/teaching/learners?search=\\evil'])('rejects unsafe or unrelated target %s', value => {
    expect(teachingReturnPath(value, 'learners')).toBe('/admin/teaching/learners');
  });
});


it('keeps only the explicit workbench return target for a class opened from home', () => {
  expect(teachingReturnPath('/admin/workbench?instanceView=current', 'classes')).toBe('/admin/workbench?instanceView=current');
  expect(teachingReturnPath('/admin/workbench?next=https://invalid.test', 'classes')).toBe('/admin/teaching/classes');
  expect(teachingReturnPath('/admin/workbench/accounts', 'classes')).toBe('/admin/teaching/classes');
  expect(teachingReturnPath('/admin/teaching/classes/class-a?tab=learners&returnTo=%2Fadmin%2Fworkbench', 'learners'))
    .toBe('/admin/teaching/classes/class-a?tab=learners&returnTo=%2Fadmin%2Fworkbench');
});

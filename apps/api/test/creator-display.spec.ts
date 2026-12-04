import { attachCreatedByUsernames } from '../src/admin/creator-display';

describe('resource creator display', () => {
  it('uses only a recorded creator across instance, template and image records', async () => {
    const listCreatorUsernames = jest.fn(async (ids: string[]) => ids.includes('creator') ? [{ id: 'creator', username: '创建者' }] : []);
    const rows = [
      { createdBy: 'admin', creatorUserId: 'creator', ownerUserId: 'different-owner' },
      { creatorUserId: 'creator', ownerUserId: null },
      { creatorUserId: 'missing-id', ownerUserId: 'creator' },
      { createdBy: 'admin', creatorUserId: null, ownerUserId: 'creator' },
      { createdBy: 'old-user', ownerUserId: null },
    ];
    const result = await attachCreatedByUsernames({ listCreatorUsernames }, rows);
    expect(result.map(r => r.createdBy)).toEqual(['创建者', '创建者', '未记录', '未记录', '未记录']);
    expect(result.map(r => r.ownerUserId)).toEqual(rows.map(r => r.ownerUserId));
    expect(listCreatorUsernames.mock.calls).toEqual([[['creator', 'missing-id']]]);
    expect(rows[0].createdBy).toBe('admin');
  });
});

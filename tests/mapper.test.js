'use strict';

const { mapRow, mapRows } = require('../src/utils/mapper');

describe('mapper', () => {
  it('converts keys, money, dates and keeps nulls', () => {
    const row = {
      id: 'abc',
      full_name: 'Ayesha',
      balance: '500.00',
      cnic: null,
      created_at: new Date('2026-11-17T08:24:00Z'),
      date_of_birth: '2000-01-31',
      password_hash: 'x',
    };
    expect(mapRow(row, { money: ['balance'], omit: ['password_hash'] })).toEqual({
      id: 'abc',
      fullName: 'Ayesha',
      balance: 500,
      cnic: null,
      createdAt: '2026-11-17T08:24:00.000Z',
      dateOfBirth: '2000-01-31',
    });
  });

  it('handles nested json_agg output and string timestamps', () => {
    const row = {
      recipients: [{ contact_name: 'Mom', sent_at: '2026-11-17T08:24:00+00:00', cost: '2.50' }],
    };
    expect(mapRow(row, { money: ['cost'], dates: ['sent_at'] })).toEqual({
      recipients: [{ contactName: 'Mom', sentAt: '2026-11-17T08:24:00.000Z', cost: 2.5 }],
    });
  });

  it('returns null for missing rows and maps arrays', () => {
    expect(mapRow(undefined)).toBeNull();
    expect(mapRows([{ a_b: 1 }, { a_b: 2 }])).toEqual([{ aB: 1 }, { aB: 2 }]);
  });
});

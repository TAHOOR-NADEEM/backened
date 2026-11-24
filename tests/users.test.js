'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { signAccessToken } = require('../src/services/token.service');
const { seedDemo, registerUser, DEMO_USER, USER_KEYS } = require('./helpers/fixtures');

const API = '/api/v1/users';
const auth = (token) => ({ Authorization: `Bearer ${token}` });

const getMe = (token) => request(app).get(`${API}/me`).set(auth(token));
const patchMe = (token, body) => request(app).patch(`${API}/me`).set(auth(token)).send(body);
const putContacts = (token, contacts) =>
  request(app).put(`${API}/me/emergency-contacts`).set(auth(token)).send({ contacts });
const patchPermissions = (token, body) => request(app).patch(`${API}/me/permissions`).set(auth(token)).send(body);
const patchFace = (token, body) => request(app).patch(`${API}/me/face-enrollment`).set(auth(token)).send(body);

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
};

let demoToken;

beforeAll(async () => {
  await seedDemo();
  demoToken = signAccessToken({ id: DEMO_USER.id, role: 'user' });
});

// ---------------------------------------------------------------- auth on every route
describe('access control on /users routes', () => {
  const routes = [
    ['get', '/me', undefined],
    ['patch', '/me', { city: 'Lahore' }],
    ['put', '/me/emergency-contacts', { contacts: [] }],
    ['patch', '/me/permissions', { camera: true, microphone: true, helplineSharing: true }],
    ['patch', '/me/face-enrollment', { enrolled: true }],
  ];

  it.each(routes)('%s %s returns 401 INVALID_TOKEN without a token', async (method, path, body) => {
    expectError(await request(app)[method](API + path).send(body), 401, 'INVALID_TOKEN');
  });

  it.each(routes)('%s %s returns 403 FORBIDDEN for ngo and admin tokens', async (method, path, body) => {
    for (const role of ['ngo', 'admin']) {
      const token = signAccessToken({ id: crypto.randomUUID(), role });
      expectError(await request(app)[method](API + path).set(auth(token)).send(body), 403, 'FORBIDDEN');
    }
  });

  it('returns 401 TOKEN_EXPIRED for an expired token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = jwt.sign(
      { sub: DEMO_USER.id, role: 'user', jti: 'x', iat: now - 1000, exp: now - 10 },
      config.jwtAccessSecret,
      { algorithm: 'HS256' },
    );
    expectError(await getMe(token), 401, 'TOKEN_EXPIRED');
  });

  it('returns 401 INVALID_TOKEN when the account no longer exists', async () => {
    const token = signAccessToken({ id: crypto.randomUUID(), role: 'user' });
    expectError(await getMe(token), 401, 'INVALID_TOKEN');
    expectError(await patchFace(token, { enrolled: true }), 401, 'INVALID_TOKEN');
  });
});

// ---------------------------------------------------------------- C1
describe('C1 GET /users/me', () => {
  it('returns { user, emergencyContacts (sorted by slot, with ids), permissions }', async () => {
    const res = await getMe(demoToken).expect(200);
    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data)).toEqual(['user', 'emergencyContacts', 'permissions']);

    const { user, emergencyContacts, permissions } = res.body.data;
    expect(Object.keys(user)).toEqual(USER_KEYS);
    expect(user).toMatchObject({ id: DEMO_USER.id, fullName: 'Ayesha Khan', email: 'ayesha@cipher.pk' });
    expect(emergencyContacts).toEqual([
      { id: expect.any(String), slot: 1, name: 'Sara Khan', phone: '+923001234567', relationship: 'Sister' },
      { id: expect.any(String), slot: 2, name: 'Ali Raza', phone: '+923019876543', relationship: 'Brother' },
    ]);
    expect(permissions).toEqual({ camera: true, microphone: true, helplineSharing: true });
    expect(JSON.stringify(res.body)).not.toMatch(/password|hash/i);
  });

  it('works with the token returned by register', async () => {
    const u = await registerUser(app);
    const res = await getMe(u.accessToken).expect(200);
    expect(res.body.data.user.id).toBe(u.user.id);
    expect(res.body.data.permissions).toEqual({ camera: true, microphone: true, helplineSharing: false });
  });
});

// ---------------------------------------------------------------- C2
describe('C2 PATCH /users/me', () => {
  it('updates all nine fields (as the app sends them) and returns { user }', async () => {
    const u = await registerUser(app);
    const changes = {
      fullName: '  Sara Ahmed Khan ',
      age: 23,
      email: `  New.${Date.now()}@Example.com `,
      gender: 'Other',
      nationality: 'Pakistani',
      province: 'Punjab',
      city: 'Lahore',
      address: 'House 1, Street 2, DHA',
      cnic: '35202-7654321-1',
    };
    const res = await patchMe(u.accessToken, changes).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['user']);
    expect(Object.keys(res.body.data.user)).toEqual(USER_KEYS);
    expect(res.body.data.user).toMatchObject({
      id: u.user.id,
      fullName: 'Sara Ahmed Khan',
      age: 23,
      email: changes.email.trim().toLowerCase(),
      gender: 'Other',
      province: 'Punjab',
      city: 'Lahore',
      address: 'House 1, Street 2, DHA',
      cnic: '35202-7654321-1',
      createdAt: u.user.createdAt,
    });
  });

  it('applies a partial update and leaves everything else (including cnic) unchanged', async () => {
    const u = await registerUser(app, { cnic: '42101-1111111-1' });
    const res = await patchMe(u.accessToken, { city: 'Hyderabad' }).expect(200);
    expect(res.body.data.user).toEqual({ ...u.user, city: 'Hyderabad' });
  });

  it('clears cnic when null or empty is sent', async () => {
    const u = await registerUser(app, { cnic: '42101-2222222-2' });
    expect((await patchMe(u.accessToken, { cnic: null }).expect(200)).body.data.user.cnic).toBeNull();
    await patchMe(u.accessToken, { cnic: '42101-2222222-2' }).expect(200);
    expect((await patchMe(u.accessToken, { cnic: '' }).expect(200)).body.data.user.cnic).toBeNull();
  });

  it('ignores read-only keys (id, isVerified, faceEnrolled, createdAt)', async () => {
    const u = await registerUser(app);
    const res = await patchMe(u.accessToken, {
      id: crypto.randomUUID(),
      isVerified: true,
      faceEnrolled: true,
      createdAt: '2000-01-01T00:00:00.000Z',
      city: 'Quetta',
    }).expect(200);
    expect(res.body.data.user).toEqual({ ...u.user, city: 'Quetta' });
  });

  it('returns the unchanged user for an empty body', async () => {
    const u = await registerUser(app);
    expect((await patchMe(u.accessToken, {}).expect(200)).body.data.user).toEqual(u.user);
  });

  it('sets isVerified to false when the email changes, and the new email works for login', async () => {
    const u = await registerUser(app);
    await pool.query('UPDATE accounts SET is_verified = TRUE WHERE id = $1', [u.user.id]);

    const newEmail = `changed.${Date.now()}@example.com`;
    const res = await patchMe(u.accessToken, { email: newEmail }).expect(200);
    expect(res.body.data.user).toMatchObject({ email: newEmail, isVerified: false });

    await request(app).post('/api/v1/auth/login').send({ email: newEmail, password: u.body.password }).expect(200);
    await request(app).post('/api/v1/auth/login').send({ email: u.body.email, password: u.body.password }).expect(401);
  });

  it('keeps isVerified when the same email is sent (any case)', async () => {
    const res = await patchMe(demoToken, { email: ' AYESHA@cipher.PK ', city: 'Lahore' }).expect(200);
    expect(res.body.data.user).toMatchObject({ email: 'ayesha@cipher.pk', isVerified: true });
  });

  it('returns 409 EMAIL_TAKEN with fields.email for an email used by another account', async () => {
    const u = await registerUser(app);
    const res = await patchMe(u.accessToken, { email: 'Ayesha@Cipher.pk', city: 'Multan' });
    expectError(res, 409, 'EMAIL_TAKEN');
    expect(res.body.error.fields).toEqual({ email: expect.any(String) });
    // Nothing was saved (one transaction).
    expect((await getMe(u.accessToken)).body.data.user).toEqual(u.user);
  });

  it('returns 400 VALIDATION_ERROR with fields.cnic for a CNIC used by another user', async () => {
    const u = await registerUser(app);
    const res = await patchMe(u.accessToken, { cnic: DEMO_USER.profile.cnic });
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ cnic: expect.any(String) });
  });

  it('returns 400 VALIDATION_ERROR with fields for invalid values', async () => {
    const res = await patchMe(demoToken, {
      fullName: 'Al',
      age: 101,
      email: 'nope',
      gender: 'x',
      nationality: 'P',
      province: 'Texas',
      city: null,
      address: '123',
      cnic: '12345',
    });
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(Object.keys(res.body.error.fields).sort()).toEqual([
      'address', 'age', 'city', 'cnic', 'email', 'fullName', 'gender', 'nationality', 'province',
    ]);
    expect(res.body.error.fields.city).toBe('City is required');
    expect(res.body.error.fields.age).toBe('Age must be 100 or less');
  });
});

// ---------------------------------------------------------------- C3
describe('C3 PUT /users/me/emergency-contacts', () => {
  async function contactsOf(u) {
    return (await getMe(u.accessToken)).body.data.emergencyContacts;
  }

  it('replaces both contacts: keeps the id of an edited one, new id for a replaced one', async () => {
    const u = await registerUser(app);
    const [c1, c2] = await contactsOf(u);

    const res = await putContacts(u.accessToken, [
      { id: c1.id, slot: 1, name: 'Sara Khan', phone: '+923001234567', relationship: 'Sister' },
      { slot: 2, name: 'Hamza Ali', phone: '+923331112223', relationship: 'Friend' },
    ]).expect(200);

    expect(Object.keys(res.body.data)).toEqual(['emergencyContacts']);
    const updated = res.body.data.emergencyContacts;
    expect(updated).toEqual([
      { id: c1.id, slot: 1, name: 'Sara Khan', phone: '+923001234567', relationship: 'Sister' },
      { id: expect.any(String), slot: 2, name: 'Hamza Ali', phone: '+923331112223', relationship: 'Friend' },
    ]);
    expect(updated[1].id).not.toBe(c2.id);
    expect(await contactsOf(u)).toEqual(updated);
  });

  it('can swap phone numbers between the two slots (unique constraints)', async () => {
    const u = await registerUser(app);
    const [c1, c2] = await contactsOf(u);
    const res = await putContacts(u.accessToken, [
      { ...c1, phone: c2.phone },
      { ...c2, phone: c1.phone },
    ]).expect(200);
    expect(res.body.data.emergencyContacts.map((c) => [c.id, c.phone])).toEqual([
      [c1.id, c2.phone],
      [c2.id, c1.phone],
    ]);
  });

  it('can swap slots (contacts listed in any order, result sorted by slot)', async () => {
    const u = await registerUser(app);
    const [c1, c2] = await contactsOf(u);
    const res = await putContacts(u.accessToken, [
      { ...c1, slot: 2 },
      { ...c2, slot: 1 },
    ]).expect(200);
    expect(res.body.data.emergencyContacts.map((c) => [c.slot, c.id])).toEqual([
      [1, c2.id],
      [2, c1.id],
    ]);
  });

  it("does not keep an id that belongs to someone else's contact", async () => {
    const u = await registerUser(app);
    const demoContactId = (await getMe(demoToken)).body.data.emergencyContacts[0].id;
    const [, c2] = await contactsOf(u);
    const res = await putContacts(u.accessToken, [
      { id: demoContactId, slot: 1, name: 'New One', phone: '+923451234567', relationship: 'Friend' },
      c2,
    ]).expect(200);
    expect(res.body.data.emergencyContacts[0].id).not.toBe(demoContactId);
    // The demo user's contact is untouched.
    expect((await getMe(demoToken)).body.data.emergencyContacts[0].id).toBe(demoContactId);
  });

  it.each([
    ['one contact', (c) => [c[0]]],
    ['three contacts', (c) => [c[0], c[1], { ...c[1], phone: '+923331112223' }]],
    ['no contacts', () => []],
    ['the same slot twice', (c) => [c[0], { ...c[1], slot: 1 }]],
    ['duplicate phones', (c) => [c[0], { ...c[1], phone: c[0].phone }]],
  ])('returns 422 CONTACTS_COUNT for %s and changes nothing', async (_, change) => {
    const u = await registerUser(app);
    const before = await contactsOf(u);
    expectError(await putContacts(u.accessToken, change(before)), 422, 'CONTACTS_COUNT');
    expect(await contactsOf(u)).toEqual(before);
  });

  it('returns 400 VALIDATION_ERROR with fields for invalid contacts', async () => {
    const u = await registerUser(app);
    const [c1, c2] = await contactsOf(u);
    const res = await putContacts(u.accessToken, [
      { ...c1, phone: '03001234567' },
      { ...c2, relationship: 'Cousin', name: '' },
    ]);
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(Object.keys(res.body.error.fields).sort()).toEqual([
      'contacts.0.phone', 'contacts.1.name', 'contacts.1.relationship',
    ]);
  });

  it('returns 400 VALIDATION_ERROR when contacts is missing', async () => {
    const res = await request(app).put(`${API}/me/emergency-contacts`).set(auth(demoToken)).send({});
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({ contacts: 'Contacts are required' });
  });
});

// ---------------------------------------------------------------- C4
describe('C4 PATCH /users/me/permissions', () => {
  it('saves all three flags and returns { permissions }', async () => {
    const u = await registerUser(app);
    const body = { camera: false, microphone: true, helplineSharing: true };
    const res = await patchPermissions(u.accessToken, body).expect(200);
    expect(res.body).toEqual({ success: true, data: { permissions: body } });
    expect((await getMe(u.accessToken)).body.data.permissions).toEqual(body);
  });

  it('returns 400 VALIDATION_ERROR with fields when a flag is missing or not boolean', async () => {
    const res = await patchPermissions(demoToken, { camera: 'yes', microphone: true });
    expectError(res, 400, 'VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual({
      camera: 'Camera must be true or false',
      helplineSharing: 'Helpline sharing is required',
    });
  });
});

// ---------------------------------------------------------------- C5
describe('C5 PATCH /users/me/face-enrollment', () => {
  it('sets faceEnrolled and returns { user }', async () => {
    const u = await registerUser(app);
    expect(u.user.faceEnrolled).toBe(false);

    const on = await patchFace(u.accessToken, { enrolled: true }).expect(200);
    expect(Object.keys(on.body.data)).toEqual(['user']);
    expect(on.body.data.user).toEqual({ ...u.user, faceEnrolled: true });

    const off = await patchFace(u.accessToken, { enrolled: false }).expect(200);
    expect(off.body.data.user.faceEnrolled).toBe(false);
  });

  it('returns 400 VALIDATION_ERROR with fields.enrolled when missing or not boolean', async () => {
    expect((await patchFace(demoToken, {})).body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      fields: { enrolled: 'Enrolled is required' },
    });
    expectError(await patchFace(demoToken, { enrolled: 'true' }), 400, 'VALIDATION_ERROR');
  });
});

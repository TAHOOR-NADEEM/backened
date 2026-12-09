'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');
const { pool } = require('../src/db');
const { signAccessToken } = require('../src/services/token.service');
const { registerUser, ISO_Z } = require('./helpers/fixtures');

const API = '/api/v1/evidence';
const MB = 1024 * 1024;
const IV = crypto.randomBytes(12).toString('base64'); // like AES-GCM on the phone
const EVIDENCE_KEYS = [
  'id', 'type', 'source', 'title', 'createdAt', 'durationSec', 'sizeBytes',
  'encrypted', 'alertId', 'location', 'uploadStatus',
];

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const fileOnDisk = (userId, evidenceId) => path.join(config.storage.uploadDir, userId, `${evidenceId}.bin`);
const tempFiles = () => fs.readdirSync(path.join(config.storage.uploadDir, 'tmp'));
/**
 * Temp files left after the response. The upload middleware deletes them when the response
 * ends, which can finish a moment after the client has the answer, so wait up to 2 s.
 */
async function settledTempFiles() {
  for (let i = 0; i < 40 && tempFiles().length > 0; i += 1) await new Promise((r) => setTimeout(r, 50));
  return tempFiles();
}

/** Body as a Buffer for file downloads; JSON error envelopes are still parsed as JSON. */
const binary = (res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => {
    const buf = Buffer.concat(chunks);
    if (/application\/json/.test(res.headers['content-type'] || '')) {
      try {
        cb(null, JSON.parse(buf.toString('utf8')));
      } catch (err) {
        cb(err);
      }
      return;
    }
    cb(null, buf);
  });
};

function upload(token, fields, bytes, { filename = 'evidence.bin', contentType = 'application/octet-stream' } = {}) {
  let r = request(app).post(API).set(auth(token));
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  if (bytes) r = r.attach('file', bytes, { filename, contentType });
  return r;
}

const download = (token, id) => request(app).get(`${API}/${id}/file`).set(auth(token)).buffer(true).parse(binary);

const expectError = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
};

let owner;
let intruder;

beforeAll(async () => {
  owner = await registerUser(app);
  intruder = await registerUser(app);
});

afterAll(async () => {
  // Remove everything this file stored (globalTeardown also removes the whole folder).
  for (const u of [owner, intruder]) {
    await fsp.rm(path.join(config.storage.uploadDir, u.user.id), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- C7 + C9 + C10 happy path
describe('photo upload, list, download, delete', () => {
  const bytes = crypto.randomBytes(256 * 1024);
  let evidence;

  it('C7 stores the encrypted bytes as-is and returns 201 { evidence }', async () => {
    const res = await upload(owner.accessToken, {
      type: 'photo',
      source: 'manual',
      capturedAt: '2026-11-16T13:10:00.000Z',
      location: 'Gulberg III, Lahore',
      iv: IV,
      durationSec: 30, // ignored for photos
    }, bytes).expect(201);

    expect(Object.keys(res.body.data)).toEqual(['evidence']);
    evidence = res.body.data.evidence;
    expect(Object.keys(evidence)).toEqual(EVIDENCE_KEYS);
    expect(evidence).toEqual({
      id: expect.any(String),
      type: 'photo',
      source: 'manual',
      title: 'Photo evidence',
      createdAt: '2026-11-16T13:10:00.000Z',
      durationSec: null,
      sizeBytes: bytes.length,
      encrypted: true,
      alertId: null,
      location: 'Gulberg III, Lahore',
      uploadStatus: 'uploaded',
    });

    const stored = await fsp.readFile(fileOnDisk(owner.user.id, evidence.id));
    expect(stored.equals(bytes)).toBe(true);
    const { rows: [row] } = await pool.query('SELECT storage_key, iv FROM evidence WHERE id = $1', [evidence.id]);
    expect(row).toEqual({ storage_key: `${owner.user.id}/${evidence.id}.bin`, iv: IV });
    expect(await settledTempFiles()).toEqual([]); // temp upload moved, nothing left behind
  });

  it('C6 lists it', async () => {
    const res = await request(app).get(API).set(auth(owner.accessToken)).expect(200);
    expect(res.body.data).toEqual({ evidence: [evidence], nextCursor: null });
  });

  it('C9 returns identical bytes with the IV header', async () => {
    const res = await download(owner.accessToken, evidence.id).expect(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['x-evidence-iv']).toBe(IV);
    expect(Number(res.headers['content-length'])).toBe(bytes.length);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Buffer.isBuffer(res.body) && res.body.equals(bytes)).toBe(true);
  });

  it('returns 404 NOT_FOUND (never 403) to another user for download and delete', async () => {
    expectError(await download(intruder.accessToken, evidence.id), 404, 'NOT_FOUND');
    expectError(await request(app).delete(`${API}/${evidence.id}`).set(auth(intruder.accessToken)), 404, 'NOT_FOUND');
    expect(fs.existsSync(fileOnDisk(owner.user.id, evidence.id))).toBe(true);
    // Not in the intruder's list either.
    expect((await request(app).get(API).set(auth(intruder.accessToken))).body.data.evidence).toEqual([]);
  });

  it('C10 deletes the row and the file from disk', async () => {
    const res = await request(app).delete(`${API}/${evidence.id}`).set(auth(owner.accessToken)).expect(200);
    expect(res.body).toEqual({ success: true, data: null });
    expect(fs.existsSync(fileOnDisk(owner.user.id, evidence.id))).toBe(false);
    const { rowCount } = await pool.query('SELECT 1 FROM evidence WHERE id = $1', [evidence.id]);
    expect(rowCount).toBe(0);
    expectError(await download(owner.accessToken, evidence.id), 404, 'NOT_FOUND');
    expectError(await request(app).delete(`${API}/${evidence.id}`).set(auth(owner.accessToken)), 404, 'NOT_FOUND');
  });

  it('returns 404 for unknown and malformed ids', async () => {
    expectError(await download(owner.accessToken, crypto.randomUUID()), 404, 'NOT_FOUND');
    expectError(await download(owner.accessToken, 'not-a-uuid'), 404, 'NOT_FOUND');
    expectError(await request(app).delete(`${API}/../../etc`).set(auth(owner.accessToken)), 404, 'NOT_FOUND');
  });
});

// ---------------------------------------------------------------- C7 details
describe('C7 POST /evidence', () => {
  it('stores audio with durationSec and a custom title', async () => {
    const res = await upload(owner.accessToken, {
      type: 'audio', source: 'power_button', title: 'Power-button recording', durationSec: 95, iv: IV,
    }, crypto.randomBytes(1000), { contentType: 'audio/mp4' }).expect(201);
    expect(res.body.data.evidence).toMatchObject({
      type: 'audio', source: 'power_button', title: 'Power-button recording', durationSec: 95, sizeBytes: 1000,
    });
    expect(res.body.data.evidence.createdAt).toMatch(ISO_Z);
  });

  it('accepts the JSON { type, source } the app sends today (no file, size 0)', async () => {
    const res = await request(app).post(API).set(auth(owner.accessToken))
      .send({ type: 'audio', source: 'manual' }).expect(201);
    expect(res.body.data.evidence).toMatchObject({
      type: 'audio', source: 'manual', title: 'Audio recording', sizeBytes: 0, uploadStatus: 'uploaded', durationSec: null,
    });
    // There is no file to download.
    expectError(await download(owner.accessToken, res.body.data.evidence.id), 404, 'NOT_FOUND');
  });

  it('returns 413 FILE_TOO_LARGE for a photo over 25 MB and keeps nothing', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM evidence WHERE user_id = $1', [owner.user.id])).rows[0].n;
    const res = await upload(owner.accessToken, { type: 'photo', source: 'manual', iv: IV }, Buffer.alloc(25 * MB + 1));
    expectError(res, 413, 'FILE_TOO_LARGE');
    const after = (await pool.query('SELECT count(*)::int AS n FROM evidence WHERE user_id = $1', [owner.user.id])).rows[0].n;
    expect(after).toBe(before);
    expect(await settledTempFiles()).toEqual([]);
  });

  it('accepts audio between 25 and 50 MB but rejects audio over 50 MB with 413', async () => {
    await upload(owner.accessToken, { type: 'audio', source: 'manual', iv: IV }, Buffer.alloc(26 * MB)).expect(201);
    const res = await upload(owner.accessToken, { type: 'audio', source: 'manual', iv: IV }, Buffer.alloc(50 * MB + 1));
    expectError(res, 413, 'FILE_TOO_LARGE');
    expect(await settledTempFiles()).toEqual([]);
  });

  it('returns 415 UNSUPPORTED_TYPE for a file whose content type does not fit', async () => {
    expectError(
      await upload(owner.accessToken, { type: 'photo', source: 'manual', iv: IV }, Buffer.from('x'), { contentType: 'audio/mpeg' }),
      415, 'UNSUPPORTED_TYPE',
    );
    expectError(
      await upload(owner.accessToken, { type: 'audio', source: 'manual', iv: IV }, Buffer.from('x'), { contentType: 'text/plain' }),
      415, 'UNSUPPORTED_TYPE',
    );
  });

  it('returns 415 UNSUPPORTED_TYPE for a body that is neither multipart nor JSON', async () => {
    const res = await request(app).post(API).set(auth(owner.accessToken)).set('Content-Type', 'text/plain').send('hello');
    expectError(res, 415, 'UNSUPPORTED_TYPE');
  });

  it('returns 400 VALIDATION_ERROR with fields for bad fields or a missing file', async () => {
    const bad = await upload(owner.accessToken, { type: 'video', source: 'sos', durationSec: -1 }, Buffer.from('x'));
    expectError(bad, 400, 'VALIDATION_ERROR');
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(['durationSec', 'iv', 'source', 'type']);

    const noFile = await upload(owner.accessToken, { type: 'photo', source: 'manual', iv: IV }, null);
    expectError(noFile, 400, 'VALIDATION_ERROR');
    expect(noFile.body.error.fields).toEqual({ file: 'File is required' });

    const wrongField = await request(app).post(API).set(auth(owner.accessToken))
      .field('type', 'photo').field('source', 'manual').field('iv', IV)
      .attach('photo', Buffer.from('x'), 'a.bin');
    expectError(wrongField, 400, 'VALIDATION_ERROR');
    expect(wrongField.body.error.fields).toEqual({ file: expect.any(String) });
    expect(await settledTempFiles()).toEqual([]);
  });

  it('rejects uploads without a token before storing anything', async () => {
    const res = await request(app).post(API).field('type', 'photo').attach('file', Buffer.from('x'), 'a.bin');
    expectError(res, 401, 'INVALID_TOKEN');
    const ngo = signAccessToken({ id: crypto.randomUUID(), role: 'ngo' });
    expectError(await request(app).get(API).set(auth(ngo)), 403, 'FORBIDDEN');
    expect(await settledTempFiles()).toEqual([]);
  });
});

// ---------------------------------------------------------------- C6 paging
describe('C6 GET /evidence', () => {
  it('lists newest first by captured time and pages with limit/cursor', async () => {
    const u = await registerUser(app);
    const times = ['2026-11-01T10:00:00.000Z', '2026-11-03T10:00:00.000Z', '2026-11-02T10:00:00.000Z'];
    for (const capturedAt of times) {
      await request(app).post(API).set(auth(u.accessToken)).send({ type: 'photo', source: 'manual', capturedAt }).expect(201);
    }
    const all = (await request(app).get(API).set(auth(u.accessToken)).expect(200)).body.data;
    expect(all.evidence.map((e) => e.createdAt)).toEqual([times[1], times[2], times[0]]);

    const p1 = (await request(app).get(API).query({ limit: 2 }).set(auth(u.accessToken))).body.data;
    expect(p1.evidence.map((e) => e.createdAt)).toEqual([times[1], times[2]]);
    const p2 = (await request(app).get(API).query({ limit: 2, cursor: p1.nextCursor }).set(auth(u.accessToken))).body.data;
    expect(p2).toEqual({ evidence: [all.evidence[2]], nextCursor: null });
  });
});

// ---------------------------------------------------------------- C8 out of scope
describe('C8 POST /evidence/:id/file (out of scope)', () => {
  it('is not an endpoint any more: 404 NOT_FOUND, the stored evidence is untouched', async () => {
    const bytes = crypto.randomBytes(1024);
    const { evidence } = (await upload(owner.accessToken, { type: 'audio', source: 'manual', iv: IV }, bytes).expect(201)).body.data;
    const res = await request(app).post(`${API}/${evidence.id}/file`).set(auth(owner.accessToken))
      .field('iv', IV).attach('file', Buffer.from('overwrite'), 'x.bin');
    expectError(res, 404, 'NOT_FOUND');
    expect((await fsp.readFile(fileOnDisk(owner.user.id, evidence.id))).equals(bytes)).toBe(true);
  });
});

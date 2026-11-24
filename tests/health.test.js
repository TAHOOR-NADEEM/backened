'use strict';

const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config');

describe('GET /api/v1/health', () => {
  it('uses the test database', () => {
    expect(config.databaseUrl).toBe(process.env.TEST_DATABASE_URL);
    expect(config.databaseUrl).toMatch(/cipher_db_test$/);
  });

  it('returns 200 with the DB time in the success envelope', async () => {
    const res = await request(app).get('/api/v1/health').expect(200);

    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({
      success: true,
      data: { status: 'ok', dbTime: expect.any(String) },
    });
    // ISO 8601 UTC with Z
    expect(res.body.data.dbTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.parse(res.body.data.dbTime) - Date.now())).toBeLessThan(60_000);
  });

  it('allows CORS only for WEB_ORIGIN, with credentials', async () => {
    const ok = await request(app).get('/api/v1/health').set('Origin', config.webOrigin);
    expect(ok.headers['access-control-allow-origin']).toBe(config.webOrigin);
    expect(ok.headers['access-control-allow-credentials']).toBe('true');

    const other = await request(app).get('/api/v1/health').set('Origin', 'http://evil.example');
    expect(other.headers['access-control-allow-origin']).not.toBe('http://evil.example');
  });
});

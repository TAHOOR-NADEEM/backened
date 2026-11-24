'use strict';

const express = require('express');
const request = require('supertest');
const { z } = require('zod');
const app = require('../src/app');
const AppError = require('../src/utils/AppError');
const validate = require('../src/middleware/validate');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');

describe('404 for unknown routes', () => {
  it.each([
    ['get', '/api/v1/does-not-exist'],
    ['post', '/api/v1/nope'],
    ['get', '/'],
  ])('%s %s returns the NOT_FOUND envelope', async (method, path) => {
    const res = await request(app)[method](path).expect(404);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: expect.any(String) },
    });
  });
});

describe('malformed JSON', () => {
  it('returns 400 VALIDATION_ERROR', async () => {
    const res = await request(app)
      .post('/api/v1/health')
      .set('Content-Type', 'application/json')
      .send('{"bad json')
      .expect(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('central error handler', () => {
  // A throwaway app using the same handlers, to exercise each error branch.
  const testApp = express();
  testApp.use(express.json());
  testApp.post(
    '/zod',
    validate({ body: z.object({ email: z.email('Enter a valid email address'), age: z.number().int() }) }),
    (req, res) => res.json({ ok: true }),
  );
  testApp.get('/app-error', () => {
    throw new AppError(409, 'EMAIL_TAKEN', 'This email is already registered.', { email: 'Already registered' });
  });
  testApp.get('/boom', async () => {
    throw new Error('secret db password leaked in stack');
  });
  testApp.use(notFoundHandler);
  testApp.use(errorHandler);

  it('maps zod errors to 400 VALIDATION_ERROR with fields keyed by request field names', async () => {
    const res = await request(testApp).post('/zod').send({ email: 'nope', age: 'x' }).expect(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields.email).toBe('Enter a valid email address');
    expect(res.body.error.fields.age).toEqual(expect.any(String));
  });

  it('passes AppError status, code, message and fields through', async () => {
    const res = await request(testApp).get('/app-error').expect(409);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: 'EMAIL_TAKEN',
        message: 'This email is already registered.',
        fields: { email: 'Already registered' },
      },
    });
  });

  it('hides unknown errors behind 500 INTERNAL_ERROR', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(testApp).get('/boom').expect(500);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/secret/);
    expect(spy).toHaveBeenCalled(); // real error is logged
    spy.mockRestore();
  });
});

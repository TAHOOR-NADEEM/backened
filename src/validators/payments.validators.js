'use strict';

const { z } = require('zod');
const { GUID_REGEX, PHONE_REGEX } = require('./common');

// Keys that could carry full card data. They are refused (400), never stripped silently.
const FORBIDDEN_CARD_KEYS = /^(card[_-]?number|cardno|pan|cvv2?|cvc2?|security[_-]?code|card[_-]?expiry|expiry|exp[_-]?(month|year|date))$/i;

/**
 * Payment methods the app may use right now. Card only: JazzCash and Easypaisa are switched
 * off for now (product decision). The spec's three methods stay known to the schema, so
 * turning one back on is just adding it here (its accountNumber rules below still apply).
 */
const ENABLED_METHODS = ['card'];
const METHOD_OFF_MESSAGE = 'JazzCash and Easypaisa are not available right now. Please pay by card.';

const optionalText = (max) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().max(max).nullish(),
  );

/**
 * C18 body. Conditional rules:
 *   wallet_top_up -> amount is a whole number 50-10,000
 *   subscription  -> amount must equal the plan price (checked in the service: 409 AMOUNT_MISMATCH)
 *   method must be in ENABLED_METHODS (now only card), else 400 with fields.method
 *   jazzcash / easypaisa -> accountNumber (+923XXXXXXXXX) required (when enabled again)
 *   card                 -> cardLast4 (4 digits) required; gatewayToken from the card SDK
 * Fields that do not belong to the method are dropped (stored as null).
 */
const paymentBody = z
  .looseObject({
    amount: z.number({ error: (i) => (i.input === undefined ? 'Amount is required' : 'Amount must be a number') })
      .positive('Amount must be more than 0')
      .max(1_000_000, 'Amount is too large'),
    purpose: z.enum(['wallet_top_up', 'subscription'], {
      error: (i) => (i.input === undefined ? 'Purpose is required' : 'Purpose must be wallet_top_up or subscription'),
    }),
    method: z.enum(['jazzcash', 'easypaisa', 'card'], {
      error: (i) => (i.input === undefined ? 'Payment method is required' : 'Payment method must be jazzcash, easypaisa or card'),
    }),
    accountNumber: optionalText(20),
    cardLast4: optionalText(4),
    gatewayToken: optionalText(2048),
  })
  .superRefine((body, ctx) => {
    for (const key of Object.keys(body)) {
      if (FORBIDDEN_CARD_KEYS.test(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'Never send full card details. Only the last 4 digits are accepted.',
        });
      }
    }
    if (body.purpose === 'wallet_top_up') {
      if (!Number.isInteger(body.amount) || body.amount < 50 || body.amount > 10_000) {
        ctx.addIssue({ code: 'custom', path: ['amount'], message: 'Top-up amount must be a whole number from 50 to 10,000' });
      }
    } else if (Math.round(body.amount * 100) !== body.amount * 100) {
      ctx.addIssue({ code: 'custom', path: ['amount'], message: 'Amount can have at most 2 decimals' });
    }
    if (!ENABLED_METHODS.includes(body.method)) {
      ctx.addIssue({ code: 'custom', path: ['method'], message: METHOD_OFF_MESSAGE });
      return;
    }
    if (body.method === 'jazzcash' || body.method === 'easypaisa') {
      if (!body.accountNumber) {
        ctx.addIssue({ code: 'custom', path: ['accountNumber'], message: 'Mobile account number is required' });
      } else if (!PHONE_REGEX.test(body.accountNumber)) {
        ctx.addIssue({ code: 'custom', path: ['accountNumber'], message: 'Enter the mobile account as +923001234567' });
      }
    }
    if (body.method === 'card') {
      if (!body.cardLast4) {
        ctx.addIssue({ code: 'custom', path: ['cardLast4'], message: 'Last 4 card digits are required' });
      } else if (!/^\d{4}$/.test(body.cardLast4)) {
        ctx.addIssue({ code: 'custom', path: ['cardLast4'], message: 'Enter only the last 4 digits of the card' });
      }
    }
  })
  .transform((b) => ({
    amount: b.amount,
    purpose: b.purpose,
    method: b.method,
    accountNumber: b.method === 'card' ? null : b.accountNumber ?? null,
    cardLast4: b.method === 'card' ? b.cardLast4 ?? null : null,
    gatewayToken: b.method === 'card' ? b.gatewayToken ?? null : null,
  }));

/** Optional Idempotency-Key header: a UUID, or absent. */
const idempotencyKeyHeader = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z
    .string()
    .trim()
    .regex(GUID_REGEX, 'Idempotency-Key must be a UUID')
    .transform((s) => s.toLowerCase())
    .optional(),
);

module.exports = { paymentBody, idempotencyKeyHeader, FORBIDDEN_CARD_KEYS, ENABLED_METHODS, METHOD_OFF_MESSAGE };

'use strict';

const { z } = require('zod');
const f = require('./common');

// E.164: + then 8-15 digits (landline or mobile, spec W2).
const E164_REGEX = /^\+[1-9]\d{7,14}$/;

// W1 POST /web/auth/login
const webLoginBody = z.object({
  email: f.email,
  password: f.passwordPresent,
});

const website = z.preprocess(
  (v) => (v === undefined || (typeof v === 'string' && v.trim() === '') ? null : v),
  z
    .string({ error: 'Website must be text' })
    .trim()
    .max(255, 'Website must be at most 255 characters')
    .refine((s) => {
      try {
        const u = new URL(s);
        return (u.protocol === 'https:' || u.protocol === 'http:') && Boolean(u.hostname.includes('.'));
      } catch {
        return false;
      }
    }, 'Enter a valid website, like https://example.org')
    .nullable(),
);

// ---- NGO sign-up details (migration 003). Values are the portal's codes.
const ORGANIZATION_TYPES = ['NGO', 'SHELTER', 'LEGAL_AID', 'CRISIS_HELPLINE', 'OTHER'];
const LANGUAGES = ['URDU', 'ENGLISH', 'PUNJABI', 'SINDHI', 'PASHTO', 'BALOCHI', 'SARAIKI'];
const SERVICES = ['LEGAL_AID', 'SHELTER', 'COUNSELLING', 'MEDICAL_SUPPORT', 'POLICE_LIAISON', 'FINANCIAL_AID'];
// Helpline: a full number, a short code (1099) or a toll-free 0800 number; spaces/dashes allowed.
const HELPLINE_REGEX = /^\+?[0-9]{3,15}$/;

// Multipart sends everything as text: accept both JSON values and their string forms.
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const toBool = (v) => (v === 'true' ? true : v === 'false' ? false : v);
const toList = (v) => (blank(v) ? [] : Array.isArray(v) ? v : [v]);
const optionalText = (label, max) =>
  z.preprocess(
    (v) => (blank(v) ? null : v),
    z.string({ error: `${label} must be text` }).trim().max(max, `${label} must be at most ${max} characters`).nullable(),
  );
const mustAgree = (label) =>
  z.preprocess(toBool, z.literal(true, { error: `Please confirm: ${label}` }));

// W2 POST /web/auth/ngo/signup (JSON, or multipart/form-data with the optional certificate file)
const ngoSignupBody = z
  .object({
    contactPersonName: f.text('Contact person name', 3, 100),
    contactPersonDesignation: f.text('Designation', 2, 100),
    email: f.email,
    password: f.newPassword,
    organizationName: f.text('Organization name', 3, 150),
    organizationType: z.enum(ORGANIZATION_TYPES, {
      error: (i) => (blank(i.input) ? 'Organization type is required' : 'Select a valid organization type'),
    }),
    registrationNumber: f.text('Registration number', 3, 50),
    yearEstablished: z.preprocess(
      (v) => (blank(v) ? null : typeof v === 'string' ? Number(v) : v),
      z.number({ error: 'Year must be a number' })
        .int('Year must be a whole number')
        .min(1900, 'Year must be 1900 or later')
        .max(new Date().getFullYear(), 'Year cannot be in the future')
        .nullable(),
    ),
    phone: z
      .string({ error: (i) => (i.input == null ? 'Phone number is required' : 'Phone number must be text') })
      .trim()
      .regex(E164_REGEX, 'Enter the phone number in international format, like +924235761234'),
    helplineNumber: z.preprocess(
      (v) => (typeof v === 'string' ? v.replace(/[\s-]/g, '') : v),
      z.string({ error: (i) => (i.input == null ? 'Helpline number is required' : 'Helpline number must be text') })
        .regex(HELPLINE_REGEX, 'Enter a helpline number, short code (e.g. 1099) or 0800 number'),
    ),
    is24x7: z.preprocess(toBool, z.boolean({ error: 'Choose whether the helpline is available 24/7' })),
    operatingHours: optionalText('Operating hours', 100),
    languages: z.preprocess(toList, z.array(z.enum(LANGUAGES, { error: 'Select valid languages' }))),
    services: z.preprocess(
      toList,
      z.array(z.enum(SERVICES, { error: 'Select valid services' })).min(1, 'Select at least one service'),
    ),
    city: f.city,
    province: f.province,
    address: f.address,
    postalCode: z.preprocess(
      (v) => (blank(v) ? null : v),
      z.string({ error: 'Postal code must be text' }).trim().regex(/^\d{5}$/, 'Postal code must be 5 digits').nullable(),
    ),
    coverageAreas: optionalText('Coverage areas', 500),
    website,
    acceptTerms: mustAgree('you accept the terms'),
    confirmAccuracy: mustAgree('the information is accurate'),
    consentConfidentiality: mustAgree('you agree to keep survivor information confidential'),
    // From POST /web/auth/ngo/signup/verify-otp. Never a 400: a missing or malformed token is
    // checked by the service and answers 403 EMAIL_NOT_VERIFIED (same rule as A3).
    // `verificationToken` (the verify-otp response key) is accepted as an alias.
    emailVerificationToken: z.string().trim().max(4096).optional().catch(undefined),
    verificationToken: z.string().trim().max(4096).optional().catch(undefined),
  })
  .superRefine((b, ctx) => {
    if (!b.is24x7 && !b.operatingHours) {
      ctx.addIssue({ code: 'custom', path: ['operatingHours'], message: 'Operating hours are required when not 24/7' });
    }
  })
  .transform(({ verificationToken, ...b }) => ({
    ...b,
    emailVerificationToken: b.emailVerificationToken || verificationToken,
    operatingHours: b.is24x7 ? null : b.operatingHours,
    languages: [...new Set(b.languages)],
    services: [...new Set(b.services)],
  }));

// W3 POST /web/auth/admin/signup
const adminSignupBody = z.object({
  name: f.text('Name', 3, 100),
  email: f.email,
  password: f.newPassword,
  inviteCode: z
    .string({ error: (i) => (i.input == null ? 'Invite code is required' : 'Invite code must be text') })
    .trim()
    .min(1, 'Invite code is required')
    .max(200, 'Invite code is not valid'),
});

// NGO sign-up email OTP: POST /web/auth/ngo/signup/send-otp { email } and /verify-otp
// { email, otp }, shaped like the portal's API_CONTRACT.md (W2a, W2b). Same code rules as the
// app's /auth/email-otp/*. Other keys the portal sends (e.g. the rest of the form) are ignored.
const ngoSignupSendOtpBody = z.object({
  email: f.email,
});

const ngoSignupVerifyOtpBody = z.object({
  email: f.email,
  otp: z
    .string({ error: 'Enter the 6-digit code' })
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code'), // a string, so leading zeros survive
});

// /web/auth/forgot-password (alias of A4 for the portal; client defaults to web)
const webForgotPasswordBody = z.object({
  email: f.email,
  client: z.enum(['mobile', 'web'], { error: 'Client must be mobile or web' }).default('web'),
});

module.exports = {
  webLoginBody,
  ngoSignupBody,
  adminSignupBody,
  ngoSignupSendOtpBody,
  ngoSignupVerifyOtpBody,
  webForgotPasswordBody,
  E164_REGEX,
  ORGANIZATION_TYPES,
  LANGUAGES,
  SERVICES,
};

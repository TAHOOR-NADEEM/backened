'use strict';

const { z } = require('zod');
const f = require('./common');

// A1 POST /auth/login
const loginBody = z.object({
  email: f.email,
  password: f.passwordPresent,
});

// A2 POST /auth/check-email
const checkEmailBody = z.object({
  email: f.email,
});

// A3 POST /auth/register
const registerBody = z.object({
  fullName: f.fullName,
  age: f.age,
  email: f.email,
  gender: f.gender,
  password: f.newPassword,
  nationality: f.nationality,
  province: f.province,
  city: f.city,
  address: f.address,
  cnic: f.cnic,
  emergencyContacts: f.emergencyContactList('Emergency contacts'),
  permissions: z.object(
    {
      camera: f.bool('Camera'),
      microphone: f.bool('Microphone'),
      helplineSharing: f.bool('Helpline sharing'),
    },
    { error: 'Permissions are required' },
  ),
  faceEnrolled: f.bool('Face enrolment'),
  // From POST /auth/email-otp/verify. Never a 400: a missing or malformed token is checked
  // by the service and answers 403 EMAIL_NOT_VERIFIED (email OTP handoff).
  emailVerificationToken: z.string().trim().max(4096).optional().catch(undefined),
});

// POST /auth/email-otp/send and /verify. Only "signup" for now; the table keeps the
// purpose so other flows can use it later.
const otpPurpose = z.literal('signup', { error: 'Purpose must be "signup"' });

const emailOtpSendBody = z.object({
  email: f.email,
  purpose: otpPurpose,
});

const emailOtpVerifyBody = z.object({
  email: f.email,
  code: z
    .string({ error: 'Enter the 6-digit code' })
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code'), // a string, so leading zeros survive
  purpose: otpPurpose,
});

// A7 POST /auth/refresh and A8 POST /auth/logout
const refreshTokenBody = z.object({
  refreshToken: z
    .string({ error: (iss) => (iss.input == null ? 'Refresh token is required' : 'Refresh token must be text') })
    .trim()
    .min(1, 'Refresh token is required')
    .max(512, 'Refresh token is not valid'),
});

// A4 POST /auth/forgot-password (client only changes the email wording; defaults to mobile)
const forgotPasswordBody = z.object({
  email: f.email,
  client: z.enum(['mobile', 'web'], { error: 'Client must be mobile or web' }).default('mobile'),
});

// A6 POST /auth/reset-password
const resetPasswordBody = z.object({
  token: z
    .string({ error: 'This reset link is not valid' })
    .trim()
    .min(1, 'This reset link is not valid')
    .max(256, 'This reset link is not valid'),
  newPassword: f.newPassword,
});

module.exports = {
  loginBody,
  checkEmailBody,
  registerBody,
  emailOtpSendBody,
  emailOtpVerifyBody,
  refreshTokenBody,
  forgotPasswordBody,
  resetPasswordBody,
};

'use strict';

/**
 * Reusable zod field schemas mirroring spec section 2 "Validation rules".
 * Strings are trimmed; emails are trimmed + lower-cased. Messages are shown
 * to end users under the matching input, so keep them short and friendly.
 */

const { z } = require('zod');

const GENDERS = ['Female', 'Male', 'Other', 'Prefer not to say'];
const PROVINCES = [
  'Punjab',
  'Sindh',
  'Khyber Pakhtunkhwa',
  'Balochistan',
  'Islamabad Capital Territory',
  'Gilgit-Baltistan',
  'Azad Jammu & Kashmir',
];
const RELATIONSHIPS = [
  'Mother', 'Father', 'Sister', 'Brother', 'Spouse', 'Friend', 'Relative', 'Colleague', 'Other',
];

const CNIC_REGEX = /^\d{5}-\d{7}-\d$/;
const PHONE_REGEX = /^\+923\d{9}$/;
// Min 8 chars, at least 1 uppercase, 1 lowercase, 1 digit, 1 symbol.
const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

/** "X is required" when missing/null, otherwise the type message. */
const typeError = (label, typeMsg) => (iss) =>
  iss.input === undefined || iss.input === null ? `${label} is required` : typeMsg;

/** Required, trimmed string with a length range. */
const text = (label, min, max) =>
  z
    .string({ error: typeError(label, `${label} must be text`) })
    .trim()
    .min(1, `${label} is required`)
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`);

const oneOf = (label, values) =>
  z.enum(values, { error: typeError(label, `Select a valid ${label.toLowerCase()}`) });

const bool = (label) => z.boolean({ error: typeError(label, `${label} must be true or false`) });

const email = z
  .string({ error: typeError('Email', 'Enter a valid email address') })
  .trim()
  .toLowerCase()
  .min(1, 'Email is required')
  .pipe(z.email('Enter a valid email address').max(255, 'Email must be at most 255 characters'));

/** Login only checks presence; the strength rule applies when a password is set. */
const passwordPresent = z
  .string({ error: typeError('Password', 'Password must be text') })
  .min(1, 'Password is required');

const newPassword = z
  .string({ error: typeError('Password', 'Password must be text') })
  .min(1, 'Password is required')
  .regex(
    PASSWORD_REGEX,
    'Password must be at least 8 characters with an uppercase letter, a lowercase letter, a number and a symbol',
  );

const fullName = text('Full name', 3, 100);

const age = z
  .number({ error: typeError('Age', 'Age must be a number') })
  .int('Age must be a whole number')
  .min(13, 'You must be at least 13 years old')
  .max(100, 'Age must be 100 or less');

const gender = oneOf('Gender', GENDERS);
const nationality = text('Nationality', 2, 60);
const province = oneOf('Province', PROVINCES);
const city = text('City', 2, 60);
const address = text('Address', 5, 255);

/** Optional CNIC: missing, null, '' or whitespace all become null. */
const cnic = z.preprocess(
  (v) => (v === undefined || (typeof v === 'string' && v.trim() === '') ? null : v),
  z
    .string({ error: 'CNIC must be text' })
    .trim()
    .regex(CNIC_REGEX, 'Enter CNIC as 12345-1234567-1')
    .nullable(),
);

const contactPhone = z
  .string({ error: typeError('Phone number', 'Phone number must be text') })
  .trim()
  .regex(PHONE_REGEX, 'Enter a Pakistani mobile number like +923001234567');

const relationship = oneOf('Relationship', RELATIONSHIPS);

/**
 * CNIC for partial updates (C2): missing = leave unchanged (undefined),
 * null / '' / whitespace = clear it (null), otherwise must match the format.
 */
const cnicPatch = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  z
    .string({ error: 'CNIC must be text' })
    .trim()
    .regex(CNIC_REGEX, 'Enter CNIC as 12345-1234567-1')
    .nullable()
    .optional(),
);

/**
 * One emergency contact (A3, C3). `id` is only meaningful for C3 (keeps an existing
 * contact); anything that is not a string is treated as "no id".
 */
const emergencyContact = z.object({
  id: z.preprocess((v) => (typeof v === 'string' ? v : undefined), z.string().optional()),
  slot: z.number({ error: 'Slot must be 1 or 2' }).int('Slot must be 1 or 2'),
  name: text('Name', 1, 100),
  phone: contactPhone,
  relationship,
});

/**
 * List of contacts. The count / slots / duplicate-phone rules are checked in the
 * service and return 422 CONTACTS_COUNT (spec), so the length is not restricted here.
 */
const emergencyContactList = (label) =>
  z.array(emergencyContact, {
    error: (iss) => (iss.input === undefined || iss.input === null
      ? `${label} are required`
      : `${label} must be a list`),
  });

const GUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Section 2 pagination: optional ?limit (1-100, default 50) & ?cursor=<id>. */
const paginationQuery = z.object({
  limit: z.coerce
    .number({ error: 'Limit must be a number' })
    .int('Limit must be a whole number')
    .min(1, 'Limit must be between 1 and 100')
    .max(100, 'Limit must be between 1 and 100')
    .default(50),
  cursor: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().regex(GUID_REGEX, 'Invalid cursor').transform((s) => s.toLowerCase()).optional(),
  ),
});

module.exports = {
  GUID_REGEX,
  paginationQuery,
  GENDERS,
  PROVINCES,
  RELATIONSHIPS,
  CNIC_REGEX,
  PHONE_REGEX,
  PASSWORD_REGEX,
  text,
  bool,
  email,
  passwordPresent,
  newPassword,
  fullName,
  age,
  gender,
  nationality,
  province,
  city,
  address,
  cnic,
  contactPhone,
  relationship,
  cnicPatch,
  emergencyContact,
  emergencyContactList,
};

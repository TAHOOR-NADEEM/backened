'use strict';

const { z } = require('zod');
const f = require('./common');

// C2 PATCH /users/me: any profile field, same rules as register. Unknown keys are stripped;
// null is only accepted for cnic.
const updateProfileBody = z.object({
  fullName: f.fullName.optional(),
  age: f.age.optional(),
  email: f.email.optional(),
  gender: f.gender.optional(),
  nationality: f.nationality.optional(),
  province: f.province.optional(),
  city: f.city.optional(),
  address: f.address.optional(),
  cnic: f.cnicPatch,
});

// C3 PUT /users/me/emergency-contacts
const replaceContactsBody = z.object({
  contacts: f.emergencyContactList('Contacts'),
});

// C4 PATCH /users/me/permissions: all three always sent.
const permissionsBody = z.object({
  camera: f.bool('Camera'),
  microphone: f.bool('Microphone'),
  helplineSharing: f.bool('Helpline sharing'),
});

// C5 PATCH /users/me/face-enrollment
const faceEnrollmentBody = z.object({
  enrolled: f.bool('Enrolled'),
});

module.exports = { updateProfileBody, replaceContactsBody, permissionsBody, faceEnrollmentBody };

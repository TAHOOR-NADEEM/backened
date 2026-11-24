'use strict';

/**
 * SMS sending, behind one function: sendSms(phone, text) -> { providerMsgId, status }.
 *   status: 'delivered' | 'undelivered' | 'pending' (pending = accepted, final status
 *   will arrive later on POST /webhooks/sms-status).
 *
 * The provider is chosen with SMS_PROVIDER (default "mock").
 * To add a real provider (e.g. a Pakistani gateway or Twilio):
 *   1. create src/services/sms/providers/<name>.js exporting
 *        { name: '<name>', async send(phone, text) { ...; return { providerMsgId, status } } }
 *      (read its credentials from process.env / config inside that file);
 *   2. add it to PROVIDERS below;
 *   3. set SMS_PROVIDER=<name> in .env.
 * Never throw for a normal "not delivered" answer; return status 'undelivered' instead.
 */

const config = require('../../config');

const PROVIDERS = {
  mock: () => require('./providers/mock'),
};

const SEND_TIMEOUT_MS = 2500; // B1 must answer in under 3 seconds

function loadProvider(name) {
  const factory = PROVIDERS[name];
  if (!factory) {
    throw new Error(`Unknown SMS_PROVIDER "${name}". Available: ${Object.keys(PROVIDERS).join(', ')}`);
  }
  return factory();
}

// Fail at startup on a typo in .env, not on the first SOS.
const provider = loadProvider(config.sms.provider);

/**
 * Send one SMS. Never rejects:
 *   provider error            -> { providerMsgId: null, status: 'undelivered' }
 *   no answer within 2.5 s    -> { providerMsgId: null, status: 'pending' }
 * @param {string} phone E.164, e.g. +923001234567
 * @param {string} text
 * @returns {Promise<{ providerMsgId: string|null, status: 'delivered'|'undelivered'|'pending' }>}
 */
async function sendSms(phone, text) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ providerMsgId: null, status: 'pending', timedOut: true }), SEND_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([provider.send(phone, text), timeout]);
    if (result.timedOut) {
      console.warn(`[sms] ${provider.name}: no answer within ${SEND_TIMEOUT_MS} ms for ${maskPhone(phone)}`);
      return { providerMsgId: null, status: 'pending' };
    }
    const status = ['delivered', 'undelivered', 'pending'].includes(result.status) ? result.status : 'pending';
    return { providerMsgId: result.providerMsgId ?? null, status };
  } catch (err) {
    console.error(`[sms] ${provider.name}: sending to ${maskPhone(phone)} failed: ${err.message}`);
    return { providerMsgId: null, status: 'undelivered' };
  } finally {
    clearTimeout(timer);
  }
}

/** +923001234567 -> +92300****567 (keep phone numbers out of logs). */
function maskPhone(phone) {
  return typeof phone === 'string' && phone.length > 8
    ? `${phone.slice(0, 6)}****${phone.slice(-3)}`
    : '****';
}

module.exports = { sendSms, maskPhone, providerName: provider.name };

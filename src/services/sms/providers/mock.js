'use strict';

/**
 * Mock SMS provider (SMS_PROVIDER=mock): sends nothing, prints the SMS in the server
 * terminal and reports it as delivered. In tests it prints nothing and records every
 * message in `sent`; tests can change the outcome with setMockResult().
 */

const crypto = require('node:crypto');
const config = require('../../../config');

const sent = [];
let resultFor = null; // (phone, text) => { status } | Promise | throws

async function send(phone, text) {
  sent.push({ phone, text });

  if (resultFor) {
    const custom = await resultFor(phone, text);
    return { providerMsgId: `mock-${crypto.randomUUID()}`, ...custom };
  }

  if (!config.isTest) {
    console.log(`[sms:mock] To ${phone}: ${text}`);
  }
  return { providerMsgId: `mock-${crypto.randomUUID()}`, status: 'delivered' };
}

/** Tests only: decide the outcome per message (null = always delivered). */
function setMockResult(fn) {
  resultFor = fn;
}

function clearSent() {
  sent.length = 0;
}

module.exports = { name: 'mock', send, sent, setMockResult, clearSent };

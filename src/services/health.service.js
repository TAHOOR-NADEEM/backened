'use strict';

const db = require('../db');

/** Checks the database round-trip and returns its current time. */
async function getHealth() {
  const { rows } = await db.query('SELECT NOW() AS now');
  return { status: 'ok', dbTime: rows[0].now };
}

module.exports = { getHealth };

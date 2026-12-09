'use strict';

/** Wallet (C13): balance + the 50 newest transactions. */

const db = require('../db');
const { toMoney, toIso } = require('../utils/mapper');

const TRANSACTIONS_LIMIT = 50;

const toTransaction = (row) => ({
  id: row.id,
  type: row.type,
  amount: toMoney(row.amount),
  status: row.status,
  method: row.method ?? null,
  description: row.description,
  createdAt: toIso(row.created_at),
});

async function buildWallet(userId, executor = db) {
  const [walletRes, txRes] = await Promise.all([
    executor.query('SELECT balance, currency FROM wallets WHERE user_id = $1', [userId]),
    executor.query(
      `SELECT id, type, amount, status, method, description, created_at
         FROM wallet_transactions
        WHERE user_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [userId, TRANSACTIONS_LIMIT],
    ),
  ]);
  const wallet = walletRes.rows[0];
  return {
    balance: wallet ? toMoney(wallet.balance) : 0,
    currency: wallet ? wallet.currency.trim() : 'PKR',
    transactions: txRes.rows.map(toTransaction),
  };
}

module.exports = { buildWallet, toTransaction, TRANSACTIONS_LIMIT };

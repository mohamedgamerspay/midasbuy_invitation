"use strict";

// Binance Pay deposits (internal transfer to our Binance Pay ID).
//
// Flow (no memo):
//   1. User creates an invoice for an amount and sends it with Binance Pay.
//   2. User presses "I paid" -> checkPaidInvoice(): look for one incoming USDT
//      transfer of exactly that amount after the invoice was created. Credit
//      only when it is unambiguous (one transfer, no other open invoice with
//      the same amount); otherwise ask the user for the transaction number.
//   3. User sends the Binance transaction number -> checkInvoiceByRef().
//   A Binance transaction can credit only one deposit, ever.
//
// The background poll expires invoices, keeps matching old memo invoices,
// and keeps retrying the amount match for invoices whose owner already
// pressed "I paid" (Binance history can lag a little). It never credits an
// invoice by amount on its own.

const axios = require("axios");
const crypto = require("crypto");
const { getDatabase } = require("../database/db");
const userService = require("../services/userService");
const { creditDeposit } = require("./gearupIntegrationService");
const { notifyAdmins } = require("../utils/notifyAdmins");
const { t } = require("../utils/i18n");
const logger = require("../utils/logger");
const { replaceMessage } = require("../utils/telegramMessages");
const {
  AMOUNT_MATCH_MARGIN_MS,
  TX_REF_LOOKBACK_MS,
  rawTxRefs,
  txRefs,
  primaryTxRef,
  findAmountMatch,
  findTxByRef,
  findMemoMatch,
} = require("../utils/binancePayMatch");

const POLL_INTERVAL_MS = 30_000;
const PAY_HISTORY_PAGE_LIMIT = 100;
const MAX_SPLIT_DEPTH = 5;
// After "I paid", keep the invoice open at least this long so the user has
// time to send the transaction number.
const CLAIM_KEEP_OPEN_MS = 15 * 60 * 1000;

let _isRunning = false;
let _intervalHandle = null;
let _bot = null;
// Invoices whose owner pressed "I paid" (in memory; a restart just means the
// user presses again).
const _claimedInvoiceIds = new Set();

function init(bot) {
  _bot = bot;
  logger.info("BinanceMonitor", "Initialized (idle)");
}

function start() {
  if (_isRunning) {
    return;
  }
  logger.info("BinanceMonitor", "Starting polling every 30s");
  _isRunning = true;
  _intervalHandle = setInterval(_poll, POLL_INTERVAL_MS);
  _poll().catch((err) =>
    logger.error("BinanceMonitor", "Poll error on start", err),
  );
}

function stop() {
  if (!_isRunning) return;
  clearInterval(_intervalHandle);
  _intervalHandle = null;
  _isRunning = false;
  logger.info("BinanceMonitor", "Stopped — no pending Binance invoices");
}

function isRunning() {
  return _isRunning;
}

// ─────────────────────────────────────────────
// Binance API
// ─────────────────────────────────────────────

async function _getCredentials() {
  const db = getDatabase();
  const apiKeyRow = await db.one(
    "SELECT value FROM settings WHERE [key] = 'binance_api_key'",
  );
  const apiSecretRow = await db.one(
    "SELECT value FROM settings WHERE [key] = 'binance_api_secret'",
  );
  const apiKey = apiKeyRow?.value ?? null;
  const apiSecret = apiSecretRow?.value ?? null;
  if (!apiKey || !apiSecret || apiKey === "not_set" || apiSecret === "not_set") {
    return null;
  }
  return { apiKey, apiSecret };
}

async function _fetchPage({ apiKey, apiSecret }, startTime, endTime) {
  const params = {
    startTime: Math.max(0, Math.floor(startTime)),
    endTime: Math.floor(endTime),
    limit: PAY_HISTORY_PAGE_LIMIT,
    timestamp: Date.now(),
    recvWindow: 60000,
  };
  const queryString = new URLSearchParams(params).toString();
  params.signature = crypto
    .createHmac("sha256", apiSecret)
    .update(queryString)
    .digest("hex");

  const response = await axios.get(
    "https://api.binance.com/sapi/v1/pay/transactions",
    {
      params,
      headers: { "X-MBX-APIKEY": apiKey },
      timeout: 10_000,
    },
  );
  const body = response.data || {};
  if (body.code && String(body.code) !== "000000") {
    throw new Error(`Binance Pay error ${body.code}: ${body.message || ""}`);
  }
  return Array.isArray(body.data) ? body.data : [];
}

async function _fetchRange(creds, startTime, endTime, depth) {
  const rows = await _fetchPage(creds, startTime, endTime);
  // A full page may hide older rows: split the window and fetch both halves.
  if (
    rows.length >= PAY_HISTORY_PAGE_LIMIT &&
    depth < MAX_SPLIT_DEPTH &&
    endTime - startTime > 60_000
  ) {
    const mid = Math.floor((startTime + endTime) / 2);
    const [a, b] = await Promise.all([
      _fetchRange(creds, startTime, mid, depth + 1),
      _fetchRange(creds, mid + 1, endTime, depth + 1),
    ]);
    return [...a, ...b];
  }
  return rows;
}

/**
 * Binance Pay history between startTime and now. Returns null on any error
 * (missing keys, network, API error) so callers never treat "error" as
 * "no payment".
 */
async function fetchPayTransactions({ startTime, endTime = Date.now() }) {
  try {
    const creds = await _getCredentials();
    if (!creds) {
      logger.error("BinanceMonitor", "Binance API credentials not configured");
      return null;
    }
    const rows = await _fetchRange(creds, startTime, endTime, 0);
    // De-duplicate rows that may appear in two halves of a split window.
    const seen = new Set();
    return rows.filter((tx) => {
      const key = txRefs(tx).join("|") || JSON.stringify(tx);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch (err) {
    logger.error("BinanceMonitor", "Binance API error", err.message);
    return null;
  }
}

// ─────────────────────────────────────────────
// DB helpers
// ─────────────────────────────────────────────

/** Normalized refs of these transactions that already credited a deposit. */
async function _getUsedRefs(transactions) {
  const raw = [];
  for (const tx of transactions || []) {
    for (const r of [...rawTxRefs(tx), ...txRefs(tx)]) {
      if (!raw.includes(r)) raw.push(r);
    }
  }
  const used = new Set();
  if (raw.length === 0) return used;
  const db = getDatabase();
  for (let i = 0; i < raw.length; i += 500) {
    const chunk = raw.slice(i, i + 500);
    const rows = await db.all(
      `SELECT tx_id FROM deposits
       WHERE status IN ('confirmed', 'paid') AND tx_id IN (${chunk.map(() => "?").join(", ")})`,
      chunk,
    );
    for (const row of rows) {
      used.add(String(row.tx_id).trim().toUpperCase());
    }
  }
  return used;
}

async function _getPendingInvoices() {
  const db = getDatabase();
  return db.all(
    `SELECT d.*, u.telegram_id, u.language
     FROM deposits d
     JOIN users u ON u.id = d.user_id
     WHERE d.method = 'binance_internal' AND d.status = 'pending'
     ORDER BY d.created_at ASC`,
    [],
  );
}

async function _getUserInvoice(depositId, userId) {
  const db = getDatabase();
  return db.one(
    `SELECT d.*, u.telegram_id, u.language
     FROM deposits d
     JOIN users u ON u.id = d.user_id
     WHERE d.id = ? AND d.user_id = ? AND d.method = 'binance_internal'`,
    [depositId, userId],
  );
}

function _isExpired(invoice, now = new Date()) {
  return Boolean(invoice.expires_at && new Date(invoice.expires_at) <= now);
}

function _openOthers(pending, invoice, now = new Date()) {
  return pending.filter(
    (inv) => String(inv.id) !== String(invoice.id) && !_isExpired(inv, now),
  );
}

async function _keepOpenAfterClaim(invoice) {
  const keepUntil = new Date(Date.now() + CLAIM_KEEP_OPEN_MS);
  if (invoice.expires_at && new Date(invoice.expires_at) >= keepUntil) return;
  const db = getDatabase();
  await db.exec(
    `UPDATE deposits SET expires_at = ? WHERE id = ? AND status = 'pending'`,
    [keepUntil.toISOString(), invoice.id],
  );
}

function _clearTxRefState(telegramId, depositId) {
  try {
    // Lazy require: avoids a load-order cycle with the bot middleware.
    const { getState, clearState } = require("../bot/middleware");
    const state = getState(String(telegramId));
    if (
      state?.step === "WAITING_BINANCE_TXID" &&
      String(state.data?.depositId) === String(depositId)
    ) {
      clearState(String(telegramId));
    }
  } catch {
    /* ignore */
  }
}

// ─────────────────────────────────────────────
// Poll
// ─────────────────────────────────────────────

async function _poll() {
  try {
    const pendingInvoices = await _getPendingInvoices();

    if (!pendingInvoices || pendingInvoices.length === 0) {
      _claimedInvoiceIds.clear();
      stop();
      return;
    }

    const pendingIds = new Set(pendingInvoices.map((i) => String(i.id)));
    for (const id of _claimedInvoiceIds) {
      if (!pendingIds.has(id)) _claimedInvoiceIds.delete(id);
    }

    const now = new Date();
    const live = [];
    for (const invoice of pendingInvoices) {
      if (_isExpired(invoice, now)) {
        await _expireInvoice(invoice);
      } else {
        live.push(invoice);
      }
    }
    if (live.length === 0) return;

    // Only call Binance when something can actually match.
    const needsLookup = live.some(
      (inv) => (inv.memo && String(inv.memo).trim()) || _claimedInvoiceIds.has(String(inv.id)),
    );
    if (!needsLookup) return;

    const earliest = live.reduce((min, inv) => {
      const ms = new Date(inv.created_at).getTime();
      return Number.isFinite(ms) && ms < min ? ms : min;
    }, Date.now());
    const transactions = await fetchPayTransactions({
      startTime: earliest - TX_REF_LOOKBACK_MS,
    });
    if (!transactions) return;
    const usedRefs = await _getUsedRefs(transactions);

    for (const invoice of live) {
      // Old invoices created with a memo keep working as before.
      const memoTx = findMemoMatch({ invoice, transactions, usedRefs });
      if (memoTx) {
        const result = await _approveInvoice(invoice, memoTx, "memo");
        if (result.status === "credited") txRefs(memoTx).forEach((r) => usedRefs.add(r));
        continue;
      }

      if (!_claimedInvoiceIds.has(String(invoice.id))) continue;
      const match = findAmountMatch({
        invoice,
        transactions,
        usedRefs,
        otherPendingInvoices: _openOthers(live, invoice, now),
        nowMs: Date.now(),
      });
      if (match.status === "matched") {
        const result = await _approveInvoice(invoice, match.tx, "amount");
        if (result.status === "credited") txRefs(match.tx).forEach((r) => usedRefs.add(r));
      }
    }
  } catch (err) {
    logger.error("BinanceMonitor", "Unhandled poll error", err);
  }
}

// ─────────────────────────────────────────────
// User actions
// ─────────────────────────────────────────────

function _invoiceStateResult(invoice) {
  if (!invoice) return { status: "not_found" };
  if (invoice.status === "confirmed" || invoice.status === "paid") {
    return { status: "already", invoice };
  }
  if (invoice.status !== "pending") return { status: "not_pending", invoice };
  return null;
}

/**
 * User pressed "I paid".
 * @returns {Promise<{status: "credited"|"already"|"ask_ref"|"api_error"|"not_found"|"not_pending", reason?: string, invoice?: object}>}
 */
async function checkPaidInvoice({ depositId, userId }) {
  const invoice = await _getUserInvoice(depositId, userId);
  const early = _invoiceStateResult(invoice);
  if (early) return early;
  if (_isExpired(invoice)) {
    await _expireInvoice(invoice);
    return { status: "not_pending", invoice };
  }

  _claimedInvoiceIds.add(String(invoice.id));
  await _keepOpenAfterClaim(invoice);
  // The poll keeps retrying for claimed invoices. Started after this check
  // (see finally) so the two don't race on the same invoice.
  try {
    return await _matchPaidInvoice(invoice);
  } finally {
    start();
  }
}

async function _matchPaidInvoice(invoice) {
  const createdMs = new Date(invoice.created_at).getTime();
  const transactions = await fetchPayTransactions({
    startTime: createdMs - AMOUNT_MATCH_MARGIN_MS,
  });
  if (!transactions) return { status: "api_error", invoice };

  const usedRefs = await _getUsedRefs(transactions);
  const pending = await _getPendingInvoices();
  const match = findAmountMatch({
    invoice,
    transactions,
    usedRefs,
    otherPendingInvoices: _openOthers(pending, invoice),
    nowMs: Date.now(),
  });

  if (match.status !== "matched") {
    return { status: "ask_ref", reason: match.reason || match.status, invoice };
  }

  const result = await _approveInvoice(invoice, match.tx, "amount");
  if (result.status === "credited" || result.status === "already") {
    return { status: result.status, invoice };
  }
  return { status: "ask_ref", reason: result.status, invoice };
}

/**
 * User sent the Binance transaction number for their invoice.
 * @returns {Promise<{status: "credited"|"already"|"not_found"|"not_pending"|"api_error"|"tx_not_found"|"used"|"wrong_currency"|"wrong_amount"|"too_old", invoice?: object, tx?: object}>}
 */
async function checkInvoiceByRef({ depositId, userId, ref }) {
  const invoice = await _getUserInvoice(depositId, userId);
  const early = _invoiceStateResult(invoice);
  if (early) return early;

  _claimedInvoiceIds.add(String(invoice.id));
  await _keepOpenAfterClaim(invoice);
  // The poll keeps retrying for claimed invoices. Started after this check
  // (see finally) so the two don't race on the same invoice.
  try {
    return await _matchInvoiceByRef(invoice, ref);
  } finally {
    start();
  }
}

async function _matchInvoiceByRef(invoice, ref) {
  const createdMs = new Date(invoice.created_at).getTime();
  const transactions = await fetchPayTransactions({
    startTime: createdMs - TX_REF_LOOKBACK_MS,
  });
  if (!transactions) return { status: "api_error", invoice };

  const usedRefs = await _getUsedRefs(transactions);
  const found = findTxByRef({ invoice, transactions, ref, usedRefs });
  if (found.status === "not_found") return { status: "tx_not_found", invoice };
  if (found.status !== "matched") {
    if (found.status === "wrong_amount" || found.status === "too_old") {
      _notifyAdminsRefProblem(invoice, found).catch(() => {});
    }
    return { status: found.status, invoice, tx: found.tx };
  }

  const result = await _approveInvoice(invoice, found.tx, "ref");
  if (result.status === "credited" || result.status === "already") {
    return { status: result.status, invoice };
  }
  if (result.status === "used") return { status: "used", invoice };
  return { status: "not_pending", invoice };
}

// ─────────────────────────────────────────────
// Credit / expire
// ─────────────────────────────────────────────

function _payerLine(tx) {
  const payer = tx?.payerInfo || {};
  const parts = [];
  if (payer.name) parts.push(String(payer.name));
  if (payer.binanceId) parts.push(`ID ${payer.binanceId}`);
  return parts.length ? parts.join(" · ") : "unknown";
}

function _escape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * @returns {Promise<{status: "credited"|"already"|"used"|"skipped"}>}
 */
async function _approveInvoice(invoice, txData, matchedBy) {
  const refs = [...rawTxRefs(txData), ...txRefs(txData)];
  const txId = primaryTxRef(txData) ?? "binance_auto";

  const completed = await creditDeposit(invoice.id, {
    finalStatus: "confirmed",
    txId,
    uniqueTxRefs: refs.length ? refs : null,
  });
  if (completed.duplicateTx) {
    logger.warn(
      "BinanceMonitor",
      `Invoice #${invoice.id}: transaction ${txId} already credited deposit #${completed.duplicateDepositId}`,
    );
    return { status: "used" };
  }
  if (completed.alreadyCompleted) return { status: "already" };
  if (completed.skipped) return { status: "skipped" };

  logger.info(
    "BinanceMonitor",
    `Credited invoice #${invoice.id} for user ${invoice.telegram_id} (by ${matchedBy}, tx ${txId})`,
  );
  _claimedInvoiceIds.delete(String(invoice.id));
  _clearTxRefState(invoice.telegram_id, invoice.id);

  if (invoice.invoice_msg_id) {
    try {
      const tid = String(invoice.telegram_id);
      const confirmMsg = await t(tid, "deposit.success", {
        amount: invoice.amount,
      });
      await replaceMessage(_bot, {
        chatId: invoice.telegram_id,
        messageId: invoice.invoice_msg_id,
        text: confirmMsg,
        options: { parse_mode: "HTML" },
      });
    } catch (e) {
      logger.error(
        "BinanceMonitor",
        "Could not replace invoice message",
        e.message,
      );
    }
  }

  const matchedByText = {
    memo: "memo",
    amount: "amount (user pressed I paid)",
    ref: "transaction number sent by user",
  }[matchedBy] || matchedBy;

  try {
    const invoiceUser = await userService.getUserById(
      String(invoice.telegram_id),
    );
    const adminText =
      `✅ <b>Binance Invoice CONFIRMED</b>\n\n` +
      `👤 User: @${_escape(invoiceUser?.username || invoice.telegram_id)} (ID: <code>${invoice.telegram_id}</code>)\n` +
      `💰 Amount: <b>$${invoice.amount} USDT</b>\n` +
      (invoice.memo ? `📎 Memo: <code>${_escape(invoice.memo)}</code>\n` : "") +
      `🔎 Matched by: ${matchedByText}\n` +
      `🧾 Payer: ${_escape(_payerLine(txData))}\n` +
      `🆔 TX: <code>${_escape(txId)}</code>\n` +
      `🆔 Invoice: #${invoice.id}\n` +
      `🕦 Confirmed at: ${new Date().toISOString()}`;
    await notifyAdmins(_bot, adminText);
  } catch (e) {
    logger.error(
      "BinanceMonitor",
      "Could not send admin notification",
      e.message,
    );
  }

  return { status: "credited" };
}

async function _notifyAdminsRefProblem(invoice, found) {
  const tx = found.tx || {};
  const invoiceUser = await userService.getUserById(String(invoice.telegram_id));
  const adminText =
    `⚠️ <b>Binance TX number did not fit the invoice</b>\n\n` +
    `👤 User: @${_escape(invoiceUser?.username || invoice.telegram_id)} (ID: <code>${invoice.telegram_id}</code>)\n` +
    `🆔 Invoice: #${invoice.id} — <b>${invoice.amount} USDT</b>\n` +
    `🧾 TX: <code>${_escape(primaryTxRef(tx) ?? "?")}</code> — ${_escape(tx.amount)} ${_escape(tx.currency)}\n` +
    `👤 Payer: ${_escape(_payerLine(tx))}\n` +
    `❓ Problem: ${found.status === "wrong_amount" ? "amount differs" : "transfer is older than the invoice"}\n` +
    `Nothing was credited. Check and credit manually if it is right.`;
  await notifyAdmins(_bot, adminText);
}

async function _expireInvoice(invoice) {
  logger.info(
    "BinanceMonitor",
    `Expiring invoice #${invoice.id} for user ${invoice.telegram_id}`,
  );

  const db = getDatabase();
  const expireResult = await db.exec(
    `UPDATE deposits SET status = 'expired' WHERE id = ? AND status = 'pending'`,
    [invoice.id],
  );
  if (!expireResult.changes) return;
  _claimedInvoiceIds.delete(String(invoice.id));
  _clearTxRefState(invoice.telegram_id, invoice.id);

  if (invoice.invoice_msg_id) {
    try {
      await _bot.deleteMessage(invoice.telegram_id, invoice.invoice_msg_id);
    } catch (e) {
      /* Message may already be deleted */
    }
    try {
      const tid = String(invoice.telegram_id);
      const expiredMsg = await t(tid, "deposit.invoice_expired_binance", {
        amount: invoice.amount,
      });
      await _bot.sendMessage(invoice.telegram_id, expiredMsg, {
        parse_mode: "HTML",
      });
    } catch (e) {
      logger.error("BinanceMonitor", "Could not send expiry notice", e.message);
    }
  }

  try {
    const invoiceUser = await userService.getUserById(
      String(invoice.telegram_id),
    );
    const adminText =
      `⏱ <b>Binance Invoice EXPIRED</b>\n\n` +
      `👤 User: @${_escape(invoiceUser?.username || invoice.telegram_id)} (ID: <code>${invoice.telegram_id}</code>)\n` +
      `💰 Amount: <b>$${invoice.amount} USDT</b>\n` +
      (invoice.memo ? `📎 Memo: <code>${_escape(invoice.memo)}</code>\n` : "") +
      `🆔 Invoice: #${invoice.id}\n` +
      `🕦 Expired at: ${new Date().toISOString()}`;
    await notifyAdmins(_bot, adminText);
  } catch (e) {
    logger.error(
      "BinanceMonitor",
      "Could not send admin notification",
      e.message,
    );
  }
}

module.exports = {
  init,
  start,
  stop,
  isRunning,
  fetchPayTransactions,
  checkPaidInvoice,
  checkInvoiceByRef,
};

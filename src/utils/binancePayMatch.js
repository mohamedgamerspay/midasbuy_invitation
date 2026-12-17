"use strict";

// Pure helpers for matching Binance Pay history entries to deposit invoices.
// Binance Pay /sapi/v1/pay/transactions entries look like:
//   { orderType, transactionId, transactionTime, amount: "10.5", currency,
//     payerInfo: { name, type, binanceId }, note?, orderId? }
// Positive amount = money received.

const AMOUNT_SCALE = 1e8;
// Clock skew allowance when deciding a transfer is "after the invoice".
const AMOUNT_MATCH_MARGIN_MS = 2 * 60 * 1000;
// How far before the invoice a transfer may be when the user gives its number.
const TX_REF_LOOKBACK_MS = 30 * 60 * 1000;

function toUnits(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * AMOUNT_SCALE);
}

function sameAmount(a, b) {
  const x = toUnits(a);
  const y = toUnits(b);
  return x !== null && y !== null && x === y;
}

function normalizeTxRef(value) {
  return String(value ?? "")
    .replace(/[\s\u200e\u200f\u2066-\u2069]+/g, "")
    .replace(/^#/, "")
    .toUpperCase();
}

/** Accepts what a user pastes; returns the normalized ref or null. */
function parseTxRefInput(text) {
  const ref = normalizeTxRef(text);
  return /^[A-Z0-9_-]{6,64}$/.test(ref) ? ref : null;
}

/** Every id Binance gives for one entry (raw strings, as returned). */
function rawTxRefs(tx) {
  const out = [];
  for (const v of [tx?.transactionId, tx?.orderId]) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function txRefs(tx) {
  return [...new Set(rawTxRefs(tx).map(normalizeTxRef))];
}

/** The id we store on the deposit (same choice as the old memo flow). */
function primaryTxRef(tx) {
  return rawTxRefs(tx)[0] || null;
}

function isIncomingUsdt(tx) {
  return (
    String(tx?.currency || "").toUpperCase() === "USDT" && Number(tx?.amount) > 0
  );
}

function txTimeMs(tx) {
  const n = Number(tx?.transactionTime);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isUsed(tx, usedRefs) {
  return txRefs(tx).some((r) => usedRefs.has(r));
}

function invoiceCreatedMs(invoice) {
  const t = new Date(invoice?.created_at).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Match by amount only, for an invoice whose owner says they paid.
 * Conservative: any doubt returns "ambiguous" so the user is asked for the
 * transaction number instead.
 *
 * @returns {{status: "matched"|"none"|"ambiguous", tx?: object, reason?: string}}
 */
function findAmountMatch({
  invoice,
  transactions,
  usedRefs = new Set(),
  otherPendingInvoices = [],
  nowMs = Date.now(),
}) {
  const createdMs = invoiceCreatedMs(invoice);
  if (createdMs === null) return { status: "none", reason: "no_created_at" };

  const clash = otherPendingInvoices.some(
    (o) => String(o.id) !== String(invoice.id) && sameAmount(o.amount, invoice.amount),
  );
  if (clash) return { status: "ambiguous", reason: "same_amount_invoice" };

  const startMs = createdMs - AMOUNT_MATCH_MARGIN_MS;
  const candidates = (transactions || []).filter((tx) => {
    const time = txTimeMs(tx);
    return (
      isIncomingUsdt(tx) &&
      sameAmount(tx.amount, invoice.amount) &&
      time !== null &&
      time >= startMs &&
      time <= nowMs + AMOUNT_MATCH_MARGIN_MS &&
      txRefs(tx).length > 0 &&
      !isUsed(tx, usedRefs)
    );
  });

  if (candidates.length === 0) return { status: "none" };
  if (candidates.length > 1) return { status: "ambiguous", reason: "multiple_tx" };
  return { status: "matched", tx: candidates[0] };
}

/**
 * Match the transaction number the user sent.
 * @returns {{status: "matched"|"not_found"|"used"|"wrong_currency"|"wrong_amount"|"too_old", tx?: object}}
 */
function findTxByRef({ invoice, transactions, ref, usedRefs = new Set() }) {
  const wanted = normalizeTxRef(ref);
  const tx = (transactions || []).find((t) => txRefs(t).includes(wanted));
  if (!tx) return { status: "not_found" };
  if (isUsed(tx, usedRefs)) return { status: "used", tx };
  if (!isIncomingUsdt(tx)) return { status: "wrong_currency", tx };
  if (!sameAmount(tx.amount, invoice.amount)) return { status: "wrong_amount", tx };
  const createdMs = invoiceCreatedMs(invoice);
  const time = txTimeMs(tx);
  if (createdMs === null || time === null || time < createdMs - TX_REF_LOOKBACK_MS) {
    return { status: "too_old", tx };
  }
  return { status: "matched", tx };
}

/** Old invoices (created before this change) still carry a memo. */
function findMemoMatch({ invoice, transactions, usedRefs = new Set() }) {
  const memo = String(invoice?.memo ?? "").trim().toUpperCase();
  if (!memo) return null;
  return (
    (transactions || []).find(
      (tx) =>
        isIncomingUsdt(tx) &&
        sameAmount(tx.amount, invoice.amount) &&
        String(tx.note ?? "").trim().toUpperCase() === memo &&
        !isUsed(tx, usedRefs),
    ) ?? null
  );
}

module.exports = {
  AMOUNT_MATCH_MARGIN_MS,
  TX_REF_LOOKBACK_MS,
  sameAmount,
  normalizeTxRef,
  parseTxRefInput,
  rawTxRefs,
  txRefs,
  primaryTxRef,
  isIncomingUsdt,
  txTimeMs,
  findAmountMatch,
  findTxByRef,
  findMemoMatch,
};

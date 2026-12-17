const { getDatabase } = require("../database/db");

function utcNow() {
  return new Date().toISOString();
}

function depositCurrency(deposit) {
  return String(deposit.currency || "").toLowerCase() === "egp" ? "EGP" : "USD";
}

function depositAmount(deposit) {
  return Number(
    depositCurrency(deposit) === "EGP"
      ? deposit.egp_amount ?? deposit.amount
      : deposit.amount,
  );
}

async function insertCustomerEvent(tx, event) {
  await tx.exec(
    `INSERT INTO integration_events
      (event_kind, source_id, currency, amount, package_id, quantity, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      event.eventKind,
      String(event.sourceId),
      event.currency,
      Number(event.amount).toFixed(4),
      event.packageId ?? null,
      event.quantity ?? null,
      event.completedAt || utcNow(),
    ],
  );
}

/**
 * Completes any bot deposit path in one transaction. Calling this method for
 * the same deposit more than once is safe and never emits a second event.
 */
async function creditDeposit(depositId, {
  finalStatus = "confirmed",
  adminId = null,
  adminNote = null,
  txId = null,
  // Payment references (e.g. Binance transactionId / orderId) that may only
  // ever credit one deposit. Checked inside the same locked transaction.
  uniqueTxRefs = null,
} = {}) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const deposit = await tx.one(
      `SELECT * FROM deposits WITH (UPDLOCK, HOLDLOCK) WHERE id = ?`,
      [depositId],
    );
    if (!deposit) throw new Error("Deposit not found");
    if (deposit.status === "confirmed" || deposit.status === "paid") {
      return { alreadyCompleted: true, deposit };
    }
    if (!["pending", "pending_review", "processing_confirm"].includes(deposit.status)) {
      return { alreadyCompleted: false, skipped: true, deposit };
    }

    const refs = Array.isArray(uniqueTxRefs)
      ? [...new Set(uniqueTxRefs.map((r) => String(r ?? "").trim()).filter(Boolean))]
      : [];
    if (refs.length > 0) {
      const placeholders = refs.map(() => "?").join(", ");
      const duplicate = await tx.one(
        `SELECT TOP 1 id FROM deposits
         WHERE id <> ? AND status IN ('confirmed', 'paid') AND tx_id IN (${placeholders})`,
        [deposit.id, ...refs],
      );
      if (duplicate) {
        return {
          alreadyCompleted: false,
          skipped: true,
          duplicateTx: true,
          duplicateDepositId: duplicate.id,
          deposit,
        };
      }
    }

    const user = await tx.one(
      `SELECT * FROM users WITH (UPDLOCK, HOLDLOCK) WHERE id = ?`,
      [deposit.user_id],
    );
    if (!user) throw new Error("Deposit user not found");

    const currency = depositCurrency(deposit);
    const amount = depositAmount(deposit);
    const usdBefore = Number(user.balance_usd || 0);
    const egpBefore = Number(user.balance_egp || 0);
    const usdAfter = currency === "USD" ? usdBefore + amount : usdBefore;
    const egpAfter = currency === "EGP" ? egpBefore + amount : egpBefore;

    if (currency === "USD") {
      await tx.exec(
        `UPDATE users SET balance_usd = balance_usd + ?, balance = balance + ? WHERE id = ?`,
        [amount, amount, user.id],
      );
    } else {
      await tx.exec(`UPDATE users SET balance_egp = balance_egp + ? WHERE id = ?`, [
        amount,
        user.id,
      ]);
    }

    await tx.exec(
      `INSERT INTO balance_history
        (user_id, action_type, action_id, amount_usd, amount_egp,
         balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after,
         admin_id, admin_note, created_at)
       VALUES (?, 'deposit', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        user.id,
        String(deposit.id),
        currency === "USD" ? amount : 0,
        currency === "EGP" ? amount : 0,
        usdBefore,
        usdAfter,
        egpBefore,
        egpAfter,
        adminId,
        adminNote,
        utcNow(),
      ],
    );

    await tx.exec(
      `UPDATE deposits SET status = ?, tx_id = COALESCE(?, tx_id)
       WHERE id = ? AND status IN ('pending', 'pending_review', 'processing_confirm')`,
      [finalStatus, txId, deposit.id],
    );
    await insertCustomerEvent(tx, {
      eventKind: "DepositCredited",
      sourceId: deposit.id,
      currency,
      amount,
    });
    return { alreadyCompleted: false, deposit, user, amount, currency };
  }, { lockResource: "midasbuy:integration-events" });
}

async function insertGearUpPurchaseEvent(tx, purchase) {
  await insertCustomerEvent(tx, {
    eventKind: "GearUpPurchased",
    sourceId: purchase.id,
    currency: String(purchase.currency).toLowerCase() === "egp" ? "EGP" : "USD",
    amount: purchase.total_price,
    packageId: purchase.package_id,
    quantity: purchase.quantity,
  });
}

/**
 * Emits the LinkPurchased outbox event for a links purchase (bot statistics
 * plan §5.1). Must be called inside the same transaction that writes the
 * purchase_records row. `purchase.amount` is the amount actually debited in
 * `purchase.currency` (handler-side value — purchase_records.package_price
 * always stores the USD price, even for EGP purchases, so it is never used).
 * `purchase.quantity` is links_purchased: links_count for regular packs, 0
 * for timed-infinity packs. completed_at is the purchase_records.created_at.
 */
async function insertLinkPurchaseEvent(tx, purchase) {
  await insertCustomerEvent(tx, {
    eventKind: "LinkPurchased",
    sourceId: purchase.id,
    currency: String(purchase.currency).toLowerCase() === "egp" ? "EGP" : "USD",
    amount: purchase.amount,
    packageId: purchase.package_id,
    quantity: purchase.quantity,
    completedAt: purchase.created_at,
  });
}

module.exports = {
  creditDeposit,
  insertCustomerEvent,
  insertGearUpPurchaseEvent,
  insertLinkPurchaseEvent,
  depositCurrency,
  depositAmount,
};

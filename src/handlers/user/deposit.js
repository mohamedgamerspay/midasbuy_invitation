const settingsService = require("../../services/settingsService");
const userService = require("../../services/userService");
const { getDatabase } = require("../../database/db");
const { getState, setState, clearState } = require("../../bot/middleware");
const { t } = require("../../utils/i18n");
const { getUserLanguage } = require("../../utils/i18n");
const { paymentMethodsMenu } = require("../../utils/keyboards");
const logger = require("../../utils/logger");
const { parseTxRefInput } = require("../../utils/binancePayMatch");
const { notifyAdmins, parseAdminIds } = require("../../utils/notifyAdmins");
const { replaceMessage } = require("../../utils/telegramMessages");
const { isAdmin } = require("../../bot/middleware");
const binanceMonitor = require("../../services/binanceMonitor");
const vodafoneMonitor = require("../../services/vodafoneMonitor");
const {
  withKeyLock,
  isOperationInProgress,
} = require("../../utils/operationLock");

const WAITING_BINANCE_INTERNAL_AMOUNT = "WAITING_BINANCE_INTERNAL_AMOUNT";
// Shared with binanceMonitor (it clears this state once the invoice is paid).
const WAITING_BINANCE_TXID = "WAITING_BINANCE_TXID";
const PAID_CHECK_COOLDOWN_MS = 10_000;
const MAX_TXID_ATTEMPTS = 6;
const lastPaidCheckAt = new Map();
const WAITING_VODAFONE_AMOUNT = "WAITING_VODAFONE_AMOUNT";
const WAITING_VODAFONE_PHONE = "WAITING_VODAFONE_PHONE";

async function getActiveInvoice(db, userId) {
  return db.one(
    `SELECT TOP 1 * FROM deposits
     WHERE user_id = ? AND status IN ('pending', 'pending_review', 'processing_confirm')
     ORDER BY created_at DESC`,
    [userId],
  );
}

async function sendActiveInvoiceMessage(bot, query, telegramId, invoice) {
  const key =
    invoice?.method === "vodafone"
      ? "deposit.pending_vodafone_invoice"
      : "deposit.pending_binance_invoice";
  const pendingMsg = await t(telegramId, key);
  return replaceMessage(bot, {
    chatId: query.message.chat.id,
    messageId: query.message.message_id,
    text: pendingMsg,
    options: { parse_mode: "HTML" },
  });
}

async function cancelInputKeyboard(
  telegramId,
  callbackData = "deposit:cancel_input",
) {
  const lang = await getUserLanguage(telegramId);
  const cancelText = await t(telegramId, "btn_cancel");
  return {
    reply_markup: {
      inline_keyboard: [[{ text: cancelText, callback_data: callbackData }]],
    },
  };
}

async function handleDepositPrompt(bot, query, telegramId) {
  try {
    const message = await t(telegramId, "deposit.choose_method");
    await replaceMessage(bot, {
      chatId: query.message.chat.id,
      messageId: query.message.message_id,
      text: message,
      options: { parse_mode: "HTML", ...paymentMethodsMenu() },
    });
  } catch (error) {
    logger.error("DEPOSIT", `handleDepositPrompt error: ${error.message}`);
  }
}

async function handleBinanceInternal(bot, query, telegramId) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user || user.approved !== 1) return;

    const db = getDatabase();
    const existingInvoice = await getActiveInvoice(db, user.id);
    if (existingInvoice) {
      return sendActiveInvoiceMessage(bot, query, telegramId, existingInvoice);
    }

    setState(telegramId, WAITING_BINANCE_INTERNAL_AMOUNT);
    const promptMsg = await t(
      telegramId,
      "deposit.binance_internal_amount_prompt",
    );
    const cancelKb = await cancelInputKeyboard(telegramId);
    await replaceMessage(bot, {
      chatId: query.message.chat.id,
      messageId: query.message.message_id,
      text: promptMsg,
      options: { parse_mode: "HTML", ...cancelKb },
    });
  } catch (error) {
    logger.error("DEPOSIT", `handleBinanceInternal error: ${error.message}`);
  }
}

async function handleVodafone(bot, query, telegramId) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user || user.approved !== 1) return;

    const db = getDatabase();
    const existingInvoice = await getActiveInvoice(db, user.id);
    if (existingInvoice) {
      return sendActiveInvoiceMessage(bot, query, telegramId, existingInvoice);
    }

    setState(telegramId, WAITING_VODAFONE_AMOUNT);
    const promptMsg = await t(telegramId, "deposit.vodafone_amount_prompt");
    const cancelKb = await cancelInputKeyboard(telegramId);
    await replaceMessage(bot, {
      chatId: query.message.chat.id,
      messageId: query.message.message_id,
      text: promptMsg,
      options: { parse_mode: "HTML", ...cancelKb },
    });
  } catch (error) {
    logger.error("DEPOSIT", `handleVodafone error: ${error.message}`);
  }
}

async function handleTextMessage(bot, msg) {
  try {
    const chatId = msg.chat.id;
    const telegramId = String(msg.from.id);
    const text = msg.text?.trim();
    if (!text) return;

    const state = getState(telegramId);
    if (!state || !state.step) return;

    const user = await userService.getUserById(telegramId);
    if (!user || user.approved !== 1) {
      clearState(telegramId);
      return;
    }

    switch (state.step) {
      case WAITING_BINANCE_INTERNAL_AMOUNT:
        await processBinanceInternalAmount(bot, chatId, telegramId, user, text);
        break;

      case WAITING_BINANCE_TXID:
        await processBinanceTxRef(bot, chatId, telegramId, user, text, state);
        break;

      case WAITING_VODAFONE_AMOUNT:
        await processVodafoneAmount(bot, chatId, telegramId, user, text, state);
        break;

      case WAITING_VODAFONE_PHONE:
        await processVodafonePhone(bot, chatId, telegramId, user, text, state);
        break;
    }
  } catch (error) {
    logger.error("DEPOSIT", `handleTextMessage error: ${error.message}`);
  }
}

async function processBinanceInternalAmount(
  bot,
  chatId,
  telegramId,
  user,
  amountStr,
) {
  try {
    return await withKeyLock(`deposit:create:${user.id}`, () =>
      processBinanceInternalAmountLocked(
        bot,
        chatId,
        telegramId,
        user,
        amountStr,
      ),
    );
  } catch (error) {
    if (isOperationInProgress(error)) {
      const msg = await t(telegramId, "deposit.choose_method").catch(
        () => "Please wait, your invoice is being created.",
      );
      return bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
    }
    throw error;
  }
}

async function processBinanceInternalAmountLocked(
  bot,
  chatId,
  telegramId,
  user,
  amountStr,
) {
  try {
    const amount = parseFloat(amountStr);

    if (isNaN(amount) || amount < 0.1 || amount > 10000) {
      const invalidMsg = await t(telegramId, "deposit.invalid_amount_range");
      return bot.sendMessage(chatId, invalidMsg, { parse_mode: "HTML" });
    }

    const db = getDatabase();
    const existingInvoice = await getActiveInvoice(db, user.id);
    if (existingInvoice) {
      const pendingMsg = await t(
        telegramId,
        existingInvoice.method === "vodafone"
          ? "deposit.pending_vodafone_invoice"
          : "deposit.pending_binance_invoice",
      );
      await bot.sendMessage(chatId, pendingMsg, { parse_mode: "HTML" });
      clearState(telegramId);
      return;
    }

    const binanceId = await settingsService.getSetting("binance_id");
    if (!binanceId) {
      clearState(telegramId);
      const notConfiguredMsg = await t(
        telegramId,
        "deposit.binance_not_configured",
      );
      return bot.sendMessage(chatId, notConfiguredMsg, { parse_mode: "HTML" });
    }

    const expiresAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();

    const insertResult = await db.exec(
      `INSERT INTO deposits (user_id, method, amount, status, currency, expires_at)
       VALUES (?, 'binance_internal', ?, 'pending', 'usd', ?)`,
      [user.id, amount, expiresAt],
    );

    const depositId = Number(insertResult.lastInsertRowid);

    const expiryDisplay = new Date(expiresAt).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    });

    const invoiceText = await t(telegramId, "deposit.binance_invoice_text", {
      amount: amount.toFixed(2),
      binanceId,
      expiry: expiryDisplay,
    });

    const paidBtnText = await t(telegramId, "btn_binance_paid");
    const cancelBtnText = await t(telegramId, "btn_cancel");
    const invoiceMsg = await bot.sendMessage(chatId, invoiceText, {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: paidBtnText,
              callback_data: `deposit:paid:${depositId}`,
            },
          ],
          [
            {
              text: cancelBtnText,
              callback_data: `deposit:cancel:${depositId}`,
            },
          ],
        ],
      },
    });

    await db.exec(`UPDATE deposits SET invoice_msg_id = ? WHERE id = ?`, [
      invoiceMsg.message_id,
      depositId,
    ]);

    const adminText =
      `📥 <b>New Binance Invoice</b>\n\n` +
      `👤 User: @${user.username || telegramId} (ID: <code>${telegramId}</code>)\n` +
      `💰 Amount: <b>${amount} USDT</b>\n` +
      `📎 No memo — user confirms with "I paid" / transaction number\n` +
      `⏱ Expires: ${expiryDisplay}\n` +
      `🆔 Invoice ID: #${depositId}`;

    const adminResults = await notifyAdmins(bot, adminText);

    const firstAdminResult = adminResults[0];
    const adminMsgId =
      firstAdminResult?.status === "fulfilled"
        ? firstAdminResult.value?.message_id
        : null;
    const adminChatId =
      firstAdminResult?.status === "fulfilled"
        ? String(firstAdminResult.value?.chat?.id ?? parseAdminIds()[0])
        : null;

    if (adminMsgId && adminChatId) {
      await db.exec(
        `UPDATE deposits SET notif_msg_id = ?, notif_chat_id = ? WHERE id = ?`,
        [adminMsgId, adminChatId, depositId],
      );
    }

    clearState(telegramId);
    binanceMonitor.start();
  } catch (error) {
    logger.error(
      "DEPOSIT",
      `processBinanceInternalAmount error: ${error.message}`,
    );
    clearState(telegramId);
  }
}

async function processVodafoneAmount(
  bot,
  chatId,
  telegramId,
  user,
  amountStr,
  state,
) {
  try {
    const amount = parseFloat(amountStr);

    if (isNaN(amount) || amount < 1) {
      const invalidMsg = await t(telegramId, "deposit.invalid_amount_egp");
      return bot.sendMessage(chatId, invalidMsg, { parse_mode: "HTML" });
    }

    setState(telegramId, WAITING_VODAFONE_PHONE, { egpAmount: amount });

    const promptMsg = await t(telegramId, "deposit.vodafone_phone_prompt");
    const cancelKb = await cancelInputKeyboard(telegramId);
    await bot.sendMessage(chatId, promptMsg, {
      parse_mode: "HTML",
      ...cancelKb,
    });
  } catch (error) {
    logger.error("DEPOSIT", `processVodafoneAmount error: ${error.message}`);
    clearState(telegramId);
  }
}

async function processVodafonePhone(
  bot,
  chatId,
  telegramId,
  user,
  phoneInput,
  state,
) {
  try {
    return await withKeyLock(`deposit:create:${user.id}`, () =>
      processVodafonePhoneLocked(
        bot,
        chatId,
        telegramId,
        user,
        phoneInput,
        state,
      ),
    );
  } catch (error) {
    if (isOperationInProgress(error)) {
      return bot.sendMessage(
        chatId,
        "Please wait, your invoice is being created.",
        { parse_mode: "HTML" },
      );
    }
    throw error;
  }
}

async function processVodafonePhoneLocked(
  bot,
  chatId,
  telegramId,
  user,
  phoneInput,
  state,
) {
  try {
    let phone = phoneInput.replace(/\s/g, "");

    if (phone.startsWith("0") && phone.length === 11) {
      phone = "+2" + phone;
    } else if (phone.startsWith("01") && !phone.startsWith("+")) {
      phone = "+2" + phone;
    }

    if (!/^\+?\d{10,15}$/.test(phone)) {
      const invalidMsg = await t(telegramId, "deposit.invalid_phone_format");
      return bot.sendMessage(chatId, invalidMsg, { parse_mode: "HTML" });
    }

    const { egpAmount } = state.data;
    const vodafoneNumber = await settingsService.getSetting("vodafone_number");
    if (!vodafoneNumber) {
      clearState(telegramId);
      const notConfiguredMsg = await t(
        telegramId,
        "deposit.vodafone_not_configured",
      );
      return bot.sendMessage(chatId, notConfiguredMsg, { parse_mode: "HTML" });
    }

    const db = getDatabase();
    const existingInvoice = await getActiveInvoice(db, user.id);
    if (existingInvoice) {
      const pendingMsg = await t(
        telegramId,
        existingInvoice.method === "vodafone"
          ? "deposit.pending_vodafone_invoice"
          : "deposit.pending_binance_invoice",
      );
      await bot.sendMessage(chatId, pendingMsg, { parse_mode: "HTML" });
      clearState(telegramId);
      return;
    }

    const expiresAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();

    const insertResult = await db.exec(
      `INSERT INTO deposits (user_id, method, amount, egp_amount, phone, status, currency, expires_at)
       VALUES (?, 'vodafone', 0, ?, ?, 'pending', 'egp', ?)`,
      [user.id, egpAmount, phone, expiresAt],
    );

    const depositId = Number(insertResult.lastInsertRowid);

    const expiryDisplay = new Date(expiresAt).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    });

    const invoiceText = await t(telegramId, "deposit.vodafone_invoice_text", {
      egpAmount: egpAmount.toFixed(2),
      vodafoneNumber,
      expiry: expiryDisplay,
    });

    const cancelBtnText = await t(telegramId, "btn_cancel");
    const invoiceMsg = await bot.sendMessage(chatId, invoiceText, {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: cancelBtnText,
              callback_data: `deposit:cancel:${depositId}`,
            },
          ],
        ],
      },
    });

    await db.exec(`UPDATE deposits SET invoice_msg_id = ? WHERE id = ?`, [
      invoiceMsg.message_id,
      depositId,
    ]);

    const adminText =
      `📥 <b>New Vodafone Cash Invoice</b>\n\n` +
      `👤 User: @${user.username || telegramId} (ID: <code>${telegramId}</code>)\n` +
      `💰 Amount: <b>${egpAmount} EGP</b>\n` +
      `📱 Sender phone: <code>${phone}</code>\n` +
      `⏱ Expires: ${expiryDisplay}\n` +
      `🆔 Invoice ID: #${depositId}`;

    const adminResults = await notifyAdmins(bot, adminText);

    const firstAdminResult = adminResults[0];
    const adminMsgId =
      firstAdminResult?.status === "fulfilled"
        ? firstAdminResult.value?.message_id
        : null;
    const adminChatId =
      firstAdminResult?.status === "fulfilled"
        ? String(firstAdminResult.value?.chat?.id ?? parseAdminIds()[0])
        : null;

    if (adminMsgId && adminChatId) {
      await db.exec(
        `UPDATE deposits SET notif_msg_id = ?, notif_chat_id = ? WHERE id = ?`,
        [adminMsgId, adminChatId, depositId],
      );
    }

    clearState(telegramId);
    vodafoneMonitor.start();
  } catch (error) {
    logger.error("DEPOSIT", `processVodafonePhone error: ${error.message}`);
    clearState(telegramId);
  }
}

async function sendTxRefPrompt(bot, chatId, telegramId, depositId, reasonKey) {
  setState(telegramId, WAITING_BINANCE_TXID, { depositId, attempts: 0 });
  const promptMsg = await t(telegramId, reasonKey);
  const cancelKb = await cancelInputKeyboard(telegramId);
  await bot.sendMessage(chatId, promptMsg, { parse_mode: "HTML", ...cancelKb });
}

async function sendDepositNotice(bot, chatId, telegramId, key, vars = {}) {
  const msg = await t(telegramId, key, vars);
  await bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
}

/** User pressed "✅ I paid" on a Binance invoice. */
async function handleBinancePaid(bot, query) {
  const telegramId = String(query.from.id);
  const chatId = query.message.chat.id;
  const depositId = parseInt(query.data.split(":")[2], 10);
  if (!Number.isFinite(depositId)) return;

  // Answer right away (the middleware auto-acks quickly otherwise).
  const lastAt = lastPaidCheckAt.get(depositId) || 0;
  if (Date.now() - lastAt < PAID_CHECK_COOLDOWN_MS) {
    const waitMsg = await t(telegramId, "deposit.binance_wait_seconds");
    bot.answerCallbackQuery(query.id, { text: waitMsg }).catch(() => {});
    return;
  }
  lastPaidCheckAt.set(depositId, Date.now());
  const checkingMsg = await t(telegramId, "deposit.binance_checking");
  bot.answerCallbackQuery(query.id, { text: checkingMsg }).catch(() => {});

  const user = await userService.getUserById(telegramId);
  if (!user || user.approved !== 1) return;

  let result;
  try {
    result = await withKeyLock(`deposit:verify:${depositId}`, () =>
      binanceMonitor.checkPaidInvoice({ depositId, userId: user.id }),
    );
  } catch (error) {
    if (isOperationInProgress(error)) return;
    throw error;
  }

  switch (result.status) {
    case "credited":
    case "already":
      // The invoice message itself now shows the success text.
      return;
    case "ask_ref":
      return sendTxRefPrompt(
        bot,
        chatId,
        telegramId,
        depositId,
        "deposit.binance_ask_txid",
      );
    case "api_error":
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_check_error");
    default:
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_invoice_closed");
  }
}

/** User sent the Binance transaction number while we wait for it. */
async function processBinanceTxRef(bot, chatId, telegramId, user, text, state) {
  const depositId = Number(state?.data?.depositId);
  if (!Number.isFinite(depositId)) {
    clearState(telegramId);
    return;
  }

  const ref = parseTxRefInput(text);
  if (!ref) {
    return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_txid_invalid");
  }

  const attempts = Number(state.data.attempts || 0) + 1;
  if (attempts > MAX_TXID_ATTEMPTS) {
    clearState(telegramId);
    return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_too_many_attempts");
  }
  setState(telegramId, WAITING_BINANCE_TXID, { ...state.data, attempts });

  let result;
  try {
    result = await withKeyLock(`deposit:verify:${depositId}`, () =>
      binanceMonitor.checkInvoiceByRef({ depositId, userId: user.id, ref }),
    );
  } catch (error) {
    if (isOperationInProgress(error)) {
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_wait_seconds");
    }
    throw error;
  }

  const invoiceAmount = result.invoice ? String(result.invoice.amount) : "";
  switch (result.status) {
    case "credited":
    case "already":
      clearState(telegramId);
      return sendDepositNotice(bot, chatId, telegramId, "deposit.success", {
        amount: invoiceAmount,
      });
    case "tx_not_found":
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_txid_not_found");
    case "used":
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_txid_used");
    case "wrong_amount":
      clearState(telegramId);
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_txid_wrong_amount", {
        txAmount: String(result.tx?.amount ?? ""),
        amount: invoiceAmount,
      });
    case "wrong_currency":
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_txid_wrong_currency");
    case "too_old":
      clearState(telegramId);
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_txid_too_old");
    case "api_error":
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_check_error");
    default:
      clearState(telegramId);
      return sendDepositNotice(bot, chatId, telegramId, "deposit.binance_invoice_closed");
  }
}

async function handleCancelInput(bot, query) {
  try {
    const telegramId = String(query.from.id);
    clearState(telegramId);
    const cancelMsg = await t(telegramId, "general.cancelled");
    try {
      await bot.deleteMessage(query.message.chat.id, query.message.message_id);
    } catch (e) {
      await bot.sendMessage(telegramId, cancelMsg, { parse_mode: "HTML" });
    }
  } catch (error) {
    logger.error("DEPOSIT", `handleCancelInput error: ${error.message}`);
  }
}

async function handleCancelInvoice(bot, query) {
  try {
    const depositId = parseInt(query.data.split(":")[2]);
    const telegramId = String(query.from.id);
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const db = getDatabase();
    const invoice = await db.one(
      `SELECT * FROM deposits WHERE id = ? AND user_id = ? AND status = 'pending'`,
      [depositId, user.id],
    );

    if (!invoice) {
      const notFoundMsg = await t(telegramId, "deposit.invoice_not_found");
      return bot.answerCallbackQuery(query.id, notFoundMsg, true);
    }

    const cancelResult = await db.exec(
      `UPDATE deposits SET status = 'cancelled'
       WHERE id = ? AND user_id = ? AND status = 'pending'`,
      [depositId, user.id],
    );
    if (!cancelResult.changes) {
      const notFoundMsg = await t(telegramId, "deposit.invoice_not_found");
      return bot.answerCallbackQuery(query.id, notFoundMsg, true);
    }

    try {
      const cancelledMsg = await t(telegramId, "deposit.invoice_cancelled");
      await replaceMessage(bot, {
        chatId: query.message.chat.id,
        messageId: query.message.message_id,
        text: cancelledMsg,
        options: {
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: [] },
        },
      });
    } catch (e) {
      const cancelledShortMsg = await t(
        telegramId,
        "deposit.invoice_cancelled_short",
        {
          depositId: String(depositId),
        },
      );
      await bot.sendMessage(telegramId, cancelledShortMsg, {
        parse_mode: "HTML",
      });
    }

    const method =
      invoice.method === "binance_internal" ? "Binance" : "Vodafone";
    const amount =
      invoice.method === "vodafone"
        ? `${invoice.egp_amount} EGP`
        : `${invoice.amount} USDT`;

    const adminText =
      `❌ <b>${method} Invoice CANCELLED by user</b>\n\n` +
      `👤 User: @${user.username || telegramId} (ID: <code>${telegramId}</code>)\n` +
      `💰 Amount: ${amount}\n` +
      `🆔 ID: #${depositId}\n` +
      `🕦 At: ${new Date().toISOString()}`;

    try {
      await notifyAdmins(bot, adminText);
    } catch (e) {
      logger.error("DEPOSIT", "Could not send admin notification", e.message);
    }
  } catch (error) {
    logger.error("DEPOSIT", `handleCancelInvoice error: ${error.message}`);
  }
}

async function handleCallbackQuery(bot, query) {
  try {
    const chatId = query.message.chat.id;
    const telegramId = String(query.from.id);
    const data = query.data;

    if (data === "user:deposit_prompt") {
      await handleDepositPrompt(bot, query, telegramId);
    } else if (data === "deposit:binance_internal") {
      await handleBinanceInternal(bot, query, telegramId);
    } else if (data === "deposit:vodafone") {
      await handleVodafone(bot, query, telegramId);
    } else if (data === "deposit:cancel_input") {
      await handleCancelInput(bot, query);
    } else if (data.startsWith("deposit:cancel:")) {
      await handleCancelInvoice(bot, query);
    } else if (data.startsWith("deposit:paid:")) {
      await handleBinancePaid(bot, query);
    }

    if (
      !data.startsWith("deposit:cancel:") &&
      !data.startsWith("deposit:paid:") &&
      !data.startsWith("admin:cancel_deposit:") &&
      data !== "deposit:cancel_input"
    ) {
      bot.answerCallbackQuery(query.id);
    }
  } catch (error) {
    logger.error("DEPOSIT", `handleCallbackQuery error: ${error.message}`);
  }
}

function register(bot) {
  bot.on("callback_query", (query) => {
    const data = query.data;
    if (
      data === "user:deposit_prompt" ||
      data === "deposit:binance_internal" ||
      data === "deposit:vodafone" ||
      data === "deposit:cancel_input" ||
      data.startsWith("deposit:cancel:") ||
      data.startsWith("deposit:paid:") ||
      data.startsWith("admin:cancel_deposit:")
    ) {
      handleCallbackQuery(bot, query);
    }
  });
  bot.on("message", (msg) => {
    if (msg.text && !msg.text.startsWith("/")) {
      handleTextMessage(bot, msg);
    }
  });
}

module.exports = { register, handleDepositPrompt };

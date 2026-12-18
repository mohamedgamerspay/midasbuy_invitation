const userService = require("../../services/userService");
const referralService = require("../../services/referralService");
const { clearState, setState, getState, isAdmin } = require("../../bot/middleware");
const { t } = require("../../utils/i18n");
const {
  userReplyKeyboardFor,
  adminReplyKeyboardFor,
  applicationApprovalButtons,
} = require("../../utils/keyboards");
const {
  notifyAdmins,
} = require("../../utils/notifyAdmins");
const { APPROVED } = require("../../utils/constants");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const { clearTelegramUnreachable } = require("../../utils/telegramDelivery");
const { sendCustomEmojiMessage } = require("../../utils/customEmoji");
const entryApproval = require("../../services/entryApprovalService");
const customEmojiCatalog = require("../../utils/customEmojis.json");

const TELEGRAM_MESSAGE_LIMIT = 3500;

const firstRunLanguageMenu = {
  reply_markup: {
    inline_keyboard: [
      [
        { text: "English", callback_data: "start_lang:en" },
        { text: "العربية", callback_data: "start_lang:ar" },
      ],
      [{ text: "اردو", callback_data: "start_lang:ur" }],
    ],
  },
};

function parseStartPayload(text) {
  const parts = String(text || "").trim().split(/\s+/);
  if (parts.length < 2) return null;
  const code = parts[1].trim().toUpperCase();
  if (!code || code.length > 32) return null;
  return code;
}

async function createPendingUserAfterLanguage(bot, query, lang) {
  const validLangs = ["en", "ar", "ur"];
  if (!validLangs.includes(lang)) return;

  const telegramId = String(query.from.id);
  const state = getState(telegramId);
  const pendingCode = state?.data?.pendingReferralCode || null;

  let user = await userService.getUserById(telegramId);
  let referrerInfo = null;
  let autoApproved = false;

  if (!user) {
    user = await userService.createUser(
      telegramId,
      query.from.username || "Unknown",
      query.from.first_name || "",
      lang,
    );
    await userService.createApplication(telegramId);

    if (pendingCode) {
      const bind = await referralService.createPendingInvitationFromStart(
        user.id,
        pendingCode,
      );
      if (bind.ok) {
        referrerInfo = bind.inviter;
      } else {
        logger.info(
          "USER_START",
          `Invitation code ${pendingCode} rejected for ${telegramId}: ${bind.error}`,
        );
      }
    }

    clearState(telegramId);

    logger.info(
      "USER_START",
      `New user created after language choice: ${telegramId} (${lang})`,
    );

    // Entry approval OFF -> approve right away (same steps as the admin
    // Approve button). Any error falls back to the normal pending flow.
    if (!(await entryApproval.isEntryApprovalEnabled())) {
      try {
        user = await entryApproval.autoApproveNewUser(telegramId, bot);
        autoApproved = true;
      } catch (error) {
        logger.error(
          "USER_START",
          `Auto-approve failed for ${telegramId}, left pending: ${error.message}`,
        );
      }
    }

    let notificationText =
      (autoApproved
        ? `✨ <b>New User</b> (auto-approved — entry approval is OFF)\n`
        : `✨ <b>New Application</b>\n`) +
      `👤 @${query.from.username || "N/A"} (<code>${telegramId}</code>)\n` +
      `🌐 Language: <b>${lang}</b>\n`;
    if (referrerInfo) {
      notificationText +=
        `🎁 Used invitation of <b>${referrerInfo.full_name || referrerInfo.username || "N/A"}</b>` +
        ` (@${referrerInfo.username || "N/A"})` +
        ` code <code>${referrerInfo.referral_code}</code>\n`;
    }
    notificationText += `🕦 ${new Date().toISOString()}`;

    await notifyAdmins(
      bot,
      notificationText,
      autoApproved
        ? {}
        : { reply_markup: applicationApprovalButtons(telegramId).reply_markup },
    );
  } else if (user.language !== lang) {
    await userService.setLanguage(telegramId, lang);
  }

  if (autoApproved) {
    const approvedMsg = await t(telegramId, "application_approved");
    try {
      await bot.deleteMessage(query.message.chat.id, query.message.message_id);
    } catch {
      /* language menu may already be gone */
    }
    await bot.sendMessage(query.message.chat.id, approvedMsg, {
      parse_mode: "HTML",
      ...userReplyKeyboardFor(user || { language: lang, auto_uc_collect: 0 }),
    });
    return;
  }

  const welcomeMsg = await t(telegramId, "start.welcome_new");
  try {
    await replaceMessage(bot, {
      chatId: query.message.chat.id,
      messageId: query.message.message_id,
      text: welcomeMsg,
      options: { parse_mode: "HTML" },
    });
  } catch {
    await bot.sendMessage(query.message.chat.id, welcomeMsg, {
      parse_mode: "HTML",
    });
  }
}

function catalogDumpRows() {
  const rows = ["pro emoji | fallback emoji | custom emoji id"];
  for (const [key, value] of Object.entries(customEmojiCatalog || {})) {
    if (key.startsWith("_")) continue;
    const fallback = String(value?.fallback || key);
    const id = String(value?.id || "").trim();
    const pro = id
      ? `<tg-emoji emoji-id="${id}">${fallback}</tg-emoji>`
      : "-";
    const idCell = id ? `<code>${id}</code>` : "-";
    rows.push(`${pro} | ${fallback} | ${idCell}`);
  }
  return rows;
}

function chunkCatalogDump(rows) {
  const chunks = [];
  let current = "";
  for (const row of rows) {
    const next = current ? `${current}\n${row}` : row;
    if (next.length > TELEGRAM_MESSAGE_LIMIT && current) {
      chunks.push(current);
      current = row;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function register(bot) {
  bot.onText(/\/emojis(?:@\w+)?$/, async (msg) => {
    const telegramId = String(msg.from.id);
    if (!isAdmin(telegramId)) return;

    const chunks = chunkCatalogDump(catalogDumpRows());
    for (const chunk of chunks) {
      await bot.sendMessage(msg.chat.id, chunk, {
        parse_mode: "HTML",
        _skipCustomEmoji: true,
      });
    }
  });

  bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
    const telegramId = msg.from.id.toString();
    const payloadCode =
      parseStartPayload(msg.text) ||
      (match && match[1] ? String(match[1]).trim().toUpperCase() : null);

    logger.info("USER_START", `User ${telegramId} sent /start`);
    await clearTelegramUnreachable(telegramId);

    if (isAdmin(telegramId)) {
      const idStr = String(telegramId);
      let user = await userService.getUserById(idStr);

      if (!user) {
        user = await userService.createUser(
          idStr,
          msg.from.username || "admin",
          msg.from.first_name || "Admin",
        );
      } else {
        await referralService.ensureReferralCode(user.id);
      }

      if (user.approved !== APPROVED) {
        await userService.approveUser(idStr);
        logger.info("USER_START", `Auto-approved admin ${telegramId}`);
      }

      const welcome = await t(idStr, "start.approved_welcome", {
        name: msg.from.first_name || "Admin",
        telegramId,
        username: msg.from.username ? `@${msg.from.username}` : "-",
        balanceUsd: Number(user.balance_usd || 0).toFixed(2),
        balanceEgp: Number(user.balance_egp || 0).toFixed(2),
      });
      await sendCustomEmojiMessage(
        bot,
        msg.chat.id,
        welcome,
        {},
        {
          parse_mode: "HTML",
          ...adminReplyKeyboardFor(user),
        },
      );
      return;
    }

    let user = await userService.getUserById(telegramId);

    if (!user) {
      if (payloadCode) {
        setState(telegramId, "WAITING_START_LANGUAGE", {
          pendingReferralCode: payloadCode,
        });
      } else {
        clearState(telegramId);
      }
      bot.sendMessage(
        msg.chat.id,
        "Choose your language / اختر لغتك / اپنی زبان منتخب کریں",
        firstRunLanguageMenu,
      );
      return;
    }

    await referralService.ensureReferralCode(user.id);

    if (user.approved === 1) {
      clearState(telegramId);
      const message = await t(telegramId, "start.approved_welcome", {
        name: msg.from.first_name || "",
        telegramId,
        username: msg.from.username ? `@${msg.from.username}` : "-",
        balanceUsd: Number(user.balance_usd || 0).toFixed(2),
        balanceEgp: Number(user.balance_egp || 0).toFixed(2),
      });
      bot.sendMessage(msg.chat.id, message, {
        parse_mode: "HTML",
        ...userReplyKeyboardFor(user),
      });
      return;
    }

    if (user.approved === 0) {
      const pendingMsg = await t(telegramId, "start.already_pending");
      bot.sendMessage(msg.chat.id, pendingMsg, { parse_mode: "HTML" });
      return;
    }
  });

  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (!data.startsWith("start_lang:")) return;

    try {
      await createPendingUserAfterLanguage(bot, query, data.split(":")[1]);
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("USER_START", `start language error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });
}

module.exports = { register };

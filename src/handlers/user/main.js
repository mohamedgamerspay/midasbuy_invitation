const userService = require("../../services/userService");
const { getDatabase } = require("../../database/db");
const { t, tSync, setLanguageCache } = require("../../utils/i18n");
const {
  languageSelectionMenu,
  adminMainMenu,
  adminStatisticsMenu,
  userReplyKeyboardFor,
  adminReplyKeyboardFor,
  paymentMethodsMenu,
  adminUsersMenu,
  adminSettingsMenu,
} = require("../../utils/keyboards");
const { getState, clearState, isAdmin } = require("../../bot/middleware");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const { keyboardTextsMatch, normalizeButtonLabel } = require("../../utils/customEmoji");
const rateLimitService = require("../../services/rateLimitService");
const {
  buildAdminStatisticsOverview,
} = require("../../utils/adminStatisticsOverview");
const {
  getInfiniteAccess,
  formatInfiniteDisplay,
} = require("../../utils/infiniteAccess");

const AUTO_UC_OFF_EMOJI = {
  "❌": { id: "5855064567989673201", fallback: "❌" },
};

function remainingLinksLabel(user, userPkg) {
  const access = getInfiniteAccess(user);
  return formatInfiniteDisplay(access) || (userPkg ? userPkg.remaining_links || 0 : 0);
}

async function buildBalanceText(telegramId, user) {
  const balanceUsd = Number(user.balance_usd || 0).toFixed(2);
  const balanceEgp = Number(user.balance_egp || 0).toFixed(2);
  const collectedUc = String(user.uc_balance || 0);

  if (Number(user.is_vip || 0) === 1) {
    return t(telegramId, "account.balance_display_vip", {
      balanceUsd,
      balanceEgp,
      unpaidLinks: String(Number(user.vip_unpaid_links || 0)),
      paidLinks: String(Number(user.vip_paid_links || 0)),
      collectedUc,
    });
  }

  const db = getDatabase();
  const userPkg = await db.one(
    "SELECT remaining_links FROM user_packages WHERE user_id = ?",
    [user.id],
  );
  return t(telegramId, "account.balance_display", {
    balanceUsd,
    balanceEgp,
    remainingLinks: remainingLinksLabel(user, userPkg),
    collectedUc,
  });
}

async function handleBalance(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const balanceText = await buildBalanceText(telegramId, user);
    bot.sendMessage(msg.chat.id, balanceText, {
      parse_mode: "HTML",
    });
  } catch (error) {
    logger.error("USER_MAIN", `handleBalance error: ${error.message}`);
  }
}

async function handleLanguage(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const message = await t(telegramId, "select_language");
    bot.sendMessage(msg.chat.id, message, {
      parse_mode: "HTML",
      ...languageSelectionMenu(),
    });
  } catch (error) {
    logger.error("USER_MAIN", `handleLanguage error: ${error.message}`);
  }
}

async function handleLanguageChange(bot, chatId, telegramId, lang, query) {
  try {
    const validLangs = ["en", "ar", "ur"];
    if (!validLangs.includes(lang)) {
      return;
    }

    const tid = String(telegramId);

    const db = require("../../database/db").getDatabase();
    await db.exec("UPDATE users SET language = ? WHERE telegram_id = ?", [
      lang,
      tid,
    ]);

    setLanguageCache(tid, lang);

    const message = await t(tid, "language_changed");
    const user = await userService.getUserById(tid);
    bot.sendMessage(chatId, message, {
      parse_mode: "HTML",
      ...userReplyKeyboardFor(user || { language: lang, auto_uc_collect: 0 }),
    });
  } catch (error) {
    logger.error("USER_MAIN", `handleLanguageChange error: ${error.message}`);
  }
}

async function handleContact(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const { getDatabase } = require("../../database/db");
    const db = getDatabase();
    const adminUsername = await db.one(
      "SELECT value FROM settings WHERE [key] = 'contact_admin_username'",
    );
    const username = adminUsername?.value || "";

    const message = await t(telegramId, "account.contact_info");
    const keyboard = username && {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: await t(telegramId, "btn_message_admin"),
              url: `https://t.me/${username.replace("@", "")}`, "style": "primary"
            },
          ],
        ],
      },
    };
    bot.sendMessage(msg.chat.id, message, { parse_mode: "HTML", ...keyboard });
  } catch (error) {
    logger.error("USER_MAIN", `handleContact error: ${error.message}`);
  }
}

async function handlePackages(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const { handlePackagesMenu } = require("./package");
    await handlePackagesMenu(bot, msg.chat.id, telegramId);
  } catch (error) {
    logger.error("USER_MAIN", `handlePackages error: ${error.message}`);
  }
}

async function handleSpecialPackages(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const { showSpecialPackagesMenu } = require("./specialPackages");
    await showSpecialPackagesMenu(bot, msg.chat.id, telegramId);
  } catch (error) {
    logger.error("USER_MAIN", `handleSpecialPackages error: ${error.message}`);
  }
}

async function handleStatistics(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const { handleStatisticsOverview } = require("./stats");
    await handleStatisticsOverview(bot, msg.chat.id, telegramId);
  } catch (error) {
    logger.error("USER_MAIN", `handleStatistics error: ${error.message}`);
  }
}

async function handleDeposit(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const message = await t(telegramId, "deposit.choose_method");
    bot.sendMessage(msg.chat.id, message, {
      parse_mode: "HTML",
      ...paymentMethodsMenu(),
    });
  } catch (error) {
    logger.error("USER_MAIN", `handleDeposit error: ${error.message}`);
  }
}

async function handleReferral(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const { handleReferralMenu } = require("./referral");
    await handleReferralMenu(bot, msg.chat.id, telegramId);
  } catch (error) {
    logger.error("USER_MAIN", `handleReferral error: ${error.message}`);
  }
}

async function handleGearup(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const { handleGearupMenu } = require("./gearup");
    await handleGearupMenu(bot, msg.chat.id, telegramId);
  } catch (error) {
    logger.error("USER_MAIN", `handleGearup error: ${error.message}`);
  }
}

async function handleAutoUcToggle(bot, msg) {
  try {
    const telegramId = String(msg.from.id);
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    if (!isAdmin(telegramId)) {
      const toggleWait = rateLimitService.tryUcToggle(telegramId);
      if (!toggleWait.allowed) {
        const waitMsg = await t(telegramId, "uc.toggle_wait", {
          seconds: String(toggleWait.remainingSeconds),
        });
        bot.sendMessage(msg.chat.id, waitMsg, { parse_mode: "HTML" });
        return;
      }
    }

    const next = Number(user.auto_uc_collect) ? 0 : 1;
    const db = getDatabase();
    await db.exec("UPDATE users SET auto_uc_collect = ? WHERE id = ?", [
      next,
      user.id,
    ]);
    const updated = { ...user, auto_uc_collect: next };
    const message = await t(
      telegramId,
      next ? "uc.auto_on" : "uc.auto_off",
    );
    bot.sendMessage(msg.chat.id, message, {
      parse_mode: "HTML",
      ...(next ? {} : { _customEmojiMap: AUTO_UC_OFF_EMOJI }),
      ...(isAdmin(telegramId)
        ? adminReplyKeyboardFor(updated)
        : userReplyKeyboardFor(updated)),
    });
  } catch (error) {
    logger.error("USER_MAIN", `handleAutoUcToggle error: ${error.message}`);
  }
}

async function handleCallbackQuery(bot, query) {
  try {
    const chatId = query.message.chat.id;
    const telegramId = String(query.from.id);
    const data = query.data;

    if (data === "user:balance") {
      const user = await userService.getUserById(telegramId);
      if (!user) {
        bot.answerCallbackQuery(query.id);
        return;
      }
      const balanceText = await buildBalanceText(telegramId, user);
      bot.sendMessage(chatId, balanceText, {
        parse_mode: "HTML",
      });
    } else if (data === "user:language") {
      const message = await t(telegramId, "select_language");
      bot.sendMessage(chatId, message, {
        parse_mode: "HTML",
        ...languageSelectionMenu(),
      });
    } else if (data === "user:contact") {
      const { getDatabase } = require("../../database/db");
      const db = getDatabase();
      const adminUsername = await db.one(
        "SELECT value FROM settings WHERE [key] = 'contact_admin_username'",
      );
      const username = adminUsername?.value || "";

      const message = await t(telegramId, "account.contact_info");
      const keyboard = username && {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: await t(telegramId, "btn_message_admin"),
                url: `https://t.me/${username.replace("@", "")}`,
              },
            ],
          ],
        },
      };
      bot.sendMessage(chatId, message, { parse_mode: "HTML", ...keyboard });
    } else if (data.startsWith("lang:")) {
      const lang = data.split(":")[1];
      await handleLanguageChange(bot, chatId, telegramId, lang, query);
    } else if (data === "back:user_main") {
      const user = await userService.getUserById(telegramId);
      if (!user) {
        bot.answerCallbackQuery(query.id);
        return;
      }
      const lang = user.language || "en";
      const message = await t(telegramId, "welcome_message");
      bot.sendMessage(chatId, message, {
        parse_mode: "HTML",
        ...userReplyKeyboardFor(user),
      });
    } else if (data === "back:user_balance") {
      const user = await userService.getUserById(telegramId);
      if (!user) {
        bot.answerCallbackQuery(query.id);
        return;
      }
      const balanceText = await buildBalanceText(telegramId, user);
      await replaceMessage(bot, {
        chatId,
        messageId: query.message.message_id,
        text: balanceText,
        options: { parse_mode: "HTML" },
      });
    } else if (data === "noop") {
    }
  } catch (error) {
    logger.error("USER_MAIN", `handleCallbackQuery error: ${error.message}`);
  }
}

function register(bot) {
  bot.on("message", async (msg) => {
    if (!msg.text || msg.text.startsWith("/")) return;
    const telegramId = String(msg.from.id);

    if (isAdmin(telegramId)) {
      const adminState = getState(telegramId);
      if (adminState && adminState.step) return;
      clearState(telegramId);
      const adminLabel = normalizeButtonLabel(msg.text);
      if (adminLabel === "Queue") {
        const linkQueueService = require("../../services/linkQueueService");
        const { adminQueueMenu } = require("../../utils/keyboards");
        const queueData = await linkQueueService.getAdminQueueItems(1, 10);
        let message = `<b>Queue</b> (${queueData.total})\n`;
        message += `Page ${queueData.page}/${queueData.totalPages}\n\n`;
        if (!queueData.items.length) {
          message += "No pending or processing links.";
        } else {
          for (const item of queueData.items) {
            const name = item.username || item.telegram_id;
            message += `#${item.id} - <b>${name}</b> (<code>${item.telegram_id}</code>)\n`;
            message += `Status: <b>${item.status}</b>\n\n`;
          }
        }
        bot.sendMessage(msg.chat.id, message, {
          parse_mode: "HTML",
          ...adminQueueMenu(queueData.items, queueData.page, queueData.totalPages),
        });
        return;
      }
      if (adminLabel === "Fetch Queue") {
        const linkFetchQueueService = require("../../services/linkFetchQueueService");
        const { adminFetchQueueMenu } = require("../../utils/keyboards");
        const queueData = await linkFetchQueueService.getAdminQueueItems(1, 10);
        let message = `<b>Fetch Queue</b> (${queueData.total})\n`;
        message += `Page ${queueData.page}/${queueData.totalPages}\n\n`;
        if (!queueData.items.length) {
          message += "No pending, processing, or ready fetch jobs.";
        } else {
          for (const item of queueData.items) {
            const name = item.username || item.telegram_id;
            message += `#${item.id} - <b>${name}</b> (<code>${item.telegram_id}</code>)\n`;
            message += `Player ID: <code>${item.player_id}</code>\n`;
            message += `Status: <b>${item.status}</b>\n\n`;
          }
        }
        bot.sendMessage(msg.chat.id, message, {
          parse_mode: "HTML",
          ...adminFetchQueueMenu(
            queueData.items,
            queueData.page,
            queueData.totalPages,
          ),
        });
        return;
      }
      if (adminLabel === "Get Link") {
        const { promptPlayerId } = require("./playerIdLink");
        return await promptPlayerId(bot, msg.chat.id, telegramId);
      }
      if (adminLabel === "Users") {
        const analytics = await userService.getUsersAnalytics();
        bot.sendMessage(
          msg.chat.id,
          userService.formatUsersManagementMessage(analytics),
          {
            parse_mode: "HTML",
            ...adminUsersMenu(),
          },
        );
        return;
      }
      if (adminLabel === "Statistics") {
        const overview = await buildAdminStatisticsOverview();
        bot.sendMessage(msg.chat.id, overview, {
          parse_mode: "HTML",
          ...adminStatisticsMenu(),
        });
        return;
      }
      if (adminLabel === "GearUp") {
        const { showAdminMenu } = require("../admin/gearup");
        await showAdminMenu(bot, msg.chat.id);
        return;
      }
      if (adminLabel === "Settings") {
        bot.sendMessage(msg.chat.id, "⚙️ Settings:", adminSettingsMenu());
        return;
      }
    }

    const user = await userService.getUserById(telegramId);
    if (!user) return;

    if (user.approved !== 1) return;

    const activeState = getState(telegramId);
    if (activeState && activeState.step) return;

    const lang = user.language || "en";
    clearState(telegramId);

    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_balance"))) {
      return await handleBalance(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_packages"))) {
      return await handlePackages(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_special_packages"))) {
      return await handleSpecialPackages(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_deposit"))) {
      return await handleDeposit(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_statistics"))) {
      return await handleStatistics(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_language"))) {
      return await handleLanguage(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_contact"))) {
      return await handleContact(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_referral"))) {
      return await handleReferral(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_gearup"))) {
      return await handleGearup(bot, msg);
    }
    if (keyboardTextsMatch(msg.text, tSync(lang, "btn_player_id"))) {
      const { promptPlayerId } = require("./playerIdLink");
      return await promptPlayerId(bot, msg.chat.id, telegramId);
    }
    if (
      keyboardTextsMatch(msg.text, tSync(lang, "btn_auto_uc_on")) ||
      keyboardTextsMatch(msg.text, tSync(lang, "btn_auto_uc_off"))
    ) {
      return await handleAutoUcToggle(bot, msg);
    }
  });

  bot.on("callback_query", (query) => {
    const data = query.data;
    if (
      data === "user:balance" ||
      data === "user:language" ||
      data === "user:packages" ||
      data === "user:contact" ||
      data.startsWith("lang:") ||
      data === "back:user_main" ||
      data === "back:user_balance" ||
      data === "noop"
    ) {
      handleCallbackQuery(bot, query);
    }
  });
}

module.exports = { register };

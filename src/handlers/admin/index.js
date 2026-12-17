const usersHandler = require("./users");
const broadcastHandler = require("./broadcast");
const settingsHandler = require("./settings");
const freeTrialHandler = require("./freeTrial");
const monitoringHandler = require("./monitoring");
const {
  loadPoolDashboard,
  buildPoolStatusMessage,
  buildPoolKeyboard,
} = monitoringHandler;
const {
  adminMainMenu,
  adminStatisticsMenu,
  adminUsersMenu,
  adminSettingsMenu,
  adminPaginatedUsersList,
  backButton,
  USERS_PER_PAGE,
  adminViewUserPanel,
  adminQueueMenu,
  adminQueueCancelConfirm,
  adminFetchQueueMenu,
  adminFetchQueueCancelConfirm,
} = require("../../utils/keyboards");
const {
  isAdmin,
  getState,
  setState,
  clearState,
} = require("../../bot/middleware");
const { getDatabase } = require("../../database/db");
const userService = require("../../services/userService");
const browserPoolService = require("../../services/browserPoolService");
const linkQueueService = require("../../services/linkQueueService");
const linkFetchQueueService = require("../../services/linkFetchQueueService");
const { formatQueueReport } = require("../../utils/formatter");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const {
  buildAdminStatisticsOverview,
} = require("../../utils/adminStatisticsOverview");
const {
  getInfiniteAccess,
  formatInfiniteDisplay,
} = require("../../utils/infiniteAccess");

function replaceQueryMessage(bot, query, text, options = {}) {
  return replaceMessage(bot, {
    chatId: query.message?.chat?.id || query.from.id,
    messageId: query.message.message_id,
    text,
    options,
  });
}

function formatAdminQueueMessage(queueData) {
  let message = `<b>Queue</b> (${queueData.total})\n`;
  message += `Page ${queueData.page}/${queueData.totalPages}\n\n`;
  if (!queueData.items || queueData.items.length === 0) {
    message += "No pending or processing links.";
    return message;
  }

  for (const item of queueData.items) {
    const name = item.username || item.telegram_id;
    message += `#${item.id} - <b>${name}</b> (<code>${item.telegram_id}</code>)\n`;
    message += `Status: <b>${item.status}</b>\n\n`;
  }
  return message;
}

function formatAdminFetchQueueMessage(queueData) {
  let message = `<b>Fetch Queue</b> (${queueData.total})\n`;
  message += `Page ${queueData.page}/${queueData.totalPages}\n\n`;
  if (!queueData.items || queueData.items.length === 0) {
    message += "No pending, processing, or ready fetch jobs.";
    return message;
  }

  for (const item of queueData.items) {
    const name = item.username || item.telegram_id;
    message += `#${item.id} - <b>${name}</b> (<code>${item.telegram_id}</code>)\n`;
    message += `Player ID: <code>${item.player_id}</code>\n`;
    message += `Status: <b>${item.status}</b>\n\n`;
  }
  return message;
}

function formatVisitDistributionSuffix(entry, isLimit) {
  const parts = [];
  if (isLimit) parts.push("awaiting recycle");
  if ((entry.busy || 0) > 0) parts.push(`${entry.busy} is busy`);
  const activeNow = (entry.open || 0) - (entry.busy || 0);
  if (activeNow > 0) parts.push(`${activeNow} active now`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function formatVisitDistributionSuffix(entry, isLimit) {
  const parts = [];
  if (isLimit) parts.push("awaiting recycle");
  if ((entry.busy || 0) > 0) parts.push(`${entry.busy} is busy`);
  const activeNow = (entry.open || 0) - (entry.busy || 0);
  if (activeNow > 0) parts.push(`${activeNow} active now`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

async function register(bot) {
  // ===== Generic admin cancel input handler =====
  bot.on("callback_query", async (query) => {
    if (query.data !== "admin:cancel_input") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      clearState(query.from.id);
      try {
        await bot.deleteMessage(
          query.message.chat.id,
          query.message.message_id,
        );
      } catch (e) {
        await bot.sendMessage(query.from.id, "↩️ Input cancelled.");
      }
      await bot.answerCallbackQuery(query.id, "↩️ Cancelled");
    } catch (error) {
      logger.error("ADMIN_INDEX", `Cancel input error: ${error.message}`);
    }
  });
  // ===== Admin Main Menu Navigation =====
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (
      data !== "admin:users" &&
      data !== "admin:settings" &&
      data !== "admin:statistics"
    )
      return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    if (data === "admin:users") {
      const analytics = await userService.getUsersAnalytics();
      await replaceQueryMessage(
        bot,
        query,
        userService.formatUsersManagementMessage(analytics),
        {
          parse_mode: "HTML",
          ...adminUsersMenu(),
        },
      );
    } else if (data === "admin:settings") {
      await replaceQueryMessage(bot, query, "⚙️ Settings:", {
        ...adminSettingsMenu(),
      });
    } else if (data === "admin:statistics") {
      const overview = await buildAdminStatisticsOverview();
      await replaceQueryMessage(bot, query, overview, {
        parse_mode: "HTML",
        ...adminStatisticsMenu(),
      });
    }
    bot.answerCallbackQuery(query.id);
  });

  // ===== Admin Back Navigation =====
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (
      data !== "back:main" &&
      data !== "back:users" &&
      data !== "back:settings" &&
      data !== "back:stats_admin"
    )
      return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    if (data === "back:main") {
      await replaceQueryMessage(bot, query, "Admin Panel", {
        ...adminMainMenu(),
      });
    } else if (data === "back:users") {
      const analytics = await userService.getUsersAnalytics();
      await replaceQueryMessage(
        bot,
        query,
        userService.formatUsersManagementMessage(analytics),
        {
          parse_mode: "HTML",
          ...adminUsersMenu(),
        },
      );
    } else if (data === "back:settings") {
      await replaceQueryMessage(bot, query, "⚙️ Settings:", {
        ...adminSettingsMenu(),
      });
    } else if (data === "back:stats_admin") {
      const overview = await buildAdminStatisticsOverview();
      await replaceQueryMessage(bot, query, overview, {
        parse_mode: "HTML",
        ...adminStatisticsMenu(),
      });
    }
    bot.answerCallbackQuery(query.id);
  });

  // ===== Admin Statistics Handlers =====
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (!data.startsWith("stats_admin:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      if (data === "stats_admin:links_purchases_txt") {
        const db = getDatabase();
        const purchases = await db.all(
          "SELECT up.*, u.telegram_id, u.username FROM user_packages up JOIN users u ON up.user_id = u.id ORDER BY up.purchased_at DESC",
        );
        const linkUsages = await db.all(
          "SELECT lu.*, u.telegram_id, u.username FROM link_usage lu JOIN users u ON lu.user_id = u.id ORDER BY lu.created_at DESC",
        );

        let content = "LINKS & PURCHASES REPORT\n";
        content += "=".repeat(80) + "\n\n";
        content +=
          "Generated: " +
          new Date().toISOString().replace("T", " ").replace("Z", "") +
          "\n\n";

        content += "PURCHASE RECORDS\n";
        content += "-".repeat(60) + "\n";
        for (const p of purchases) {
          content += `#${p.id} | User: @${p.username || p.telegram_id} | Links: ${p.links_count} | Remaining: ${p.remaining_links} | Date: ${p.purchased_at || "N/A"}\n`;
        }

        content += "\nLINK USAGE RECORDS\n";
        content += "-".repeat(60) + "\n";
        for (const lu of linkUsages) {
          const linkTruncated =
            lu.link.length > 40 ? lu.link.substring(0, 40) + "..." : lu.link;
          content += `#${lu.id} | User: @${lu.username || lu.telegram_id} | Link: ${linkTruncated} | Status: ${lu.status} | Date: ${lu.created_at || "N/A"}\n`;
        }

        const buffer = Buffer.from(content, "utf8");
        await bot.sendDocument(
          query.from.id,
          buffer,
          {
            caption: "📄 Links & Purchases Report",
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [{ text: "⬅️ Back", callback_data: "back:stats_admin" }],
              ],
            },
          },
          { filename: "links_purchases.txt", contentType: "text/plain" },
        );
      } else if (data === "stats_admin:deposits_txt") {
        const db = getDatabase();
        const deposits = await db.all(
          "SELECT d.*, u.telegram_id, u.username FROM deposits d JOIN users u ON d.user_id = u.id ORDER BY d.created_at DESC",
        );

        let content = "ALL DEPOSITS REPORT\n";
        content += "=".repeat(80) + "\n\n";
        content +=
          "Generated: " +
          new Date().toISOString().replace("T", " ").replace("Z", "") +
          "\n\n";

        let totalUsd = 0;
        let totalEgp = 0;
        for (const d of deposits) {
          if (d.currency === "egp" && d.status === "paid")
            totalEgp += d.egp_amount || d.amount;
          else if (d.status === "paid") totalUsd += d.amount;
        }
        content += `Total USD Deposited: $${totalUsd.toFixed(2)}\n`;
        content += `Total EGP Deposited: ${totalEgp.toFixed(2)} EGP\n`;
        content += `Total Deposits: ${deposits.length}\n`;
        content += "-".repeat(60) + "\n\n";

        for (const d of deposits) {
          const currencyLabel = (d.currency || "usd").toUpperCase();
          const amountDisplay =
            d.currency === "egp"
              ? `${(d.egp_amount || d.amount).toFixed(2)} EGP`
              : `$${d.amount.toFixed(2)}`;
          const statusIcon =
            d.status === "paid" ? "✅" : d.status === "cancelled" ? "❌" : "🕦";
          content += `#${d.id} | @${d.username || d.telegram_id} | ${d.method} | ${amountDisplay} ${currencyLabel} | ${statusIcon} ${d.status} | TX: ${d.tx_id || "N/A"} | ${d.created_at}\n`;
        }

        const buffer = Buffer.from(content, "utf8");
        await bot.sendDocument(
          query.from.id,
          buffer,
          {
            caption: "📄 All Deposits Report",
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [{ text: "⬅️ Back", callback_data: "back:stats_admin" }],
              ],
            },
          },
          { filename: "deposits_all.txt", contentType: "text/plain" },
        );
      } else if (data === "stats_admin:pool_status") {
        await bot.answerCallbackQuery(query.id);
        const { poolStatus, queueStatus, maintenanceOn } =
          await loadPoolDashboard({ force: true });
        const message = buildPoolStatusMessage(
          poolStatus,
          queueStatus,
          maintenanceOn,
        );

        try {
          await replaceQueryMessage(bot, query, message, {
            parse_mode: "HTML",
            reply_markup: buildPoolKeyboard(maintenanceOn, {
              backCallback: "back:stats_admin",
              refreshCallback: "stats_admin:pool_status",
            }),
          });
        } catch (editError) {
          if (!editError.message?.includes("message is not modified")) {
            throw editError;
          }
        }
        return;
      }

      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_INDEX", `Statistics error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  // ===== Paginated User List (View User) =====
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (!data.startsWith("users:view:page:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const page = parseInt(data.split(":").pop());
      const db = getDatabase();
      const allUsers = await db.all(
        "SELECT * FROM users ORDER BY created_at DESC",
      );
      const totalUsers = allUsers.length;
      const totalPages = Math.ceil(totalUsers / USERS_PER_PAGE);
      const startIdx = (page - 1) * USERS_PER_PAGE;
      const endIdx = Math.min(startIdx + USERS_PER_PAGE, totalUsers);
      const pageUsers = allUsers.slice(startIdx, endIdx);

      let message = `👥 <b>Users</b> (Page ${page}/${totalPages})\n\n`;
      for (const u of pageUsers) {
        const status = u.approved === 1 ? "✅" : u.approved === 2 ? "🛑" : "🕦";
        message += `${status} <b>@${u.username || u.telegram_id}</b> — 🇺🇸 $${(u.balance_usd || 0).toFixed(2)} / 🇪🇬 ${(u.balance_egp || 0).toFixed(2)}\n`;
      }

      await replaceQueryMessage(bot, query, message, {
        parse_mode: "HTML",
        ...adminPaginatedUsersList(pageUsers, page, totalPages),
      });
    } catch (error) {
      logger.error("ADMIN_INDEX", `Paginated users error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error loading users", true);
    }
  });

  // ===== View Single User Detail =====
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (!data.startsWith("users:view:") || data.startsWith("users:view:page:"))
      return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = data.split(":")[2];
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);

      if (!user) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      const userPackage = await db.one(
        "SELECT * FROM user_packages WHERE user_id = ?",
        [user.id],
      );
      const depositCount = await db.one(
        "SELECT COUNT(*) as count FROM deposits WHERE user_id = ?",
        [user.id],
      );
      const totalUsdDeposits = await db.one(
        "SELECT COALESCE(SUM(amount), 0) as total FROM deposits WHERE user_id = ? AND currency = 'usd' AND status = 'paid'",
        [user.id],
      );
      const totalEgpDeposits = await db.one(
        "SELECT COALESCE(SUM(egp_amount), 0) as total FROM deposits WHERE user_id = ? AND currency = 'egp' AND status = 'paid'",
        [user.id],
      );

      let detailMsg = `👀 <b>User Detail</b>\n\n`;
      detailMsg += `👤 Name: ${user.full_name || "N/A"}\n`;
      detailMsg += `📎 Username: @${user.username || "N/A"}\n`;
      detailMsg += `🆔 Telegram ID: <code>${user.telegram_id}</code>\n`;
      detailMsg += `🆔 DB ID: ${user.id}\n`;
      detailMsg += `📊 Status: ${user.approved === 1 ? "✅ Approved" : user.approved === 2 ? "🛑 Blocked" : "🕦 Pending"}\n`;
      detailMsg += `🇺🇸 USD: $${(user.balance_usd || 0).toFixed(2)}\n`;
      detailMsg += `🇪🇬 EGP: ${(user.balance_egp || 0).toFixed(2)}\n`;
      detailMsg += `📦 Total Links: ${userPackage?.links_count || 0}\n`;
      detailMsg += `✅ Used Links: ${userPackage ? userPackage.links_count - userPackage.remaining_links : 0}\n`;
      const access = getInfiniteAccess(user);
      detailMsg += `🔗 Remaining Links: ${
        formatInfiniteDisplay(access) || userPackage?.remaining_links || 0
      }\n`;
      detailMsg += `⭐ VIP: ${access.vip ? "Yes" : "No"}\n`;
      detailMsg += `💳 VIP Unpaid Links: ${Number(user.vip_unpaid_links || 0)}\n`;
      detailMsg += `✅ VIP Paid Links: ${Number(user.vip_paid_links || 0)}\n`;
      detailMsg += `💵 Deposits: ${depositCount?.count || 0} (${totalUsdDeposits?.total || 0} USD, ${totalEgpDeposits?.total || 0} EGP)\n`;
      detailMsg += `🕦 Joined: ${user.created_at}`;

      await replaceQueryMessage(bot, query, detailMsg, {
        parse_mode: "HTML",
        ...adminViewUserPanel(user.id),
      });
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_INDEX", `View user detail error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  // ===== Back from user detail to paginated user list =====
  bot.on("callback_query", async (query) => {
    if (query.data !== "users:view_prompt_back") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const db = getDatabase();
      const allUsers = await db.all(
        "SELECT * FROM users ORDER BY created_at DESC",
      );
      const totalPages = Math.ceil(allUsers.length / USERS_PER_PAGE);
      const pageUsers = allUsers.slice(0, USERS_PER_PAGE);

      let message = `👥 <b>Users</b> (Page 1/${totalPages})\n\n`;
      for (const u of pageUsers) {
        const status = u.approved === 1 ? "✅" : u.approved === 2 ? "🛑" : "🕦";
        message += `${status} <b>@${u.username || u.telegram_id}</b> — 🇺🇸 $${(u.balance_usd || 0).toFixed(2)} / 🇪🇬 ${(u.balance_egp || 0).toFixed(2)}\n`;
      }

      await replaceQueryMessage(bot, query, message, {
        parse_mode: "HTML",
        ...adminPaginatedUsersList(pageUsers, 1, totalPages),
      });
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_INDEX", `Back to users list error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  // ===== Admin Queue Menu =====
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (
      !data.startsWith("admin:queue:") &&
      !data.startsWith("admin:queue_cancel:") &&
      !data.startsWith("admin:queue_cancel_confirm:") &&
      data !== "admin:queue_close"
    )
      return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      if (data === "admin:queue_close") {
        try {
          await bot.deleteMessage(query.message.chat.id, query.message.message_id);
        } catch {
          await replaceQueryMessage(bot, query, "Queue menu closed.");
        }
        return bot.answerCallbackQuery(query.id);
      }

      if (data.startsWith("admin:queue:noop:")) {
        return bot.answerCallbackQuery(query.id);
      }

      if (data.startsWith("admin:queue_cancel_confirm:")) {
        const [, , queueIdRaw, mode, pageRaw] = data.split(":");
        const queueId = parseInt(queueIdRaw, 10);
        const page = parseInt(pageRaw, 10) || 1;
        const result = await browserPoolService.cancelLinkByAdmin(
          queueId,
          mode === "deduct" ? "deduct" : "cancel",
          query.from.id,
        );
        if (!result.success) {
          await bot.answerCallbackQuery(
            query.id,
            `Cannot cancel: ${result.reason || "unknown"}`,
            true,
          );
          return;
        }
        await bot.answerCallbackQuery(query.id, "Link cancelled");
        const queueData = await linkQueueService.getAdminQueueItems(page, 10);
        const message = formatAdminQueueMessage(queueData);
        await replaceQueryMessage(bot, query, message, {
          parse_mode: "HTML",
          ...adminQueueMenu(queueData.items, queueData.page, queueData.totalPages),
        });
        return;
      }

      if (data.startsWith("admin:queue_cancel:")) {
        const [, , queueIdRaw, pageRaw] = data.split(":");
        const queueId = parseInt(queueIdRaw, 10);
        const page = parseInt(pageRaw, 10) || 1;
        await replaceQueryMessage(
          bot,
          query,
          `Cancel link <b>#${queueId}</b>?\n\nDeduct reduces one link credit. Cancel only stops the link without refunding or deducting.`, {
            parse_mode: "HTML",
            ...adminQueueCancelConfirm(queueId, page),
          },
        );
        return bot.answerCallbackQuery(query.id);
      }

      const page = parseInt(data.split(":")[2], 10) || 1;
      const queueData = await linkQueueService.getAdminQueueItems(page, 10);
      const message = formatAdminQueueMessage(queueData);
      await replaceQueryMessage(bot, query, message, {
        parse_mode: "HTML",
        ...adminQueueMenu(queueData.items, queueData.page, queueData.totalPages),
      });
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_INDEX", `Admin queue menu error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error loading queue", true);
    }
  });

  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (
      !data.startsWith("admin:fetch_queue:") &&
      !data.startsWith("admin:fetch_queue_cancel:") &&
      !data.startsWith("admin:fetch_queue_cancel_confirm:") &&
      data !== "admin:fetch_queue_close"
    )
      return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      if (data === "admin:fetch_queue_close") {
        try {
          await bot.deleteMessage(
            query.message.chat.id,
            query.message.message_id,
          );
        } catch {
          await replaceQueryMessage(bot, query, "Fetch queue menu closed.");
        }
        return bot.answerCallbackQuery(query.id);
      }

      if (data.startsWith("admin:fetch_queue:noop:")) {
        return bot.answerCallbackQuery(query.id);
      }

      if (data.startsWith("admin:fetch_queue_cancel_confirm:")) {
        const [, , fetchIdRaw, pageRaw] = data.split(":");
        const fetchId = parseInt(fetchIdRaw, 10);
        const page = parseInt(pageRaw, 10) || 1;
        const result = await linkFetchQueueService.cancelByAdmin(
          fetchId,
          query.from.id,
        );
        if (!result.success) {
          await bot.answerCallbackQuery(
            query.id,
            `Cannot cancel: ${result.reason || "unknown"}`,
            true,
          );
          return;
        }
        await bot.answerCallbackQuery(query.id, "Fetch job cancelled");
        const queueData = await linkFetchQueueService.getAdminQueueItems(
          page,
          10,
        );
        const message = formatAdminFetchQueueMessage(queueData);
        await replaceQueryMessage(bot, query, message, {
          parse_mode: "HTML",
          ...adminFetchQueueMenu(
            queueData.items,
            queueData.page,
            queueData.totalPages,
          ),
        });
        return;
      }

      if (data.startsWith("admin:fetch_queue_cancel:")) {
        const [, , fetchIdRaw, pageRaw] = data.split(":");
        const fetchId = parseInt(fetchIdRaw, 10);
        const page = parseInt(pageRaw, 10) || 1;
        await replaceQueryMessage(
          bot,
          query,
          `Cancel fetch job <b>#${fetchId}</b>?`,
          {
            parse_mode: "HTML",
            ...adminFetchQueueCancelConfirm(fetchId, page),
          },
        );
        return bot.answerCallbackQuery(query.id);
      }

      const page = parseInt(data.split(":")[2], 10) || 1;
      const queueData = await linkFetchQueueService.getAdminQueueItems(page, 10);
      const message = formatAdminFetchQueueMessage(queueData);
      await replaceQueryMessage(bot, query, message, {
        parse_mode: "HTML",
        ...adminFetchQueueMenu(
          queueData.items,
          queueData.page,
          queueData.totalPages,
        ),
      });
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_INDEX",
        `Admin fetch queue menu error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error loading fetch queue", true);
    }
  });

  // ===== Register sub-handlers =====
  usersHandler.register(bot);
  broadcastHandler.register(bot);
  settingsHandler.register(bot);
  freeTrialHandler.register(bot);
  monitoringHandler.register(bot);
  require("./gearup").register(bot);
  require("./specialPackages").register(bot);

  logger.info("ADMIN_HANDLERS", "All admin handlers registered");
}

module.exports = { register };

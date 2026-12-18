const settingsService = require("../../services/settingsService");
const {
  getState,
  setState,
  clearState,
  isAdmin,
} = require("../../bot/middleware");
const {
  adminSettingsMenu,
  adminPaymentSettingsMenu,
  adminPaymentMethodsMenu,
  adminAPICredentialsMenu,
  adminPackagesMenuWithList,
  adminPackageEditKeepSameKeyboard,
  backButton,
  cancelKeyboard,
} = require("../../utils/keyboards");
const { getInputExample } = require("../../utils/inputExamples");
const logger = require("../../utils/logger");
const { getDatabase } = require("../../database/db");
const { replaceMessage } = require("../../utils/telegramMessages");

function replaceQueryMessage(bot, query, text, options = {}) {
  return replaceMessage(bot, {
    chatId: query.from.id,
    messageId: query.message.message_id,
    text,
    options,
  });
}

async function showEntryApproval(bot, query) {
  const entryApproval = require("../../services/entryApprovalService");
  const enabled = await entryApproval.isEntryApprovalEnabled();
  const pending = await entryApproval.countPendingApplications();
  const text =
    `🚪 <b>Entry Approval</b>\n\n` +
    `Status: <b>${enabled ? "ON ✅" : "OFF ⛔"}</b>\n\n` +
    (enabled
      ? `New users wait until an admin approves them.`
      : `New users get in right away (auto-approved). You still get a notice for each one.`) +
    (pending !== null ? `\n\n⏳ Pending applications: <b>${pending}</b>` : "") +
    (!enabled && pending
      ? `\nUsers who were already waiting are not changed. Approve them from Applications.`
      : "");
  await replaceQueryMessage(bot, query, text, {
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          enabled
            ? { text: "⛔ Turn OFF (auto-approve)", callback_data: "settings:entry_approval:off" }
            : { text: "✅ Turn ON (admin approves)", callback_data: "settings:entry_approval:on" },
        ],
        [{ text: "⬅️ Back", callback_data: "back:settings" }],
      ],
    },
  });
}

function register(bot) {
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (
      data !== "settings:entry_approval" &&
      data !== "settings:entry_approval:on" &&
      data !== "settings:entry_approval:off"
    )
      return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      if (data !== "settings:entry_approval") {
        const entryApproval = require("../../services/entryApprovalService");
        const turnOn = data.endsWith(":on");
        await entryApproval.setEntryApprovalEnabled(turnOn);
        logger.info(
          "ADMIN_SETTINGS",
          `Entry approval turned ${turnOn ? "ON" : "OFF"} by ${query.from.id}`,
        );
        bot
          .answerCallbackQuery(query.id, {
            text: turnOn ? "Entry approval ON" : "Entry approval OFF",
          })
          .catch(() => {});
      }
      await showEntryApproval(bot, query);
    } catch (error) {
      logger.error("ADMIN_SETTINGS", `Entry approval error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error updating entry approval", true).catch(() => {});
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:payment") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      await replaceQueryMessage(bot, query, "💵 Payment Settings:", {
        ...adminPaymentSettingsMenu(),
      });
    } catch (error) {
      logger.error(
        "ADMIN_SETTINGS",
        `Payment settings error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error loading payment settings", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:payment_methods") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const settings = await settingsService.getPaymentMethods();
      await replaceQueryMessage(bot, query, "🆔 Payment Methods & Addresses:", {
        ...adminPaymentMethodsMenu(settings),
      });
    } catch (error) {
      logger.error("ADMIN_SETTINGS", `Payment methods error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error loading payment methods", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:api_credentials") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const credentials = await settingsService.getPaymentAPICredentials();
      await replaceQueryMessage(bot, query, "🔐 API Credentials (for payment verification):", {
        ...adminAPICredentialsMenu(credentials),
      });
    } catch (error) {
      logger.error("ADMIN_SETTINGS", `API credentials error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error loading API credentials", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("settings:edit:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const key = query.data.split(":")[2];
    setState(query.from.id, "WAITING_SETTING_VALUE", { key });
    const promptMsg = `Send new value for ${key}:\n\n🔤 Example: ${getInputExample("setting_value")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state && state.step === "WAITING_SETTING_VALUE") {
      try {
        const key = state.data.key;
        const value = msg.text.trim();

        await settingsService.setSetting(key, value);
        bot.sendMessage(
          msg.from.id,
          `✅ Setting <code>${key}</code> updated!`,
          { parse_mode: "HTML", ...adminSettingsMenu() },
        );
        clearState(msg.from.id);
      } catch (error) {
        logger.error("ADMIN_SETTINGS", `Set setting error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error updating setting");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:set_contact_admin") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const db = getDatabase();
      const current = await db.one(
        "SELECT value FROM settings WHERE [key] = 'contact_admin_username'",
      );
      const currentUsername = current?.value || "Not set";
      setState(query.from.id, "WAITING_CONTACT_ADMIN_USERNAME");
      const promptMsg = `📞 Current admin username: ${currentUsername}\n\nSend the Telegram username (e.g. @admin_name) for the Contact Admin button:\n\n🔤 Example: @my_admin`;
      bot.sendMessage(
        query.from.id,
        promptMsg,
        cancelKeyboard("en", "admin:cancel_input"),
      );
    } catch (error) {
      logger.error(
        "ADMIN_SETTINGS",
        `Set contact admin error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state && state.step === "WAITING_CONTACT_ADMIN_USERNAME") {
      try {
        let username = msg.text.trim();
        if (username.startsWith("@")) {
          username = username.substring(1);
        }

        await settingsService.setSetting("contact_admin_username", username);
        bot.sendMessage(
          msg.from.id,
          `✅ Contact admin username set to: <code>@${username}</code>`,
          { parse_mode: "HTML", ...adminSettingsMenu() },
        );
        clearState(msg.from.id);
      } catch (error) {
        logger.error(
          "ADMIN_SETTINGS",
          `Set contact admin username error: ${error.message}`,
        );
        bot.sendMessage(
          msg.from.id,
          "❌ Error updating contact admin username",
        );
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:set_price_per_link_egp") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const currentPrice = await settingsService.getSetting("price_per_link_egp") || "50";
    setState(query.from.id, "WAITING_PRICE_PER_LINK_EGP");
    const promptMsg = `🇪🇬 Current price per link: ${currentPrice} EGP\n\nEnter new price per link in EGP (numbers only):\n\n🔤 Example: ${getInputExample("exchange_rate")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state && state.step === "WAITING_PRICE_PER_LINK_EGP") {
      try {
        const price = parseFloat(msg.text.trim());
        if (isNaN(price) || price <= 0) {
          bot.sendMessage(msg.from.id, "❌ Invalid price. Must be a positive number.");
          return;
        }

        await settingsService.setSetting("price_per_link_egp", price.toString());
        const pricePerLinkUsd = parseFloat(await settingsService.getSetting("price_per_link_usd") || "1");
        const updatedPkgs = await settingsService.recalculateAllPackagePrices(pricePerLinkUsd, price);
        bot.sendMessage(
          msg.from.id,
          `✅ Price per link updated: ${price} EGP\n📦 ${updatedPkgs.length} package prices recalculated`,
          { parse_mode: "HTML", ...adminSettingsMenu() },
        );
        clearState(msg.from.id);
      } catch (error) {
        logger.error("ADMIN_SETTINGS", `Set price per link EGP error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error updating price per link");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "back:payment_settings") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      await replaceQueryMessage(bot, query, "💵 Payment Settings:", {
        ...adminPaymentSettingsMenu(),
      });
    } catch (error) {
      logger.error("ADMIN_SETTINGS", `Back error: ${error.message}`);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:packages") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const packages = await settingsService.getPackages();
      await replaceQueryMessage(bot, query, "📦 Manage Packages:", {
        ...adminPackagesMenuWithList(packages),
      });
    } catch (error) {
      logger.error("ADMIN_SETTINGS", `Packages error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error loading packages", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:pkg_add_prompt") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    setState(query.from.id, "WAITING_PACKAGE_LINKS", { mode: "add" });
    const promptMsg = `Step 1/2 — Send the number of PAID links:\n\n🔤 Example: ${getInputExample("package_links_count")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "settings:set_price_per_link") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const currentPrice = await settingsService.getSetting("price_per_link_usd") || "1";
    setState(query.from.id, "WAITING_PRICE_PER_LINK");
    const promptMsg = `🇺🇸 Current price per link: $${currentPrice} USD\n\nEnter new price per link in USD (numbers only):\n\n🔤 Example: ${getInputExample("exchange_rate")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state && state.step === "WAITING_PRICE_PER_LINK") {
      try {
        const price = parseFloat(msg.text.trim());
        if (isNaN(price) || price <= 0) {
          bot.sendMessage(msg.from.id, "❌ Invalid price. Must be a positive number.");
          return;
        }

        await settingsService.setSetting("price_per_link_usd", price.toString());
        const pricePerLinkEgp = parseFloat(await settingsService.getSetting("price_per_link_egp") || "50");
        const updatedPkgs = await settingsService.recalculateAllPackagePrices(price, pricePerLinkEgp);
        bot.sendMessage(
          msg.from.id,
          `✅ Price per link updated: $${price} USD\n📦 ${updatedPkgs.length} package prices recalculated`,
          { parse_mode: "HTML", ...adminSettingsMenu() },
        );
        clearState(msg.from.id);
      } catch (error) {
        logger.error("ADMIN_SETTINGS", `Set price per link error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error updating price per link");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (!state) return;
    const step = state.step;

    if (step === "WAITING_PACKAGE_LINKS") {
      try {
        const linksCount = parseInt(msg.text.trim());
        if (isNaN(linksCount) || linksCount <= 0) {
          bot.sendMessage(
            msg.from.id,
            "❌ Invalid links count. Must be a positive number.",
          );
          return;
        }

        setState(msg.from.id, "WAITING_PACKAGE_FREE_LINKS", {
          ...state.data,
          linksCount,
        });

        if (state.data.mode === "add") {
          const promptMsg = `Step 2/2 — Send the number of FREE (trial) links included (0 for none):\n\n🔤 Example: ${getInputExample("package_links_count")}`;
          bot.sendMessage(
            msg.from.id,
            promptMsg,
            cancelKeyboard("en", "admin:cancel_input"),
          );
        } else {
          const currentPkg = await getDatabase().one(
            "SELECT free_links FROM packages WHERE id = ?",
            [state.data.packageId],
          );
          const currentFree = currentPkg ? String(currentPkg.free_links || 0) : "0";
          const promptMsg = `Step 2/2 — Send the number of FREE links, or press "Keep same" to keep ${currentFree}:\n\n🔤 Example: ${getInputExample("package_links_count")}`;
          bot.sendMessage(
            msg.from.id,
            promptMsg,
            adminPackageEditKeepSameKeyboard(`${currentFree} free links`),
          );
        }
      } catch (error) {
        logger.error("ADMIN_SETTINGS", `Package links input error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error");
        clearState(msg.from.id);
      }
      return;
    }

    if (step === "WAITING_PACKAGE_FREE_LINKS") {
      try {
        const freeLinks = parseInt(msg.text.trim());
        if (isNaN(freeLinks) || freeLinks < 0) {
          bot.sendMessage(
            msg.from.id,
            "❌ Invalid free links count. Must be 0 or a positive number.",
          );
          return;
        }

        const pkgData = state.data;
        if (pkgData.linksCount <= 0) {
          bot.sendMessage(msg.from.id, "❌ Links count must be a positive number.");
          return;
        }

const pricePerLink = parseFloat(await settingsService.getSetting("price_per_link_usd") || "1");
        const pricePerLinkEgp = parseFloat(await settingsService.getSetting("price_per_link_egp") || "50");
        // links_count = paid links; free_links are bonus on top (purchase credits both)
        const paidLinks = pkgData.linksCount;
        const price = paidLinks * pricePerLink;
        const priceEgp = paidLinks * pricePerLinkEgp;

        let name;
        if (freeLinks > 0) {
          name = `🎁 ${pkgData.linksCount} + ${freeLinks} Links`;
        } else {
          name = `🔗 ${pkgData.linksCount} Links`;
        }

        if (pkgData.mode === "add") {
          await settingsService.addPackage(name, pkgData.linksCount, freeLinks, price, priceEgp);
          bot.sendMessage(
            msg.from.id,
            `✅ Package added: <b>${name}</b> — ${pkgData.linksCount} paid + ${freeLinks} free — $${price.toFixed(2)} USD / ${priceEgp.toFixed(2)} EGP`,
            { parse_mode: "HTML", ...adminSettingsMenu() },
          );
        } else {
          await settingsService.updatePackage(
            pkgData.packageId,
            name,
            pkgData.linksCount,
            freeLinks,
            price,
            priceEgp,
          );
          bot.sendMessage(
            msg.from.id,
            `✅ Package updated: <b>${name}</b> — ${pkgData.linksCount} paid + ${freeLinks} free — $${price.toFixed(2)} USD / ${priceEgp.toFixed(2)} EGP`,
            { parse_mode: "HTML", ...adminSettingsMenu() },
          );
        }
        clearState(msg.from.id);
      } catch (error) {
        logger.error("ADMIN_SETTINGS", `Package free links input error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error saving package");
        clearState(msg.from.id);
      }
      return;
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "pkg_edit:keep_same") return;
    const state = getState(query.from.id);

    if (state && state.step === "WAITING_PACKAGE_LINKS") {
      const currentPkg = await getDatabase().one(
        "SELECT links_count, free_links FROM packages WHERE id = ?",
        [state.data.packageId],
      );
      setState(query.from.id, "WAITING_PACKAGE_FREE_LINKS", {
        ...state.data,
        linksCount: currentPkg?.links_count || 0,
      });
      const currentFree = currentPkg ? String(currentPkg.free_links || 0) : "0";
      const promptMsg = `Step 2/2 — Send the number of FREE links, or press "Keep same" to keep ${currentFree}:\n\n🔤 Example: ${getInputExample("package_links_count")}`;
      bot.sendMessage(
        query.from.id,
        promptMsg,
        adminPackageEditKeepSameKeyboard(`${currentFree} free links`),
      );
      bot.answerCallbackQuery(query.id);
    } else if (state && state.step === "WAITING_PACKAGE_FREE_LINKS") {
      const currentPkg = await getDatabase().one(
        "SELECT links_count, free_links FROM packages WHERE id = ?",
        [state.data.packageId],
      );
      const freeLinks = currentPkg?.free_links || 0;
      const linksCount = state.data.linksCount || currentPkg?.links_count || 0;
      const paidLinks = linksCount;
      const pricePerLink = parseFloat(await settingsService.getSetting("price_per_link_usd") || "1");
      const pricePerLinkEgp = parseFloat(await settingsService.getSetting("price_per_link_egp") || "50");
      const price = paidLinks * pricePerLink;
      const priceEgp = paidLinks * pricePerLinkEgp;

      let name;
      if (freeLinks > 0) {
        name = `🎁 ${linksCount} + ${freeLinks} Links`;
      } else {
        name = `🔗 ${linksCount} Links`;
      }

      try {
        await settingsService.updatePackage(
          state.data.packageId,
          name,
          linksCount,
          freeLinks,
          price,
          priceEgp,
        );
        bot.sendMessage(
          query.from.id,
          `✅ Package updated: <b>${name}</b> — ${linksCount} paid + ${freeLinks} free — $${price.toFixed(2)} USD / ${priceEgp.toFixed(2)} EGP`,
          { parse_mode: "HTML", ...adminSettingsMenu() },
        );
        clearState(query.from.id);
      } catch (error) {
        logger.error("ADMIN_SETTINGS", `Update package (keep same) error: ${error.message}`);
        bot.sendMessage(query.from.id, "❌ Error updating package");
        clearState(query.from.id);
      }
      bot.answerCallbackQuery(query.id);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("settings:pkg_edit:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const packageId = query.data.split(":")[2];
    const currentPkg = await getDatabase().one(
      "SELECT links_count, free_links FROM packages WHERE id = ?",
      [packageId],
    );

    setState(query.from.id, "WAITING_PACKAGE_LINKS", {
      mode: "edit",
      packageId,
    });
    const currentLinks = currentPkg?.links_count || "?";
    const promptMsg = `Step 1/2 — Send the number of PAID links, or press "Keep same" to keep ${currentLinks}:\n\n🔤 Example: ${getInputExample("package_links_count")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      adminPackageEditKeepSameKeyboard(`${currentLinks} links`),
    );
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("settings:pkg_delete:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const packageId = query.data.split(":")[2];
      await settingsService.deletePackage(packageId);
      bot.answerCallbackQuery(query.id, {
        text: "✅ Package deactivated! Purchase records preserved.",
        show_alert: true,
      });

      const packages = await settingsService.getPackages();
      await replaceQueryMessage(bot, query, "📦 Manage Packages:", {
        ...adminPackagesMenuWithList(packages),
      });
    } catch (error) {
      logger.error("ADMIN_SETTINGS", `Delete package error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error deleting package", true);
    }
  });
}

module.exports = { register };

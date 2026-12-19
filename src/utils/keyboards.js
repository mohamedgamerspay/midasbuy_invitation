// Changes: Task 2 — Removed "🔗 Send Link" button from userMainMenu (links are
// auto-detected now). Removed "Submit a Link" from availableLinksKeyboard.
// Task 3 — Added getUserReplyKeyboard() and getAdminReplyKeyboard() for
// persistent reply keyboard menus. Button labels use t(lang, key) so they
// match the same i18n keys used in main.js keyboard routing.

const TelegramBot = require("node-telegram-bot-api");
const { tSync } = require("./i18n");

const USERS_PER_PAGE = 10;
const VIP_USERS_PER_PAGE = 5;
const AUTO_UC_ON_EMOJI_ID = "5963254540772842654";
const AUTO_UC_OFF_EMOJI_ID = "5855064567989673201";

function cancelKeyboard(lang, callbackData = "input:cancel") {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: tSync(lang, "btn_cancel"), callback_data: callbackData }],
      ],
    },
  };
}

// Task 3: Persistent reply keyboard for approved users.
// Stays pinned to the bottom of the chat. Button labels use
// t(lang, key) so the same i18n keys are used for both building
// the keyboard AND matching button presses in main.js routing.
function getUserReplyKeyboard(lang, { autoUcCollect } = {}) {
  const autoUcLabel = autoUcCollect
    ? tSync(lang, "btn_auto_uc_on")
    : tSync(lang, "btn_auto_uc_off");
  return {
    reply_markup: {
      keyboard: [
        [
          { text: tSync(lang, "btn_balance"), "style": "primary" },
          { text: tSync(lang, "btn_packages"), "style": "primary" },
        ],
        [
          { text: tSync(lang, "btn_special_packages"), "style": "primary" },
          { text: tSync(lang, "btn_player_id"), "style": "primary" },
        ],
        [
          { text: tSync(lang, "btn_deposit"), "style": "primary" },
          { text: tSync(lang, "btn_statistics"), "style": "primary" },
        ],
        [
          { text: tSync(lang, "btn_referral"), "style": "primary" },
          { text: tSync(lang, "btn_gearup"), "style": "primary" },
        ],
        [
          { text: tSync(lang, "btn_language"), "style": "primary" },
          { text: tSync(lang, "btn_contact"), "style": "primary" },
        ],
        [
          {
            text: autoUcLabel,
            style: "primary",
            icon_custom_emoji_id: autoUcCollect
              ? AUTO_UC_ON_EMOJI_ID
              : AUTO_UC_OFF_EMOJI_ID,
          },
        ],
      ],
      // No is_persistent — it hides Telegram's keyboard toggle button.
      resize_keyboard: true,
    },
  };
}

function userReplyKeyboardFor(user) {
  return getUserReplyKeyboard(user?.language || "en", {
    autoUcCollect: Boolean(Number(user?.auto_uc_collect)),
  });
}

// Task 3: Persistent reply keyboard for admin users.
// Admin labels are hardcoded (small group, typically English).
function getAdminReplyKeyboard(lang = "en", { autoUcCollect } = {}) {
  const autoUcLabel = autoUcCollect
    ? tSync(lang, "btn_auto_uc_on")
    : tSync(lang, "btn_auto_uc_off");
  return {
    reply_markup: {
      keyboard: [
        [{ text: "📊 Statistics", "style": "primary" }],
        [{ text: "👥 Users", "style": "primary" }],
        [{ text: "📥 Fetch Queue", "style": "primary" }, { text: "🆔 Get Link", "style": "primary" }],
        [{ text: "📋 Queue", "style": "primary" }, { text: "🎁 Free Trial", "style": "primary" }],
        [{ text: "📢 Broadcast", "style": "primary" }, { text: "🎮 GearUp", "style": "primary" }],
        [{ text: "⚙️ Settings", "style": "primary" }],
        [
          {
            text: autoUcLabel,
            style: "primary",
            icon_custom_emoji_id: autoUcCollect
              ? AUTO_UC_ON_EMOJI_ID
              : AUTO_UC_OFF_EMOJI_ID,
          },
        ],
      ],
      // No is_persistent — it hides Telegram's keyboard toggle button.
      resize_keyboard: true,
    },
  };
}

function adminReplyKeyboardFor(user) {
  return getAdminReplyKeyboard(user?.language || "en", {
    autoUcCollect: Boolean(Number(user?.auto_uc_collect)),
  });
}

function adminMainMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "📊 Statistics", callback_data: "admin:statistics" }],
        [
          { text: "👥 Users", callback_data: "admin:users" },
        ],
        [
          { text: "📢 Broadcast", callback_data: "admin:broadcast" },
          { text: "📋 Queue", callback_data: "admin:queue:1" },
        ],
        [
          { text: "📥 Fetch Queue", callback_data: "admin:fetch_queue:1" },
          { text: "🎁 Free Trial", callback_data: "admin:freetrial" },
        ],
        [{ text: "🎮 GearUp", callback_data: "gearup:admin" }],
        [{ text: "⚙️ Settings", callback_data: "admin:settings" }],
      ],
    },
  };
}

function adminStatisticsMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "📄 Links & Purchases TXT",
            callback_data: "stats_admin:links_purchases_txt",
          },
        ],
        [
          {
            text: "📄 Deposits TXT",
            callback_data: "stats_admin:deposits_txt",
          },
        ],
        [
          {
            text: "🖥 Browser Pool Stats",
            callback_data: "stats_admin:pool_status",
          },
        ],
      ],
    },
  };
}

function adminUsersMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "👥 All Users List", callback_data: "users:list" }],
        [{ text: "👀 View User", callback_data: "users:view:page:1" }],
        [{ text: "👑 VIP Users", callback_data: "users:vip:page:1" }],
        [{ text: "👀 Search User", callback_data: "users:search" }],
        [{ text: "📋 Applications", callback_data: "users:applications" }],
        [{ text: "♾️ Infinite Links", callback_data: "users:infinite_links" }],
      ],
    },
  };
}

function adminPaginatedUsersList(users, page, totalPages) {
  const keyboard = [];

  for (let i = 0; i < users.length; i += 2) {
    const row = [];
    const user1 = users[i];
    const icon1 =
      user1.approved === 1 ? "✅" : user1.approved === 2 ? "🛑" : "🕦";
    row.push({
      text: `${icon1} ${user1.username || user1.full_name || user1.telegram_id}`,
      callback_data: `users:view:${user1.id}`,
    });
    if (users[i + 1]) {
      const user2 = users[i + 1];
      const icon2 =
        user2.approved === 1 ? "✅" : user2.approved === 2 ? "🛑" : "🕦";
      row.push({
        text: `${icon2} ${user2.username || user2.full_name || user2.telegram_id}`,
        callback_data: `users:view:${user2.id}`,
      });
    }
    keyboard.push(row);
  }

  const navRow = [];
  if (page > 1) {
    navRow.push({
      text: "⬅️ Prev",
      callback_data: `users:view:page:${page - 1}`,
    });
  }
  if (page < totalPages) {
    navRow.push({
      text: "Next ➡️",
      callback_data: `users:view:page:${page + 1}`,
    });
  }
  if (navRow.length > 0) keyboard.push(navRow);

  keyboard.push([{ text: "⬅️ Back", callback_data: "back:users" }]);

  return {
    reply_markup: {
      inline_keyboard: keyboard,
    },
  };
}

function adminViewUserPanel(userId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "🎁 Add Free Links",
            callback_data: `users:add_free_links:${userId}`,
          },
          {
            text: "➖ Remove Links",
            callback_data: `users:remove_links:${userId}`,
          },
        ],
        [
          {
            text: "📄 Export Deposits",
            callback_data: `users:export_deposits:${userId}`,
          },
          {
            text: "📄 Export Links & Purchases",
            callback_data: `users:export_links_purchases:${userId}`,
          },
        ],
        [
          {
            text: "📄 Free Trial Usage TXT",
            callback_data: `users:export_free_trial:${userId}`,
          },
        ],
        [
          {
            text: "⭐ Make VIP",
            callback_data: `users:make_vip:${userId}`,
          },
          {
            text: "❌ Remove VIP",
            callback_data: `users:remove_vip:${userId}`,
          },
        ],
        [
          {
            text: "✅ Mark VIP Links Paid",
            callback_data: `users:vip_mark_paid:${userId}`,
          },
        ],
        [
          {
            text: "🇺🇸 Adjust USD",
            callback_data: `users:adjust_usd:${userId}`,
          },
          {
            text: "🇪🇬 Adjust EGP",
            callback_data: `users:adjust_egp:${userId}`,
          },
        ],
        [
          { text: "🛑 Block", callback_data: `users:block:${userId}` },
          { text: "✅ Unblock", callback_data: `users:unblock:${userId}` },
        ],
        [{ text: "⬅️ Back to Users", callback_data: "users:view_prompt_back" }],
      ],
    },
  };
}

function adminSettingsMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "💵 Payment Settings", callback_data: "settings:payment" }],
        [{ text: "📦 Manage Packages", callback_data: "settings:packages" }],
        [
          {
            text: "⭐ Special Packages",
            callback_data: "admin:special_packages",
          },
        ],
        [
          {
            text: "🇺🇸 Set Price Per Link (USD)",
            callback_data: "settings:set_price_per_link",
          },
        ],
        [
          {
            text: "🇪🇬 Set Price Per Link (EGP)",
            callback_data: "settings:set_price_per_link_egp",
          },
        ],
        [
          {
            text: "📞 Set Contact Admin Username",
            callback_data: "settings:set_contact_admin",
          },
        ],
        [
          {
            text: "🚪 Entry Approval (ON / OFF)",
            callback_data: "settings:entry_approval",
          },
        ],
        [
          {
            text: "🔗 MO Bot link (shared GearUp codes)",
            callback_data: "settings:mo_link",
          },
        ],
      ],
    },
  };
}

function adminPaymentSettingsMenu(settings) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "🆔 Payment Methods & Addresses",
            callback_data: "settings:payment_methods",
          },
        ],
        [
          {
            text: "🔐 API Credentials",
            callback_data: "settings:api_credentials",
          },
        ],
        [{ text: "⬅️ Back", callback_data: "back:settings" }],
      ],
    },
  };
}

function adminPaymentMethodsMenu(settings) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: `🏦 Binance ID: ${settings.binance_id || "Not set"}`,
            callback_data: "settings:edit:binance_id",
          },
        ],
        [
          {
            text: `📱 Vodafone: ${settings.vodafone_number || "Not set"}`,
            callback_data: "settings:edit:vodafone_number",
          },
        ],
        [{ text: "⬅️ Back", callback_data: "back:payment_settings" }],
      ],
    },
  };
}

function adminAPICredentialsMenu(credentials) {
  const binanceStatus = credentials.binance_api_key !== "not_set" ? "✅" : "❌";

  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: `${binanceStatus} Binance API Key`,
            callback_data: "settings:edit:binance_api_key",
          },
        ],
        [
          {
            text: `${binanceStatus} Binance API Secret`,
            callback_data: "settings:edit:binance_api_secret",
          },
        ],
        [{ text: "⬅️ Back", callback_data: "back:payment_settings" }],
      ],
    },
  };
}

function adminPackagesMenuWithList(packages) {
  const keyboard = [];

  for (const pkg of packages) {
    const freeInfo = pkg.free_links > 0 ? ` + ${pkg.free_links} free` : "";
    keyboard.push([
      {
        text: `${pkg.name || "Unnamed"} - $${pkg.price.toFixed(2)} / ${pkg.price_egp.toFixed(2)} EGP`,
        callback_data: `noop`,
      },
    ]);
    keyboard.push([
      { text: "✏️ Edit", callback_data: `settings:pkg_edit:${pkg.id}` },
      { text: "❌ Delete", callback_data: `settings:pkg_delete:${pkg.id}` },
    ]);
  }

  keyboard.push([
    { text: "➕ Add Package", callback_data: "settings:pkg_add_prompt" },
  ]);
  keyboard.push([{ text: "⬅️ Back", callback_data: "back:settings" }]);

  return {
    reply_markup: {
      inline_keyboard: keyboard,
    },
  };
}

function adminPackageEditKeepSameKeyboard(currentPkg) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: `✅ Keep same ("${currentPkg}")`,
            callback_data: "pkg_edit:keep_same",
          },
        ],
        [{ text: "❌ Cancel", callback_data: "admin:cancel_input" }],
      ],
    },
  };
}

function applicationApprovalButtons(telegramId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Approve", callback_data: `app:approve:${telegramId}` },
          { text: "❌ Decline", callback_data: `app:decline:${telegramId}` },
        ],
      ],
    },
  };
}

function backButton(callbackData = "back:main") {
  return {
    reply_markup: {
      inline_keyboard: [[{ text: "⬅️ Back", callback_data: callbackData }]],
    },
  };
}

function iPaidButton(depositId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ I Paid", callback_data: `deposit:paid:${depositId}` },
          { text: "❌ Cancel", callback_data: `deposit:cancel:${depositId}` },
        ],
      ],
    },
  };
}

function adminDepositConfirmButtons(depositId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "✅ Confirm",
            callback_data: `deposit:admin_confirm:${depositId}`,
          },
          {
            text: "❌ Reject",
            callback_data: `deposit:admin_reject:${depositId}`,
          },
        ],
      ],
    },
  };
}

function userMainMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "💰 Balance", callback_data: "user:balance", "style": "primary" },
          { text: "📦 Packages", callback_data: "user:packages" },
        ],
        [
          { text: "⭐ Special Packages", callback_data: "user:special_packages" },
        ],
        [
          { text: "🎁 Invitation", callback_data: "user:referral" },
          { text: "🎮 GearUp", callback_data: "user:gearup" },
        ],
        [
          { text: "📊 My Statistics", callback_data: "user:statistics" },
          { text: "🌐 Language", callback_data: "user:language" },
        ],
        [{ text: "📞 Contact Admin", callback_data: "user:contact" }],
      ],
    },
  };
}

function userBalanceMenu() {
  return {};
}

function paymentMethodsMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "🏦 Binance (Internal Transfer)",
            callback_data: "deposit:binance_internal",
          },
        ],
        [{ text: "📱 Vodafone Cash", callback_data: "deposit:vodafone" }],
      ],
    },
  };
}

function languageSelectionMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "🇺🇸 English", callback_data: "lang:en" },
          { text: "🇪🇬 العربية", callback_data: "lang:ar" },
        ],
        [{ text: "🌐 اردو", callback_data: "lang:ur" }],
      ],
    },
  };
}

async function packagesMenuWithButtons(packages) {
  const keyboard = [];

  for (const pkg of packages) {
    const displayName = pkg?.name || `${pkg.links_count} Links`;
    keyboard.push([
      {
        text: `${displayName}`,
        callback_data: `noop`,
      },
    ]);
    keyboard.push([
      {
        text: `🇺🇸 ${pkg.price.toFixed(2)} USD`,
        callback_data: `pkg:buy_usd:${pkg.id}`, "style": "primary"

      },
      {
        text: `🇪🇬 ${pkg.price_egp.toFixed(2)} EGP`,
        callback_data: `pkg:buy_egp:${pkg.id}`, "style": "primary"
      },
    ]);
  }

  return {
    reply_markup: {
      inline_keyboard: keyboard,
    },
  };
}

function statsOverviewKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "💵 Deposit History", callback_data: "stats:deposits" },
          { text: "🛒 Purchase History", callback_data: "stats:purchases" },
        ],
        [{ text: "🔗 Link Usage History", callback_data: "stats:links" }],
      ],
    },
  };
}

function depositHistoryPaginationKeyboard(page, totalPages) {
  const keyboard = [];
  const navRow = [];

  if (page > 1) {
    navRow.push({
      text: "⬅️ Prev",
      callback_data: `stats:deposits:page:${page - 1}`,
    });
  }
  if (page < totalPages) {
    navRow.push({
      text: "Next ➡️",
      callback_data: `stats:deposits:page:${page + 1}`,
    });
  }

  keyboard.push(navRow);
  keyboard.push([
    { text: "⬅️ Back to Statistics", callback_data: "user:statistics" },
  ]);

  return {
    reply_markup: {
      inline_keyboard: keyboard,
    },
  };
}

function linkUsagePaginationKeyboard(page, totalPages) {
  const keyboard = [];
  const navRow = [];

  if (page > 1) {
    navRow.push({
      text: "⬅️ Prev",
      callback_data: `stats:links:page:${page - 1}`,
    });
  }
  if (page < totalPages) {
    navRow.push({
      text: "Next ➡️",
      callback_data: `stats:links:page:${page + 1}`,
    });
  }

  keyboard.push(navRow);
  keyboard.push([
    { text: "⬅️ Back to Statistics", callback_data: "user:statistics" },
  ]);

  return {
    reply_markup: {
      inline_keyboard: keyboard,
    },
  };
}

function purchaseHistoryBackKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "⬅️ Back to Statistics", callback_data: "user:statistics" }],
      ],
    },
  };
}

function availableLinksKeyboard(hasPackage) {
  if (hasPackage) {
    return {
      reply_markup: {
        inline_keyboard: [
          [{ text: "📦 Buy More", callback_data: "user:packages" }],
          [{ text: "⬅️ Back to Statistics", callback_data: "user:statistics" }],
        ],
      },
    };
  }
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "📦 Buy Package", callback_data: "user:packages" }],
        [{ text: "⬅️ Back to Statistics", callback_data: "user:statistics" }],
      ],
    },
  };
}

function userBackButton(callbackData) {
  return {
    reply_markup: {
      inline_keyboard: [[{ text: "⬅️ Back", callback_data: callbackData }]],
    },
  };
}

function adminQueueMenu(items, page, totalPages) {
  const keyboard = [];
  for (const item of items) {
    const name = item.username || item.telegram_id;
    keyboard.push([
      {
        text: `${name} (${item.telegram_id}) - ${item.status}`,
        callback_data: `admin:queue:noop:${item.id}`,
      },
    ]);
    keyboard.push([
      {
        text: `❌ Cancel #${item.id}`,
        callback_data: `admin:queue_cancel:${item.id}:${page}`,
      },
    ]);
  }

  const nav = [];
  if (page > 1) {
    nav.push({ text: "⬅️ Prev", callback_data: `admin:queue:${page - 1}` });
  }
  if (page < totalPages) {
    nav.push({ text: "Next ➡️", callback_data: `admin:queue:${page + 1}` });
  }
  if (nav.length > 0) keyboard.push(nav);
  keyboard.push([
    { text: "❌ Close Menu", callback_data: "admin:queue_close" },
  ]);

  return { reply_markup: { inline_keyboard: keyboard } };
}

function adminQueueCancelConfirm(queueId, page = 1) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "➖ Deduct",
            callback_data: `admin:queue_cancel_confirm:${queueId}:deduct:${page}`,
          },
          {
            text: "Cancel",
            callback_data: `admin:queue_cancel_confirm:${queueId}:cancel:${page}`,
          },
        ],
        [{ text: "⬅️ Back", callback_data: `admin:queue:${page}` }],
      ],
    },
  };
}

function adminFetchQueueMenu(items, page, totalPages) {
  const keyboard = [];
  for (const item of items) {
    const name = item.username || item.telegram_id;
    keyboard.push([
      {
        text: `#${item.id} ${name} (${item.player_id}) - ${item.status}`,
        callback_data: `admin:fetch_queue:noop:${item.id}`,
      },
    ]);
    if (
      item.status === "pending" ||
      item.status === "processing" ||
      item.status === "ready"
    ) {
      keyboard.push([
        {
          text: `❌ Cancel #${item.id}`,
          callback_data: `admin:fetch_queue_cancel:${item.id}:${page}`,
        },
      ]);
    }
  }

  const nav = [];
  if (page > 1) {
    nav.push({
      text: "⬅️ Prev",
      callback_data: `admin:fetch_queue:${page - 1}`,
    });
  }
  if (page < totalPages) {
    nav.push({
      text: "Next ➡️",
      callback_data: `admin:fetch_queue:${page + 1}`,
    });
  }
  if (nav.length > 0) keyboard.push(nav);
  keyboard.push([
    { text: "❌ Close Menu", callback_data: "admin:fetch_queue_close" },
  ]);

  return { reply_markup: { inline_keyboard: keyboard } };
}

function adminFetchQueueCancelConfirm(fetchId, page = 1) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "✅ Confirm Cancel",
            callback_data: `admin:fetch_queue_cancel_confirm:${fetchId}:${page}`,
          },
        ],
        [{ text: "⬅️ Back", callback_data: `admin:fetch_queue:${page}` }],
      ],
    },
  };
}

function referralMenuKeyboard(canEnterCode, lang = "en") {
  const rows = [];
  if (canEnterCode) {
    rows.push([
      {
        text: tSync(lang, "btn_invitation_enter_code"),
        callback_data: "referral:enter_code",
      },
    ]);
  }
  rows.push([
    {
      text: tSync(lang, "btn_my_invitations"),
      callback_data: "referral:downline:1",
    },
    {
      text: tSync(lang, "btn_prize_history"),
      callback_data: "referral:rewards:1",
    },
  ]);
  return { reply_markup: { inline_keyboard: rows } };
}

function referralPaginationKeyboard(kind, page, totalPages, lang = "en") {
  const rows = [];
  const nav = [];
  if (page > 1) {
    nav.push({
      text: tSync(lang, "btn_prev"),
      callback_data: `referral:${kind}:${page - 1}`,
    });
  }
  if (page < totalPages) {
    nav.push({
      text: tSync(lang, "btn_next"),
      callback_data: `referral:${kind}:${page + 1}`,
    });
  }
  if (nav.length) rows.push(nav);
  rows.push([
    { text: tSync(lang, "btn_back"), callback_data: "referral:menu" },
  ]);
  return { reply_markup: { inline_keyboard: rows } };
}

function gearupPackagesMenuWithButtons(packages, lang = "en") {
  const keyboard = [];
  for (const pkg of packages) {
    const stock = pkg.available || 0;
    keyboard.push([
      {
        text: tSync(lang, "gearup.pkg_stock_label", {
          name: pkg.name,
          stock: String(stock),
        }),
        callback_data: "noop",
      },
    ]);
    if (stock > 0) {
      keyboard.push([
        {
          text: `🇺🇸 ${Number(pkg.price_usd).toFixed(2)} USD`,
          callback_data: `gearup:buy_usd:${pkg.id}`, "style": "primary"
        },
        {
          text: `🇪🇬 ${Number(pkg.price_egp).toFixed(2)} EGP`,
          callback_data: `gearup:buy_egp:${pkg.id}`, "style": "primary"
        },
      ]);
    } else {
      keyboard.push([
        {
          text: tSync(lang, "gearup.btn_out_of_stock"),
          callback_data: "noop", "style": "danger"
        },
      ]);
    }
  }
  return { reply_markup: { inline_keyboard: keyboard } };
}

function adminGearupMenuWithList(packages) {
  const keyboard = [
    [{ text: "➕ Add Package", callback_data: "gearup:admin_add" }],
  ];
  for (const pkg of packages) {
    const status = pkg.active ? "🟢" : "🔴";
    keyboard.push([
      {
        text: `${status} ${pkg.name} | avail:${pkg.available || 0}`,
        callback_data: `gearup:admin_pkg:${pkg.id}`,
      },
    ]);
  }
  return { reply_markup: { inline_keyboard: keyboard } };
}

function adminGearupPackagePanel(pkg) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "✏️ Edit Name",
            callback_data: `gearup:admin_edit_name:${pkg.id}`,
          },
          {
            text: "💵 Edit Prices",
            callback_data: `gearup:admin_edit_prices:${pkg.id}`,
          },
        ],
        [
          {
            text: pkg.active ? "🔴 Disable" : "🟢 Enable",
            callback_data: `gearup:admin_toggle:${pkg.id}`,
          },
        ],
        [
          {
            text: "➕ Add Pins",
            callback_data: `gearup:admin_add_pins:${pkg.id}`,
          },
          {
            text: "➖ Remove Pins",
            callback_data: `gearup:admin_remove_pins:${pkg.id}`,
          },
        ],
        [{ text: "⬅️ Back", callback_data: "gearup:admin" }],
      ],
    },
  };
}

function adminSpecialPackagesMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "♾️ Timed Infinity Packs", callback_data: "admin:sp_timed" }],
        [{ text: "⭐ VIP Applications", callback_data: "admin:sp_vip_apps" }],
        [{ text: "⬅️ Back", callback_data: "admin:settings" }],
      ],
    },
  };
}

function adminTimedPacksMenu(packages = []) {
  const keyboard = [];
  for (const pkg of packages) {
    keyboard.push([
      {
        text: `✏️ #${pkg.id} ${pkg.name}`,
        callback_data: `admin:sp_edit_timed:${pkg.id}`,
      },
      {
        text: `🗑 Delete`,
        callback_data: `admin:sp_del_timed:${pkg.id}`,
      },
    ]);
  }
  keyboard.push([
    { text: "➕ Add Timed Pack", callback_data: "admin:sp_add_timed" },
  ]);
  keyboard.push([
    { text: "⬅️ Back", callback_data: "admin:special_packages" },
  ]);
  return { reply_markup: { inline_keyboard: keyboard } };
}

function adminVipApplicationsMenu(apps = []) {
  const keyboard = [];
  for (const a of apps) {
    keyboard.push([
      {
        text: `✅ #${a.id} @${a.username || a.telegram_id}`,
        callback_data: `vip:approve:${a.id}`,
      },
      {
        text: `❌ Decline`,
        callback_data: `vip:decline:${a.id}`,
      },
    ]);
  }
  keyboard.push([
    { text: "⬅️ Back", callback_data: "admin:special_packages" },
  ]);
  return { reply_markup: { inline_keyboard: keyboard } };
}

/**
 * Approve / decline straight from the admin notification. The trailing "n"
 * marks the notification origin so the handler edits that message instead of
 * replacing it with the applications list.
 */
function vipApplicationDecisionKeyboard(appId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Approve", callback_data: `vip:approve:${appId}:n` },
          { text: "❌ Decline", callback_data: `vip:decline:${appId}:n` },
        ],
      ],
    },
  };
}

function adminVipUsersMenu(users = [], page = 1, totalPages = 1) {
  const keyboard = [];
  for (const u of users) {
    keyboard.push([
      {
        text: `👀 @${u.username || u.telegram_id} (unpaid ${Number(u.vip_unpaid_links || 0)})`,
        callback_data: `users:view:${u.id}`,
      },
    ]);
  }

  const navRow = [];
  if (page > 1) {
    navRow.push({
      text: "⬅️ Prev",
      callback_data: `users:vip:page:${page - 1}`,
    });
  }
  if (page < totalPages) {
    navRow.push({
      text: "Next ➡️",
      callback_data: `users:vip:page:${page + 1}`,
    });
  }
  if (navRow.length > 0) keyboard.push(navRow);

  keyboard.push([{ text: "⬅️ Back", callback_data: "back:users" }]);
  return { reply_markup: { inline_keyboard: keyboard } };
}

async function userSpecialPackagesRootMenu(telegramId, { isVip = false } = {}) {
  const { t } = require("./i18n");
  const keyboard = [];
  if (!isVip) {
    keyboard.push([
      {
        text: await t(telegramId, "btn_timed_infinity"),
        callback_data: "user:timed_infinity",
        style: "primary",
      },
    ]);
    keyboard.push([
      {
        text: await t(telegramId, "btn_become_vip"),
        callback_data: "user:vip_apply",
        style: "primary",
      },
    ]);
  }
  keyboard.push([
    {
      text: await t(telegramId, "btn_back"),
      callback_data: "back:user_main",
    },
  ]);
  return {
    reply_markup: {
      inline_keyboard: keyboard,
    },
  };
}

async function userTimedInfinityPackagesMenu(packages, telegramId) {
  const { t } = require("./i18n");
  const keyboard = [];
  for (const pkg of packages) {
    keyboard.push([
      {
        text: pkg.name || `♾️ ${pkg.duration_minutes}m`,
        callback_data: "noop",
      },
    ]);
    keyboard.push([
      {
        text: `🇺🇸 ${Number(pkg.price).toFixed(2)} USD`,
        callback_data: `spkg:buy_usd:${pkg.id}`,
        style: "primary",
      },
      {
        text: `🇪🇬 ${Number(pkg.price_egp).toFixed(2)} EGP`,
        callback_data: `spkg:buy_egp:${pkg.id}`,
        style: "primary",
      },
    ]);
  }
  keyboard.push([
    {
      text: await t(telegramId, "btn_back"),
      callback_data: "user:special_packages",
    },
  ]);
  return { reply_markup: { inline_keyboard: keyboard } };
}

async function vipApplyConfirmKeyboard(telegramId) {
  const { t } = require("./i18n");
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: await t(telegramId, "btn_yes"),
            callback_data: "user:vip_apply_confirm",
            style: "primary",
          },
          {
            text: await t(telegramId, "btn_no"),
            callback_data: "user:vip_apply_cancel",
          },
        ],
      ],
    },
  };
}

module.exports = {
  adminMainMenu,
  adminStatisticsMenu,
  adminUsersMenu,
  adminPaginatedUsersList,
  adminSettingsMenu,
  adminPaymentSettingsMenu,
  adminPaymentMethodsMenu,
  adminAPICredentialsMenu,
  adminPackagesMenuWithList,
  adminPackageEditKeepSameKeyboard,
  applicationApprovalButtons,
  backButton,
  userBackButton,
  iPaidButton,
  adminDepositConfirmButtons,
  userMainMenu,
  userBalanceMenu,
  paymentMethodsMenu,
  languageSelectionMenu,
  packagesMenuWithButtons,
  adminViewUserPanel,
  statsOverviewKeyboard,
  depositHistoryPaginationKeyboard,
  linkUsagePaginationKeyboard,
  purchaseHistoryBackKeyboard,
  availableLinksKeyboard,
  getUserReplyKeyboard,
  userReplyKeyboardFor,
  getAdminReplyKeyboard,
  adminReplyKeyboardFor,
  cancelKeyboard,
  adminQueueMenu,
  adminQueueCancelConfirm,
  adminFetchQueueMenu,
  adminFetchQueueCancelConfirm,
  referralMenuKeyboard,
  referralPaginationKeyboard,
  gearupPackagesMenuWithButtons,
  adminGearupMenuWithList,
  adminGearupPackagePanel,
  adminSpecialPackagesMenu,
  adminTimedPacksMenu,
  adminVipApplicationsMenu,
  vipApplicationDecisionKeyboard,
  adminVipUsersMenu,
  userSpecialPackagesRootMenu,
  userTimedInfinityPackagesMenu,
  vipApplyConfirmKeyboard,
  USERS_PER_PAGE,
  VIP_USERS_PER_PAGE,
};

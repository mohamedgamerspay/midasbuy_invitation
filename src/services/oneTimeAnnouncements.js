"use strict";

// One-time messages to all users, sent once at startup after a deploy.
// Each entry is marked in the settings table BEFORE sending, so a restart
// can never send it twice. Entries past notAfter are never sent.

const settingsService = require("./settingsService");
const { tLang } = require("../utils/i18n");
const {
  sendToUser,
  getReachableApprovedUsers,
} = require("../utils/telegramDelivery");
const { notifyAdmins } = require("../utils/notifyAdmins");
const logger = require("../utils/logger");

const SEND_GAP_MS = 50; // stay well under Telegram's ~30 messages/second

const ANNOUNCEMENTS = [
  {
    // Requested by the owner on 2026-12-18: tell every user, in their own
    // language, that the link service works again.
    id: "back_online_20261218",
    localeKey: "pool.back_online",
    notAfter: Date.parse("2026-12-18T19:00:00Z"),
    requirePoolRunning: true,
  },
];

function settingKey(a) {
  return `announce_${a.id}`;
}

function isDue(a, now = Date.now()) {
  return now <= a.notAfter;
}

async function isAlreadyHandled(a) {
  const value = await settingsService.getSetting(settingKey(a));
  return value != null && String(value).trim() !== "";
}

/**
 * Call before the browser pool starts. If a back-online announcement is
 * about to go out, clear the pool's own pending back-online flag so users
 * don't get the same message twice.
 */
async function prepare() {
  try {
    for (const a of ANNOUNCEMENTS) {
      if (a.localeKey !== "pool.back_online" || !isDue(a)) continue;
      if (await isAlreadyHandled(a)) continue;
      await settingsService.setSetting("user_outage_notice_sent", "0");
    }
  } catch (error) {
    logger.warn("ANNOUNCE", `prepare failed: ${error.message}`);
  }
}

async function sendOne(bot, a, poolRunning) {
  const key = settingKey(a);
  if (!isDue(a)) return null;
  if (await isAlreadyHandled(a)) return null;

  if (a.requirePoolRunning && !poolRunning) {
    await settingsService.setSetting(key, "skipped: service not running");
    await notifyAdmins(
      bot,
      `📣 <b>Back-online message NOT sent</b>\n\nThe link service was not running when the bot started, so the message was skipped.`,
    );
    logger.warn("ANNOUNCE", `${a.id} skipped: pool not running`);
    return { skipped: true };
  }

  // Mark first: if the bot restarts mid-send, nobody gets it twice.
  await settingsService.setSetting(key, `sending ${new Date().toISOString()}`);
  if (!(await isAlreadyHandled(a))) {
    logger.error("ANNOUNCE", `${a.id}: could not record send mark, not sending`);
    return null;
  }

  const users = await getReachableApprovedUsers();
  let sent = 0;
  let failed = 0;
  for (const user of users) {
    let ok = false;
    try {
      const text = tLang(user.language || "en", a.localeKey);
      ok = await sendToUser(bot, user.telegram_id, text, { parse_mode: "HTML" });
    } catch (error) {
      logger.warn("ANNOUNCE", `${a.id} to ${user.telegram_id}: ${error.message}`);
    }
    if (ok) sent++;
    else failed++;
    await new Promise((r) => setTimeout(r, SEND_GAP_MS));
  }

  await settingsService.setSetting(
    key,
    `done ${new Date().toISOString()} sent=${sent} failed=${failed}`,
  );
  logger.info("ANNOUNCE", `${a.id}: sent=${sent} failed=${failed}`);
  await notifyAdmins(
    bot,
    `📣 <b>Back-online message sent</b>\n\n✅ Delivered: <b>${sent}</b>\n❌ Failed: <b>${failed}</b>\n👥 Users: <b>${users.length}</b>`,
  );
  return { sent, failed, total: users.length };
}

async function runPending(bot, { poolRunning }) {
  const results = [];
  for (const a of ANNOUNCEMENTS) {
    try {
      results.push(await sendOne(bot, a, poolRunning));
    } catch (error) {
      logger.error("ANNOUNCE", `${a.id} failed: ${error.message}`);
    }
  }
  return results;
}

module.exports = { prepare, runPending, ANNOUNCEMENTS };

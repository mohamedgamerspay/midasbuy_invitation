const { getDatabase } = require("../database/db");
const settingsService = require("../services/settingsService");
const {
  ACCOUNT_USAGE_LIMIT,
  TARGET_SLAVE_HELPS,
  APPROVED,
} = require("./constants");
const { isTrialActive, getTrialLinkLimit } = require("./freeTrial");
const logger = require("./logger");

function formatTrialExpiry(raw) {
  if (!raw) return "N/A";
  const value = String(raw).trim();
  if (!value) return "N/A";

  let date;
  if (value.endsWith("Z")) {
    date = new Date(value);
  } else if (value.includes("T")) {
    date = new Date(value.endsWith("Z") ? value : `${value}Z`);
  } else {
    date = new Date(value.replace(" ", "T") + "Z");
  }

  if (Number.isNaN(date.getTime())) {
    return value.replace("T", " ").replace(/\.\d+Z?$/, "").slice(0, 16);
  }

  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const h = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${h}:${min}`;
}

// "Today" in the admin statistics follows the daily account reset, not the
// UTC calendar day: the stats day starts at the most recent daily reset.
// These two values MUST match DAILY_ACCOUNT_RESET_UTC_HOUR /
// DAILY_ACCOUNT_RESET_UTC_MINUTE in services/browserPoolService.js.
const STATS_DAY_RESET_UTC_HOUR = 16;
const STATS_DAY_RESET_UTC_MINUTE = 0;

function getStatsDayStartUtc(now = new Date()) {
  const start = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      STATS_DAY_RESET_UTC_HOUR,
      STATS_DAY_RESET_UTC_MINUTE,
      0,
      0,
    ),
  );
  if (now.getTime() < start.getTime()) {
    start.setUTCDate(start.getUTCDate() - 1);
  }
  return start;
}

async function buildAdminStatisticsOverview() {
  try {
    const db = getDatabase();
    const statsDayStart = getStatsDayStartUtc();
    const [
      linksToday,
      linksThisMonth,
      linksLastMonth,
      remainingUsesRow,
      approvedUsersRow,
      trialOn,
      trialLimit,
      trialExpiry,
    ] = await Promise.all([
      db.one(
        `SELECT COUNT(*) as cnt FROM link_queue
         WHERE status IN ('completed', 'partial')
           AND COALESCE(completed_at, created_at) >= ?`,
        [statsDayStart],
      ),
      db.one(
        `SELECT COUNT(*) as cnt FROM link_queue
         WHERE status IN ('completed', 'partial')
           AND COALESCE(completed_at, created_at) >= DATEFROMPARTS(YEAR(SYSUTCDATETIME()), MONTH(SYSUTCDATETIME()), 1)`,
      ),
      db.one(
        `SELECT COUNT(*) as cnt FROM link_queue
         WHERE status IN ('completed', 'partial')
           AND COALESCE(completed_at, created_at) >= DATEFROMPARTS(
             YEAR(DATEADD(month, -1, SYSUTCDATETIME())),
             MONTH(DATEADD(month, -1, SYSUTCDATETIME())),
             1
           )
           AND COALESCE(completed_at, created_at) < DATEFROMPARTS(
             YEAR(SYSUTCDATETIME()),
             MONTH(SYSUTCDATETIME()),
             1
           )`,
      ),
      db.one(
        `SELECT COALESCE(SUM(? - usage_count), 0) AS remaining_uses
         FROM accounts
         WHERE status = 'active'
           AND usage_count < ?
           AND session_token IS NOT NULL
           AND session_token_expires_at > SYSUTCDATETIME()
           AND midas_appid IS NOT NULL AND LEN(midas_appid) > 0
           AND openid IS NOT NULL AND LEN(openid) > 0
           AND player_id IS NOT NULL AND LEN(player_id) > 0
           AND midas_uid IS NOT NULL AND LEN(midas_uid) > 0
           AND pf IS NOT NULL AND LEN(pf) > 0
           AND zoneid IS NOT NULL AND LEN(zoneid) > 0`,
        [ACCOUNT_USAGE_LIMIT, ACCOUNT_USAGE_LIMIT],
      ),
      db.one(`SELECT COUNT(*) AS cnt FROM users WHERE approved = ?`, [APPROVED]),
      isTrialActive(),
      getTrialLinkLimit(),
      settingsService.getSetting("free_trial_expiry"),
    ]);

    const approxLinksLeft = Math.floor(
      Number(remainingUsesRow?.remaining_uses || 0) / TARGET_SLAVE_HELPS,
    );

    let message =
      `📊 <b>Admin Statistics:</b>\n\n` +
      `🔗 <b>Links completed</b>\n` +
      `• Today: <b>${Number(linksToday?.cnt || 0)}</b>\n` +
      `• This month: <b>${Number(linksThisMonth?.cnt || 0)}</b>\n` +
      `• Last month: <b>${Number(linksLastMonth?.cnt || 0)}</b>\n\n` +
      `🔐 <b>Accounts</b>\n` +
      `• links remaining: <b>~${approxLinksLeft}</b>\n\n` +
      `👥 Approved users: <b>${Number(approvedUsersRow?.cnt || 0)}</b>\n` +
      `🎁 Free trial: <b>${trialOn ? "ON" : "OFF"}</b>`;

    if (trialOn) {
      message +=
        `\n• Link limit/user: <b>${trialLimit}</b>\n` +
        `• Expires: <code>${formatTrialExpiry(trialExpiry)}</code>`;
    }

    return message;
  } catch (error) {
    logger.error(
      "ADMIN_STATS",
      `buildAdminStatisticsOverview error: ${error.message}`,
    );
    return "📊 <b>Admin Statistics:</b>\n\n⚠️ Failed to load statistics.";
  }
}

module.exports = {
  buildAdminStatisticsOverview,
  formatTrialExpiry,
  getStatsDayStartUtc,
};

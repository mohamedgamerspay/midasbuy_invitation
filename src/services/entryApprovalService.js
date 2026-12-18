"use strict";

// "Entry approval" (موافقة الدخول): when ON (default, the original
// behaviour) every new user waits for an admin to press Approve. When OFF,
// new users are approved automatically right after choosing a language.
// Turning it off does not touch users who are already pending.

const settingsService = require("./settingsService");
const userService = require("./userService");
const notificationService = require("./notificationService");
const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");

const ENTRY_APPROVAL_SETTING_KEY = "entry_approval_enabled";

async function isEntryApprovalEnabled() {
  try {
    const value = await settingsService.getSetting(ENTRY_APPROVAL_SETTING_KEY);
    // Missing setting = ON, so nothing changes until an admin turns it off.
    return String(value ?? "1").trim() !== "0";
  } catch (error) {
    logger.warn(
      "ENTRY_APPROVAL",
      `Could not read setting, keeping approval ON: ${error.message}`,
    );
    return true;
  }
}

async function setEntryApprovalEnabled(enabled) {
  await settingsService.setSetting(
    ENTRY_APPROVAL_SETTING_KEY,
    enabled ? "1" : "0",
  );
}

async function countPendingApplications() {
  try {
    const db = getDatabase();
    const row = await db.one(
      "SELECT COUNT(*) AS c FROM applications WHERE status = 'pending'",
    );
    return Number(row?.c || 0);
  } catch {
    return null;
  }
}

/**
 * Same steps as an admin pressing "Approve" on a new application.
 * Returns the refreshed user row.
 */
async function autoApproveNewUser(telegramId, bot) {
  const tid = String(telegramId);
  const user = await userService.approveUser(tid);
  const db = getDatabase();
  await db.exec(
    "UPDATE applications SET status = ? WHERE telegram_id = ? AND status = ?",
    ["approved", tid, "pending"],
  );

  try {
    const referralService = require("./referralService");
    await referralService.activateInvitationOnApprove(tid, bot);
  } catch (error) {
    logger.error(
      "ENTRY_APPROVAL",
      `Invitation activate error for ${tid}: ${error.message}`,
    );
  }

  await notificationService.notifyUserApproved(tid);
  logger.info("ENTRY_APPROVAL", `Auto-approved new user ${tid} (entry approval OFF)`);
  return user;
}

module.exports = {
  ENTRY_APPROVAL_SETTING_KEY,
  isEntryApprovalEnabled,
  setEntryApprovalEnabled,
  countPendingApplications,
  autoApproveNewUser,
};

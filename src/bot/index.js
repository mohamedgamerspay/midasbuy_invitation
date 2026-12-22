const TelegramBot = require("node-telegram-bot-api");
const { getDatabase } = require("../database/db");
const { initializeNewTables } = require("../database/migrations-new");
const { createWebhookServer } = require("../webhook/server");
const binanceMonitor = require("../services/binanceMonitor");
const vodafoneMonitor = require("../services/vodafoneMonitor");
const logger = require("../utils/logger");
const { ensureAdminsApproved, notifyAdmins } = require("../utils/notifyAdmins");
const linkQueueService = require("../services/linkQueueService");

const BOT_NAME = "Telegram Bot";
const POLLING_INTERVAL_MS = Number(process.env.POLLING_INTERVAL_MS || 1500);
const POLLING_TIMEOUT_SECONDS = Number(
  process.env.POLLING_TIMEOUT_SECONDS || 30,
);
const POLLING_RESTART_MIN_MS = 3000;
const POLLING_RESTART_MAX_MS = 60000;
const POLLING_WATCHDOG_SILENCE_MS = Number(
  process.env.POLLING_WATCHDOG_SILENCE_MS || 3 * 60 * 1000,
);
const POLLING_WATCHDOG_CHECK_MS = Number(
  process.env.POLLING_WATCHDOG_CHECK_MS || 15000,
);
// A 409 means another process is/was actively holding the getUpdates
// connection for this token. Retrying instantly (like the library's default
// 1.5s loop does) just re-collides with the other side while it's still
// draining. Cooling down first gives that connection time to fully close.
const POLLING_CONFLICT_COOLDOWN_MS = Number(
  process.env.POLLING_CONFLICT_COOLDOWN_MS || 15000,
);
const POLLING_ALLOWED_UPDATES = ["message", "callback_query", "edited_message"];

// Shared by the rate-limit, conflict, and watchdog recovery paths so that
// only one restart sequence can ever be in flight at a time.
let pollingRestartTimer = null;
let pollingRestartInProgress = false;
let pollingRestartAttempts = 0;
let lastPollingErrorLogAt = 0;
let lastConflictNotifyAt = 0;
let pollingWatchdogTimer = null;
let lastPollingAttemptAt = 0;
let shuttingDown = false;

function section(title) {
  console.log("\n" + "═".repeat(60));
  console.log(`🚀 ${BOT_NAME}`);
  console.log(`📍 ${title}`);
  console.log("═".repeat(60));
}

function footer() {
  console.log("─".repeat(60) + "\n");
}

function validateEnv() {
  if (!process.env.BOT_TOKEN) {
    throw new Error("BOT_TOKEN environment variable is required");
  }
  if (!process.env.MSSQL_CONNECTION_STRING) {
    throw new Error("MSSQL_CONNECTION_STRING environment variable is required");
  }
}

function parseRetryAfterMs(error) {
  const retryAfter =
    error?.response?.body?.parameters?.retry_after ||
    error?.response?.parameters?.retry_after;
  if (retryAfter) return Number(retryAfter) * 1000;

  const match = String(error?.message || "").match(/retry after (\d+)/i);
  return match ? Number(match[1]) * 1000 : null;
}

function isRateLimitPollingError(error) {
  const message = String(error?.message || "");
  const statusCode =
    error?.response?.statusCode ||
    error?.response?.status ||
    error?.response?.body?.error_code;

  return statusCode === 429 || message.includes("429");
}

function isConflictPollingError(error) {
  const message = String(error?.message || "").toLowerCase();
  const statusCode =
    error?.response?.statusCode ||
    error?.response?.status ||
    error?.response?.body?.error_code;

  return (
    statusCode === 409 ||
    message.includes("409") ||
    message.includes("terminated by other getupdates")
  );
}

function getPollingRestartDelay(error) {
  const retryAfterMs = parseRetryAfterMs(error);
  if (retryAfterMs) return retryAfterMs + 1000;

  const exponential = POLLING_RESTART_MIN_MS * 2 ** pollingRestartAttempts;
  return Math.min(exponential, POLLING_RESTART_MAX_MS);
}

async function safelyStopPolling(bot) {
  try {
    await bot.stopPolling({ cancel: true });
  } catch (error) {
    const message = String(error?.message || "");
    if (!message.includes("Polling already stopped")) {
      logger.warn("BOT", `stopPolling skipped: ${message}`);
    }
  }
}

function markPollingAttempt() {
  lastPollingAttemptAt = Date.now();
}

function instrumentPollingAttempts(bot) {
  const polling = bot._polling;
  if (!polling || polling._attemptWatchdogWrapped) return false;
  if (typeof polling._polling !== "function") return false;

  const originalPolling = polling._polling.bind(polling);
  polling._polling = (...args) => {
    markPollingAttempt();
    return originalPolling(...args);
  };
  polling._attemptWatchdogWrapped = true;

  return true;
}

function installPollingAttemptInstrumentation(bot) {
  if (bot._attemptWatchdogStartWrapped) return;

  const originalStartPolling = bot.startPolling.bind(bot);
  bot.startPolling = (...args) => {
    markPollingAttempt();
    const result = originalStartPolling(...args);
    instrumentPollingAttempts(bot);
    return result;
  };
  bot._attemptWatchdogStartWrapped = true;
}

async function forceRestartPolling(bot, reason) {
  if (pollingRestartTimer || pollingRestartInProgress) return;

  pollingRestartInProgress = true;
  logger.warn("BOT", `Forcing polling restart: ${reason}`);

  try {
    await safelyStopPolling(bot);
    markPollingAttempt();
    bot
      .startPolling()
      .catch((error) =>
        logger.error("BOT", `Forced polling restart failed: ${error.message}`),
      );
    pollingRestartAttempts = 0;
    logger.info("BOT", "Polling restart requested");
  } catch (error) {
    logger.error("BOT", `Forced polling restart failed: ${error.message}`);
  } finally {
    pollingRestartInProgress = false;
  }
}

function startPollingWatchdog(bot) {
  installPollingAttemptInstrumentation(bot);

  if (pollingWatchdogTimer) clearInterval(pollingWatchdogTimer);

  pollingWatchdogTimer = setInterval(() => {
    const silentMs = Date.now() - lastPollingAttemptAt;
    if (silentMs < POLLING_WATCHDOG_SILENCE_MS) return;

    forceRestartPolling(
      bot,
      `no polling attempts for ${Math.round(silentMs / 1000)}s`,
    );
  }, POLLING_WATCHDOG_CHECK_MS);
}

function schedulePollingRestart(bot, error) {
  const isConflict = isConflictPollingError(error);
  const isRateLimit = !isConflict && isRateLimitPollingError(error);
  if (!isConflict && !isRateLimit) return;
  if (pollingRestartTimer || pollingRestartInProgress) return;

  const delayMs = isConflict
    ? POLLING_CONFLICT_COOLDOWN_MS
    : getPollingRestartDelay(error);
  pollingRestartAttempts += 1;

  logger.warn(
    "BOT",
    `Polling will restart in ${Math.ceil(delayMs / 1000)}s after: ${error.message}`,
  );

  if (isConflict) {
    const now = Date.now();
    if (now - lastConflictNotifyAt > POLLING_CONFLICT_COOLDOWN_MS) {
      lastConflictNotifyAt = now;
    }
  }

  pollingRestartTimer = setTimeout(async () => {
    pollingRestartTimer = null;
    pollingRestartInProgress = true;

    try {
      await safelyStopPolling(bot);
      markPollingAttempt();
      bot
        .startPolling()
        .catch((error) =>
          logger.error("BOT", `Polling restart failed: ${error.message}`),
        );
      pollingRestartAttempts = 0;
      logger.info("BOT", "Polling restart requested");
    } catch (restartError) {
      logger.error("BOT", `Polling restart failed: ${restartError.message}`);
      schedulePollingRestart(bot, restartError);
    } finally {
      pollingRestartInProgress = false;
    }
  }, delayMs);
}

function registerPollingRecovery(bot) {
  bot.on("error", (error) => {
    logger.error("BOT", `Bot error: ${error.message}`);
  });

  bot.on("polling_error", (error) => {
    const now = Date.now();
    if (now - lastPollingErrorLogAt > 5000) {
      console.log("Polling error occurred");
      logger.error("BOT", error.message);
      lastPollingErrorLogAt = now;
    } else {
      logger.warn("BOT", `Polling error suppressed: ${error.message}`);
    }

    schedulePollingRestart(bot, error);
  });
}

function registerGracefulShutdown(_bot) {
  // Signal ownership lives in index.js so login Chrome / pools are killed
  // before process.exit. Only mark the local flag so polling recovery stops.
  const mark = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (pollingWatchdogTimer) clearInterval(pollingWatchdogTimer);
    if (pollingRestartTimer) clearTimeout(pollingRestartTimer);
    logger.warn("BOT", `Received ${signal} — app shutdown owns exit`);
  };
  process.on("SIGINT", () => mark("SIGINT"));
  process.on("SIGTERM", () => mark("SIGTERM"));
}

async function initBot() {
  section("Starting initialization");

  try {
    validateEnv();

    console.log("📦 Initializing database...");
    const db = getDatabase();
    await db.initialize();
    await initializeNewTables(db);
    await linkQueueService.recoverStuckLinks();
    logger.info("STARTUP", "Stuck links recovered");
    const linkFetchQueueService = require("../services/linkFetchQueueService");
    await linkFetchQueueService.recoverStuckProcessing();
    logger.info("STARTUP", "Stuck fetch jobs recovered");
    logger.info("DATABASE", "SQL Server connection ready");
    console.log("✅ Database ready");

    const { primeMaintenanceGuard, registerHardBlockGuard } = require("./middleware");
    await primeMaintenanceGuard();

    footer();

    console.log("⚙️ Creating Telegram bot instance...");
    const bot = new TelegramBot(process.env.BOT_TOKEN, {
      request: {
        timeout: Number(process.env.TELEGRAM_REQUEST_TIMEOUT_MS || 45000),
        agentOptions: { keepAlive: true, family: 4 },
      },
      polling: {
        autoStart: false,
        interval: POLLING_INTERVAL_MS,
        params: {
          timeout: POLLING_TIMEOUT_SECONDS,
          allowed_updates: POLLING_ALLOWED_UPDATES,
        },
      },
    });
    const { installCustomEmoji } = require("../utils/customEmoji");
    installCustomEmoji(bot);
    // Menu / admin control panel buttons only in the private chat, never in groups.
    const { installGroupKeyboardGuard } = require("../utils/groupKeyboardGuard");
    installGroupKeyboardGuard(bot);
    startPollingWatchdog(bot);
    registerPollingRecovery(bot);
    registerGracefulShutdown(bot);
    registerHardBlockGuard(bot);
    // Ignore commands meant for another bot in groups ("/start@OtherBot").
    const { installCommandAddressGuard } = require("../utils/commandAddressGuard");
    installCommandAddressGuard(bot);
    logger.info("BOT", "Bot instance created (polling mode)");

    footer();

    console.log("⚙️ Registering handlers...");
    const userHandlers = require("../handlers/user");
    const adminHandlers = require("../handlers/admin");

    userHandlers.register(bot);
    adminHandlers.register(bot);

    logger.info("HANDLERS", "Admin handlers registered");
    logger.info("HANDLERS", "User handlers registered");
    console.log("✅ All handlers registered");

    footer();

    try {
      await bot.deleteWebHook();
    } catch (error) {
      logger.warn("BOT", `deleteWebhook skipped: ${error.message}`);
    }

    bot.startPolling({ restart: false }).catch((error) => {
      logger.error("BOT", `Polling request failed: ${error.message}`);
    });
    logger.info(
      "BOT",
      `Polling started (interval=${POLLING_INTERVAL_MS}ms, timeout=${POLLING_TIMEOUT_SECONDS}s)`,
    );
    console.log("✅ Single-bot polling mode: user and admin updates receiving");

    footer();

    console.log("🌐 Starting payment webhook server...");
    const webhookPort = process.env.WEBHOOK_PORT || 3000;
    createWebhookServer(webhookPort);
    logger.info(
      "WEBHOOK",
      `🌐 Payment webhook server running on port ${webhookPort}`,
    );
    console.log(`🌐 Payment webhook listening on port ${webhookPort}`);

    footer();

    const notificationService = require("../services/notificationService");
    const adminIds = await ensureAdminsApproved();
    logger.info("BOT", `Admin IDs: ${adminIds.join(", ")}`);
    console.log(`✅ Admin IDs: ${adminIds.join(", ")}`);

    if (adminIds.length > 0) {
      notifyAdmins(
        bot,
        "🚀 Bot started and is now running.\nAll admins have been auto-approved.",
      );
    }

    notificationService.init(bot);

    footer();

    console.log("📢 Initializing deposit monitors...");
    binanceMonitor.init(bot);
    vodafoneMonitor.init(bot);

    const pendingBinance = await db.all(
      `SELECT id FROM deposits WHERE method = 'binance_internal' AND status = 'pending'`,
      [],
    );
    const pendingVodafone = await db.all(
      `SELECT id FROM deposits WHERE method = 'vodafone' AND status = 'pending'`,
      [],
    );

    if (pendingBinance.length > 0) binanceMonitor.start();
    if (pendingVodafone.length > 0) vodafoneMonitor.start();

    logger.info(
      "MONITORS",
      `Binance: ${binanceMonitor.isRunning() ? "running" : "idle"}, Vodafone: ${vodafoneMonitor.isRunning() ? "running" : "idle"}`,
    );
    console.log("✅ Deposit monitors ready");
    require("../services/moneyTrackerSyncService").start();

    footer();

    section("Bot fully initialized 🚀");

    // Attach current reply keyboard to the next natural bot reply per user
    // (no dedicated "menu updated" messages — Telegram has no silent API).
    const menuRefreshService = require("../services/menuRefreshService");
    menuRefreshService.installSilentKeyboardRefresh(bot);

    return bot;
  } catch (error) {
    console.log("❌ Critical initialization error");
    logger.error("INIT", error.message, error);
    footer();
    throw error;
  }
}

module.exports = { initBot };

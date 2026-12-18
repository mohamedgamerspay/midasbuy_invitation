require("dotenv").config();
const logger = require("./src/utils/logger");
const { initBot } = require("./src/bot");
const browserPoolService = require("./src/services/browserPoolService");
const linkFetchWorkerService = require("./src/services/linkFetchWorkerService");
const loginWorker = require("./src/services/loginWorker");

let shuttingDown = false;
let botRef = null;

/** Kill leftover login Chrome only — does NOT freeze the login queue. */
function killLoginChromeNow() {
  try {
    loginWorker._killAllLoginChromeSync?.();
  } catch {}
}

async function gracefulShutdown(bot) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.warn("SHUTDOWN", "Shutdown signal received");
  // Freeze queue + kill Chrome synchronously before any await.
  try {
    loginWorker._forceClosing = true;
  } catch {}
  killLoginChromeNow();
  try {
    await loginWorker.closeAllGenerators().catch(() => {});
    killLoginChromeNow();
    if (bot) await bot.stopPolling({ cancel: true }).catch(() => {});
    await linkFetchWorkerService.stop().catch(() => {});
    await browserPoolService.shutdownPool().catch(() => {});
    killLoginChromeNow();
    logger.success("SHUTDOWN", "Application stopped gracefully");
  } catch (error) {
    logger.error("SHUTDOWN", `Shutdown error: ${error.message}`);
    killLoginChromeNow();
  } finally {
    process.exit(0);
  }
}

function onShutdownSignal() {
  try {
    loginWorker._forceClosing = true;
  } catch {}
  killLoginChromeNow();
  gracefulShutdown(botRef).catch(() => process.exit(1));
}

// Arm before init so Ctrl+C during startup still kills login Chrome and exits.
process.on("SIGINT", onShutdownSignal);
process.on("SIGTERM", onShutdownSignal);

async function main() {
  try {
    console.log("\n");
    console.log("════════════════════════════════════════════════════════════");
    console.log("🚀 MediasBuy Bot");
    console.log("════════════════════════════════════════════════════════════");

    logger.info("SYSTEM", "Starting application...");
    logger.info(
      "SYSTEM",
      `Database: SQL Server (${process.env.MSSQL_CONNECTION_STRING ? "MSSQL_CONNECTION_STRING set" : "MSSQL_CONNECTION_STRING MISSING"})`,
    );

    // Clear leftover login Chrome from a previous crash / bad stop.
    killLoginChromeNow();

    botRef = await initBot();
    logger.success("BOT", "Telegram bot initialized");

    const oneTimeAnnouncements = require("./src/services/oneTimeAnnouncements");
    await oneTimeAnnouncements.prepare();

    logger.info("BROWSER_POOL", "Initializing API visit engine...");
    await browserPoolService.init(botRef);

    // One-time owner messages (each sent once ever, in the background).
    oneTimeAnnouncements
      .runPending(botRef, { poolRunning: browserPoolService.isRunning })
      .catch((error) =>
        logger.error("ANNOUNCE", `runPending failed: ${error.message}`),
      );

    if (browserPoolService.isRunning) {
      const auth = typeof browserPoolService.isPoolReadyForProcessing === "function"
        ? browserPoolService.isPoolReadyForProcessing()
        : false;
      logger.success(
        "BROWSER_POOL",
        auth
          ? "Service ready — probe browser + login workers up, accepting links"
          : "Service starting — login workers minting tokens in background",
      );
    } else {
      logger.warn(
        "BROWSER_POOL",
        "Service down — not enough eligible accounts (run harvest if bind columns empty)",
      );
    }

    logger.info("LINK_FETCH", "Initializing player-ID fetch worker...");
    await linkFetchWorkerService.init(botRef);
    logger.success(
      "LINK_FETCH",
      "Fetch worker running (independent of visit pool)",
    );

    console.log("────────────────────────────────────────────────────────────");
    logger.success("SYSTEM", "Application started successfully");
    console.log("════════════════════════════════════════════════════════════");
    console.log("✅ READY TO ACCEPT REQUESTS");
    console.log("════════════════════════════════════════════════════════════");
    console.log("\n");
  } catch (error) {
    logger.error("STARTUP", `Fatal error: ${error.message}`, error);
    killLoginChromeNow();
    process.exit(1);
  }
}

main();

const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");
const { notifyAdmins } = require("../utils/notifyAdmins");
const settingsService = require("./settingsService");
const { t, tLang } = require("../utils/i18n");
const { replaceMessage, runInBackground } = require("../utils/telegramMessages");
const {
  sendToUser,
  markTelegramUnreachable,
  isTelegramUnreachableError,
  getReachableApprovedUsers,
} = require("../utils/telegramDelivery");
const { AccountStateMachine } = require("./accountStateMachine");
const loginWorker = require("./loginWorker");
const sessionTokenStore = require("./sessionTokenStore");
const probeBrowserService = require("./probeBrowserService");
const helpInfoApi = require("./helpInfoApiService");
const slaveHelpApi = require("./slaveHelpApiService");
const ucCollectService = require("./ucCollectService");
const { cleanSharerName } = require("../utils/sharerName");
const {
  buildVisitDoneMessage,
  buildVisitDoneMessageEn,
} = require("../utils/visitMessageFormat");
const {
  LinkQueueStatuses,
  VisitResultReasons,
  ACCOUNT_USAGE_LIMIT,
  TARGET_SLAVE_HELPS,
  LOGIN_BATCH_SIZE,
  LOGIN_RETRY_MAX,
  MAX_CONCURRENT_LOGINS,
  VISIT_FAIL_MAX,
  SLAVEHELP_BATCH_SIZE,
  SLAVEHELP_MAX_BATCHES,
  VISIT_LOOPS_EXHAUSTED_RETRY_MS,
  HELPINFO_PROBE_MAX_ATTEMPTS,
  SLAVEHELP_CONCURRENCY,
  SLAVEHELP_LAUNCH_STAGGER_MS,
  HELP_VALUE_CHARGE_LABELS,
  BROWSER_POOL_SIZE,
  EXPIRED_TOKEN_REVOKE_INTERVAL_MS,
} = require("../utils/constants");

const DAILY_ACCOUNT_RESET_UTC_HOUR = 16;
const DAILY_ACCOUNT_RESET_UTC_MINUTE = 0;
const DAILY_ACCOUNT_RESET_SETTING_KEY = "account_daily_reset_utc_date";
// Fire the daily reset a little after the boundary so a timer that wakes a
// few ms early can never land on "yesterday" and skip the day.
const DAILY_ACCOUNT_RESET_GRACE_MS = 2000;
// Remembers (across restarts) that users were told the bot is down, so the
// "bot is working again" message still goes out after a restart, and the
// outage message is not sent a second time.
const USER_OUTAGE_NOTICE_SETTING_KEY = "user_outage_notice_sent";

// Safety net: how often the maintenance loop re-checks that today's reset ran.
const DAILY_ACCOUNT_RESET_SAFETY_CHECK_MS = 5 * 60 * 1000;
const MAX_VISIT_CHECK_RESCHEDULE = 30;

/**
 * Visit orchestrator: 2 login browsers + 1 HelpInfo probe browser + SlaveHelp HTTP API.
 * Public API preserved for bot handlers / admin monitoring.
 */
class BrowserPoolService {
  constructor() {
    this.poolSize = BROWSER_POOL_SIZE; // 1 probe (compat field)
    this.tempPoolSize = 0;
    this.tokenTarget = 5000;

    this.isRunning = false;
    this.isStopped = false;
    this._manualStop = false;
    this.bot = null;

    this.isProcessing = false;
    this.linkQueue = [];
    this._activeVisit = null;
    this._cancelledQueueIds = new Map();
    this._abortController = null;

    this.accountStateMachines = new Map();

    this.dailyResetTimer = null;
    this.maintenanceInterval = null;
    this.expiredTokenRevokeTimer = null;
    this._expiredTokenRevokeInProgress = false;
    this._visitCheckTimer = null;
    this._visitCheckDelayMs = null;
    this._visitCheckRescheduleCount = 0;

    this._refillInProgress = false;
    this._refillScheduled = false;
    this._accountStatsCache = null;
    this._accountStatsCacheAt = 0;
    this._recoveryCheckInProgress = false;
    this._maintenanceDeferred = false;
    this._tryReEnableInProgress = false;
    this._accountNameScrapes = new Map();
    this._userOutageBroadcastSent = false;
  }

  async _ensureBindColumns() {
    const db = getDatabase();
    const cols = [
      ["midas_appid", "NVARCHAR(64) NULL"],
      ["openid", "NVARCHAR(128) NULL"],
      ["player_id", "NVARCHAR(128) NULL"],
      ["midas_uid", "NVARCHAR(128) NULL"],
      ["pf", "NVARCHAR(256) NULL"],
      ["zoneid", "NVARCHAR(32) NULL"],
      [
        "visit_fail_count",
        "INT NOT NULL CONSTRAINT DF_accounts_visit_fail_count_runtime DEFAULT 0",
      ],
    ];
    for (const [name, type] of cols) {
      try {
        const exists = await db.one(
          `SELECT 1 AS ok FROM sys.columns
           WHERE object_id = OBJECT_ID('dbo.accounts') AND name = ?`,
          [name],
        );
        if (!exists) {
          await db.execQuiet(`ALTER TABLE dbo.accounts ADD ${name} ${type}`);
          logger.info("BROWSER_POOL", `Added accounts.${name}`);
        }
      } catch (error) {
        logger.warn(
          "BROWSER_POOL",
          `Column ensure ${name}: ${error.message}`,
        );
      }
    }
  }

  // ─────────────────────────────────────────────
  // Init
  // ─────────────────────────────────────────────

  async init(bot) {
    this.bot = bot;
    try {
      await this._loadUserOutageNoticeFlag();
      await this._ensureBindColumns();
      await sessionTokenStore.init();

      loginWorker.setBot(bot);
      loginWorker.setPoolSize(this.tokenTarget);
      loginWorker.setOnTokenSaved(() => {
        if (this.isRunning && !this.isStopped) {
          this._scheduleVisitCheck(500);
        } else if (!this._manualStop) {
          this.tryReEnable().catch((error) =>
            logger.warn(
              "BROWSER_POOL",
              `Restore check after token refresh failed: ${error.message}`,
            ),
          );
        }
      });
      loginWorker.setOnLoginSettled?.(() => {
        if (!this._manualStop && loginWorker._acceptingLogins) {
          this._scheduleTokenRefill();
        }
      });
      loginWorker.setAcceptingLogins(true);

      await probeBrowserService.init();

      this._scheduleDailyAccountReset();
      this._scheduleExpiredTokenRevoke();
      this.maintenanceInterval = setInterval(() => {
        this.maintainPool().catch((e) =>
          logger.error("BROWSER_POOL", `maintain: ${e.message}`),
        );
        this._dailyResetSafetyCheck().catch((e) =>
          logger.error("BROWSER_POOL", `daily reset safety check: ${e.message}`),
        );
      }, 60_000);

      await this._loadQueueFromDb();

      // Catch up a daily reset that was missed while the bot was down or
      // restarting around the reset time. Runs before the eligibility count
      // so a missed reset can't make the pool look empty at startup.
      await this._catchUpDailyAccountReset();

      const eligible = await this._countApiEligibleAccounts();
      const loginEligible = await this._countLoginEligibleAccounts();

      if (loginEligible > 0) {
        loginWorker.setAcceptingLogins(true);
        const needToken = await this._collectMissingTokenLoginCandidates(
          loginWorker.queueSlotsAvailable() || LOGIN_BATCH_SIZE,
        );
        await this._enqueueLoginBatch(needToken, false);
      }

      if (eligible >= SLAVEHELP_BATCH_SIZE && probeBrowserService.isReady()) {
        this.isRunning = true;
        this.isStopped = false;
        logger.success(
          "BROWSER_POOL",
          `API visit engine ready (eligible=${eligible}, probe=up)`,
        );
        if (this.linkQueue.length > 0) {
          this._scheduleVisitCheck(1000);
        }
        // Users were told the bot is down before this restart: tell them it
        // works again (only if that outage notice was really sent).
        this._broadcastUserBackOnlineInBackground();
      } else if (eligible < SLAVEHELP_BATCH_SIZE) {
        await this.handleServiceDown(
          `Insufficient eligible API accounts (${eligible}/${SLAVEHELP_BATCH_SIZE})`,
        );
      } else {
        this.isRunning = false;
        this.isStopped = true;
        logger.warn(
          "BROWSER_POOL",
          `Visit service down — probe browser unavailable (eligible API accounts=${eligible}).`,
        );
      }
    } catch (error) {
      logger.error("BROWSER_POOL", `init failed: ${error.message}`, error);
      this.isRunning = false;
      this.isStopped = true;
    }
  }

  async _loadQueueFromDb() {
    const db = getDatabase();
    const pendingLinks = await db.all(
      `SELECT * FROM link_queue WHERE status = ? ORDER BY created_at ASC`,
      [LinkQueueStatuses.PENDING],
    );
    const retryingLinks = await db.all(
      `SELECT * FROM link_queue WHERE status IN (?, ?) ORDER BY created_at ASC`,
      [LinkQueueStatuses.RETRYING, LinkQueueStatuses.PAUSED],
    );
    this.linkQueue = [];
    for (const link of pendingLinks) {
      this.linkQueue.push(this._queueItemFromDbRow(link));
    }
    for (const link of retryingLinks) {
      this.linkQueue.push({
        ...this._queueItemFromDbRow(link),
        isPausedRetry: true,
      });
    }
    if (this.linkQueue.length) {
      logger.info(
        "BROWSER_POOL",
        `Loaded ${this.linkQueue.length} link(s) from DB queue`,
      );
    }
  }

  _queueItemFromDbRow(link) {
    let visitedAccountIds = [];
    try {
      const parsed = JSON.parse(link.verified_account_ids || "[]");
      if (Array.isArray(parsed)) {
        visitedAccountIds = parsed.map(String).filter(Boolean);
      }
    } catch {
      visitedAccountIds = [];
    }
    return {
      queueId: Number(link.id),
      linkUrl: link.link_url,
      userId: Number(link.user_id),
      skipDecrement: Boolean(link.skip_decrement),
      chatId: link.chat_id || null,
      messageId: link.message_id || null,
      visitedAccountIds,
      accountName: link.account_name || null,
    };
  }

  // ─────────────────────────────────────────────
  // Queue API
  // ─────────────────────────────────────────────

  async addToQueue(
    queueId,
    linkUrl,
    userId,
    skipDecrement = false,
    chatId = null,
    messageId = null,
  ) {
    // Maintenance blocks non-admin intake earlier (middleware / link handler /
    // linkQueueService). Admins must still be able to enqueue and process.
    this.linkQueue.push({
      queueId: Number(queueId),
      linkUrl,
      userId: Number(userId),
      skipDecrement: Boolean(skipDecrement),
      chatId,
      messageId,
      visitedAccountIds: [],
      accountName: null,
    });

    if (chatId && messageId) {
      const db = getDatabase();
      await db.exec(
        "UPDATE link_queue SET chat_id = ?, message_id = ? WHERE id = ?",
        [chatId, messageId, queueId],
      );
    }

    if (this.bot) {
      setImmediate(() => {
        this._refreshQueuePositionMessages().catch((error) => {
          logger.warn(
            "BROWSER_POOL",
            `Queue refresh after add failed: ${error.message}`,
          );
        });
      });
    }

    const scrapePromise = this._scrapeAccountNameForQueue(queueId, linkUrl);
    scrapePromise.catch((error) => {
      logger.warn(
        "BROWSER_POOL",
        `Account name scrape failed for #${queueId}: ${error.message}`,
      );
    });

    if (!this.isRunning && !this.isProcessing) {
      await this.tryReEnable();
    }

    if (!this.isProcessing && this.isRunning) {
      if (await this.isReadyToProcessLink()) {
        this._scheduleVisitCheck(0);
      } else {
        this._scheduleVisitCheck(5000);
      }
    }

    return { added: true };
  }

  async attachQueueMessage(queueId, chatId, messageId) {
    if (!queueId || !chatId || !messageId) return;
    const db = getDatabase();
    await db.exec(
      "UPDATE link_queue SET chat_id = ?, message_id = ? WHERE id = ?",
      [chatId, messageId, queueId],
    );
    const item = this.linkQueue.find((q) => Number(q.queueId) === Number(queueId));
    if (item) {
      item.chatId = chatId;
      item.messageId = messageId;
    }
  }

  async _scrapeAccountNameForQueue(queueId, linkUrl) {
    const key = Number(queueId);
    const existing = this._accountNameScrapes.get(key);
    if (existing) return existing;

    const promise = this._scrapeAccountNameForQueueNow(queueId, linkUrl)
      .finally(() => {
        if (this._accountNameScrapes.get(key) === promise) {
          this._accountNameScrapes.delete(key);
        }
      });
    this._accountNameScrapes.set(key, promise);
    return promise;
  }

  _applyAccountName(visitContext, name) {
    const trimmed = cleanSharerName(name);
    if (!trimmed || trimmed === "-") return null;
    if (visitContext) {
      visitContext.helpMeta = visitContext.helpMeta || {};
      visitContext.helpMeta.accountName = trimmed;
      const queued = this.linkQueue.find(
        (q) => Number(q.queueId) === Number(visitContext.queueId),
      );
      if (queued) queued.accountName = trimmed;
    }
    return trimmed;
  }

  async _scrapeAccountNameForQueueNow(queueId, linkUrl) {
    const captured = await probeBrowserService.captureSharerNameLoggedOut(linkUrl);
    const name = cleanSharerName(captured?.account_name);
    if (!name) return null;
    await ucCollectService.persistHelpMeta(queueId, { accountName: name });
    const queued = this.linkQueue.find(
      (q) => Number(q.queueId) === Number(queueId),
    );
    if (queued) queued.accountName = name;
    if (
      Number(this._activeVisit?.queueId) === Number(queueId) &&
      this._activeVisit?.visitContext
    ) {
      this._applyAccountName(this._activeVisit.visitContext, name);
    }
    logger.info("BROWSER_POOL", `Link #${queueId}: account name="${name}"`);
    return name;
  }

  removeFromQueue(queueId, options = {}) {
    const refreshPositions = options.refreshPositions !== false;
    const index = this.linkQueue.findIndex(
      (q) => Number(q.queueId) === Number(queueId),
    );
    if (index !== -1) {
      this.linkQueue.splice(index, 1);
    }
    if (refreshPositions && this.bot) {
      setImmediate(() => {
        this._refreshQueuePositionMessages().catch(() => { });
      });
    }
  }

  isPoolBrowsersReady() {
    return this.isRunning && !this.isStopped && probeBrowserService.isReady();
  }

  isPoolReadyForProcessing() {
    return this.isPoolBrowsersReady();
  }

  async isReadyToProcessLink() {
    if (!this.isRunning || this.isStopped) return false;
    if (!probeBrowserService.isReady()) return false;
    const eligible = await this._countApiEligibleAccounts();
    return eligible >= SLAVEHELP_BATCH_SIZE;
  }

  getQueueWaitState() {
    const authenticated = probeBrowserService.isReady() ? 1 : 0;
    const activeLogins = loginWorker.getActiveLogins();
    const loginQueueSize = loginWorker.getQueueSize();
    const tokenStore = sessionTokenStore.count();
    const vars = {
      authenticated: String(authenticated),
      poolSize: "1",
      physical: String(authenticated),
      activeLogins: String(activeLogins),
      loginQueueSize: String(loginQueueSize),
      tokenStore: String(tokenStore),
    };

    if (this.isProcessing) {
      return { key: "link.queue_status_busy", vars };
    }
    if (!probeBrowserService.isReady() && activeLogins + loginQueueSize > 0) {
      return { key: "link.queue_status_logging_in", vars };
    }
    if (!probeBrowserService.isReady()) {
      return { key: "link.queue_status_preparing", vars };
    }
    return { key: "link.queue_status_ready", vars };
  }

  // ─────────────────────────────────────────────
  // Admin cancel
  // ─────────────────────────────────────────────

  async cancelLinkByAdmin(queueId, mode, adminId = null) {
    const db = getDatabase();
    const link = await db.one(
      `SELECT l.*, u.telegram_id, u.username
       FROM link_queue l
       JOIN users u ON u.id = l.user_id
       WHERE l.id = ?`,
      [queueId],
    );

    if (!link) return { success: false, reason: "NOT_FOUND" };
    if (link.status === LinkQueueStatuses.CANCELLED) {
      return { success: false, reason: "ALREADY_CANCELLED" };
    }
    if (
      ![
        LinkQueueStatuses.PENDING,
        LinkQueueStatuses.RETRYING,
        LinkQueueStatuses.PAUSED,
        LinkQueueStatuses.PROCESSING,
      ].includes(link.status)
    ) {
      return { success: false, reason: "NOT_CANCELLABLE", status: link.status };
    }

    if (mode === "deduct" && !link.skip_decrement && !link.decrement_applied) {
      await this._debitLinkOnComplete(link.user_id, queueId, false);
      link.decrement_applied = 1;
    }

    this._cancelledQueueIds.set(Number(queueId), { mode, adminId });
    this.removeFromQueue(Number(queueId), { refreshPositions: false });

    if (link.status === LinkQueueStatuses.PROCESSING) {
      try {
        this._abortController?.abort();
      } catch { }
      await probeBrowserService.abort();
    }

    await db.exec(
      "UPDATE link_queue SET status = ?, completed_at = SYSUTCDATETIME() WHERE id = ?",
      [LinkQueueStatuses.CANCELLED, queueId],
    );
    await db.exec(
      "UPDATE link_usage_detailed SET status = ?, completed_at = SYSUTCDATETIME() WHERE queue_id = ?",
      [LinkQueueStatuses.CANCELLED, queueId],
    );
    await this._refreshQueuePositionMessages();
    await this._notifyUserLinkAdminCancelled(link, mode);

    this._notifyAdminsBackground(
      `❌ <b>Link Cancelled by Admin</b>\n\n` +
      `Link ID: <b>#${queueId}</b>\n` +
      `User: @${link.username || link.telegram_id} (ID: <code>${link.telegram_id}</code>)\n` +
      `Billing: <b>${mode === "deduct" ? "Deduct" : "No debit"}</b>\n` +
      `Previous status: <b>${link.status}</b>`,
    );

    this._scheduleTokenRefill();
    return { success: true, previousStatus: link.status };
  }

  async _notifyUserLinkAdminCancelled(link, mode) {
    if (!this.bot || !link?.telegram_id) return;
    const msg = await t(link.telegram_id, "link.admin_cancelled", {
      action: mode === "deduct" ? "deducted" : "cancelled",
    });
    const targetChatId = link.chat_id || link.telegram_id;
    try {
      if (link.message_id) {
        await replaceMessage(this.bot, {
          chatId: targetChatId,
          messageId: link.message_id,
          text: msg,
          options: { parse_mode: "HTML" },
        });
      } else {
        await sendToUser(this.bot, link.telegram_id, msg, {
          parse_mode: "HTML",
        });
      }
    } catch (error) {
      logger.warn(
        "BROWSER_POOL",
        `Admin cancel notify failed for #${link.id}: ${error.message}`,
      );
    }
  }

  // ─────────────────────────────────────────────
  // Scheduling / processNextLink
  // ─────────────────────────────────────────────

  _scheduleVisitCheck(delayMs = 0) {
    let effectiveDelay = Math.max(0, Number(delayMs) || 0);
    const peek = this.linkQueue[0];
    if (peek?.notBefore) {
      const notBeforeWait = Math.max(0, peek.notBefore - Date.now());
      effectiveDelay = Math.max(effectiveDelay, notBeforeWait);
    }

    if (this._visitCheckTimer) {
      if (
        this._visitCheckDelayMs != null &&
        effectiveDelay >= this._visitCheckDelayMs
      ) {
        return;
      }
      clearTimeout(this._visitCheckTimer);
      this._visitCheckTimer = null;
      this._visitCheckDelayMs = null;
    }

    this._visitCheckDelayMs = effectiveDelay;
    this._visitCheckTimer = setTimeout(() => {
      this._visitCheckTimer = null;
      this._visitCheckDelayMs = null;
      if (this.isPoolReadyForProcessing()) {
        this._visitCheckRescheduleCount = 0;
        this.processNextLink();
      } else if (this.linkQueue.length > 0 && this.isRunning) {
        this._visitCheckRescheduleCount++;
        if (this._visitCheckRescheduleCount > MAX_VISIT_CHECK_RESCHEDULE) {
          this._visitCheckRescheduleCount = 0;
          this.handleServiceDown("Probe/engine failed to become ready");
          return;
        }
        this._scheduleTokenRefill();
        this._scheduleVisitCheck(10000);
      }
    }, effectiveDelay);
  }

  async processNextLink() {
    let currentItem = null;
    let visitContext = null;
    try {
      // Do not pause the visit engine during maintenance — admins may still
      // submit/process links. Non-admin intake is blocked earlier.

      if (!this.isRunning) {
        await this.tryReEnable();
        if (!this.isRunning) return;
      }
      if (this.isProcessing) return;

      const peek = this.linkQueue[0];
      if (peek?.notBefore && Date.now() < peek.notBefore) {
        this._scheduleVisitCheck(Math.max(500, peek.notBefore - Date.now()));
        return;
      }

      if (!(await this._canDbCoverFullLink())) {
        const under = await this._countApiEligibleAccounts();
        await this.handleServiceDown(
          `Insufficient eligible API accounts (${under}/${SLAVEHELP_BATCH_SIZE})`,
        );
        return;
      }

      if (!(await this.isReadyToProcessLink())) {
        await probeBrowserService.ensureAlive().catch(() => { });
        if (!(await this.isReadyToProcessLink())) {
          this._scheduleVisitCheck(10000);
          return;
        }
      }

      currentItem = this.linkQueue.length > 0 ? this.linkQueue.shift() : null;
      if (!currentItem) {
        this.isProcessing = false;
        return;
      }

      const {
        queueId,
        linkUrl,
        userId,
        skipDecrement,
        chatId,
        messageId,
        visitedAccountIds: existingVisitedIds,
        isPausedRetry,
      } = currentItem;

      const db = getDatabase();
      const currentStatus = await db.one(
        "SELECT status FROM link_queue WHERE id = ?",
        [queueId],
      );
      if (
        !currentStatus ||
        currentStatus.status === LinkQueueStatuses.CANCELLED
      ) {
        currentItem = null;
        if (this.linkQueue.length > 0) this._scheduleVisitCheck(1000);
        return;
      }

      this.isProcessing = true;

      await db.exec("UPDATE link_queue SET status = ? WHERE id = ?", [
        LinkQueueStatuses.PROCESSING,
        queueId,
      ]);

      if (isPausedRetry) {
        await db.exec(
          "UPDATE link_usage_detailed SET status = ?, started_at = SYSUTCDATETIME() WHERE queue_id = ?",
          [LinkQueueStatuses.PROCESSING, queueId],
        );
      } else {
        await db.exec(
          "INSERT INTO link_usage_detailed (user_id, queue_id, link_url, status, total_visits_needed, started_at) VALUES (?, ?, ?, ?, ?, SYSUTCDATETIME())",
          [
            userId,
            queueId,
            linkUrl,
            LinkQueueStatuses.PROCESSING,
            TARGET_SLAVE_HELPS,
          ],
        );
      }

      let resolvedChatId = chatId;
      let resolvedMessageId = messageId;
      if (resolvedChatId && !resolvedMessageId) {
        for (let i = 0; i < 40 && !resolvedMessageId; i++) {
          const row = await db.one(
            "SELECT chat_id, message_id FROM link_queue WHERE id = ?",
            [queueId],
          );
          if (row?.message_id) {
            resolvedChatId = row.chat_id || resolvedChatId;
            resolvedMessageId = row.message_id;
            break;
          }
          await this._waitMs(50);
        }
      }

      const visitedAccountIds = new Set(
        (existingVisitedIds || []).map(String),
      );

      let visitContextHelpSeed = {
        accountName: currentItem.accountName || null,
        provideOpenid: null,
        customerPlayerId: null,
        mpHelpId: null,
      };

      // Always merge DB-verified IDs so retry/paused never reuses prior helpers
      try {
        const verifiedRow = await db.one(
          "SELECT verified_account_ids, account_name, provide_openid, customer_player_id, mp_help_id FROM link_queue WHERE id = ?",
          [queueId],
        );
        const parsed = JSON.parse(verifiedRow?.verified_account_ids || "[]");
        if (Array.isArray(parsed)) {
          for (const id of parsed) {
            if (id != null && String(id)) visitedAccountIds.add(String(id));
          }
        }
        visitContextHelpSeed = {
          accountName:
            verifiedRow?.account_name || currentItem.accountName || null,
          provideOpenid: verifiedRow?.provide_openid || null,
          customerPlayerId: verifiedRow?.customer_player_id || null,
          mpHelpId: verifiedRow?.mp_help_id || null,
        };
        if (visitContextHelpSeed.accountName) {
          currentItem.accountName = visitContextHelpSeed.accountName;
        }
      } catch { }

      visitContext = {
        queueId,
        linkUrl,
        userId,
        skipDecrement,
        chatId: resolvedChatId,
        messageId: resolvedMessageId,
        processingStartedAt: Date.now(),
        visitedAccountIds,
        slaveHelpAccountIds: new Set(),
        isPausedRetry: Boolean(isPausedRetry),
        helpMeta: {
          customerPlayerId: visitContextHelpSeed.customerPlayerId,
          provideOpenid: visitContextHelpSeed.provideOpenid,
          mpHelpId: visitContextHelpSeed.mpHelpId,
          helpValue: null,
          chargeLabel: null,
          accountName: visitContextHelpSeed.accountName,
        },
      };

      await this._notifyProcessingStarted(visitContext);
      setImmediate(() => {
        this._refreshQueuePositionMessages().catch(() => { });
      });

      this._abortController = new AbortController();
      this._activeVisit = { queueId, linkUrl, visitContext };

      const result = await this.executeVisit(visitContext);

      this.isProcessing = false;
      this._activeVisit = null;
      this._abortController = null;
      currentItem = null;

      const latestStatus = await db.one(
        "SELECT status FROM link_queue WHERE id = ?",
        [queueId],
      );
      if (latestStatus?.status !== LinkQueueStatuses.CANCELLED) {
        await this._handleVisitResult(result, visitContext);
        if (result.status !== LinkQueueStatuses.PAUSED) {
          setImmediate(() => {
            this._refreshQueuePositionMessages().catch(() => { });
          });
        }
        if (
          result.status === LinkQueueStatuses.COMPLETED &&
          this.linkQueue.length > 0 &&
          this.isRunning
        ) {
          this._scheduleVisitCheck(50);
        }
      }

      this._scheduleTokenRefill();
      if (this.linkQueue.length > 0 && this.isRunning && !this.isProcessing) {
        this._scheduleVisitCheck(500);
      }
    } catch (error) {
      logger.error("BROWSER_POOL", `processNextLink error: ${error.message}`, error);
      this.isProcessing = false;
      this._activeVisit = null;
      this._abortController = null;
      if (currentItem) {
        this.linkQueue.unshift(currentItem);
      }
      this._scheduleVisitCheck(5000);
    }
  }

  _isVisitCancelled(queueId) {
    return this._cancelledQueueIds.has(Number(queueId));
  }

  // ─────────────────────────────────────────────
  // executeVisit — HelpInfo gate + SlaveHelp waves until TARGET_SLAVE_HELPS
  // Already at target → completed + alreadyDone (no debit)
  // ─────────────────────────────────────────────

  async executeVisit(visitContext) {
    const { queueId, linkUrl } = visitContext;

    if (this._isVisitCancelled(queueId)) {
      return {
        status: LinkQueueStatuses.CANCELLED,
        reason: "ADMIN_CANCELLED",
        slaveHelpCount: 0,
        visitedAccountIds: [...visitContext.visitedAccountIds],
      };
    }

    // 1) Probe HelpInfo (max 2 accounts)
    const probe = await this._probeHelpInfo(visitContext);
    if (this._isVisitCancelled(queueId)) {
      return {
        status: LinkQueueStatuses.CANCELLED,
        reason: "ADMIN_CANCELLED",
        slaveHelpCount: 0,
        visitedAccountIds: [...visitContext.visitedAccountIds],
      };
    }

    if (!probe.ok) {
      if (probe.reason === "MISSING_MP_HELP_ID") {
        return {
          status: LinkQueueStatuses.FAILED,
          reason: VisitResultReasons.UNKNOWN_ERROR,
          slaveHelpCount: 0,
          progress: {
            mp_help_count: probe.mp_help_count || 0,
            mp_help_count_max: TARGET_SLAVE_HELPS,
          },
          visitedAccountIds: [...visitContext.visitedAccountIds],
        };
      }
      return {
        status: LinkQueueStatuses.EXPIRED,
        reason: VisitResultReasons.HELPINFO_NOT_RECEIVED,
        slaveHelpCount: 0,
        progress: { mp_help_count: 0, mp_help_count_max: TARGET_SLAVE_HELPS },
        visitedAccountIds: [...visitContext.visitedAccountIds],
      };
    }

    const mpHelpId = probe.mp_help_id;
    let mpHelpCount = Number(probe.mp_help_count || 0);

    const previousName =
      visitContext.helpMeta?.accountName ||
      this.linkQueue.find((q) => Number(q.queueId) === Number(queueId))
        ?.accountName ||
      null;
    visitContext.helpInfoAccount = probe.probeAccount || null;
    visitContext.helpInfoFromData = probe.fromData || null;
    visitContext.mpHelpId = mpHelpId;

    visitContext.helpMeta = {
      customerPlayerId: probe.customer_player_id || null,
      provideOpenid: probe.provide_openid || null,
      mpHelpId,
      helpValue: probe.help_value ?? null,
      chargeLabel: this._chargeLabelFromHelpValue(probe.help_value),
      accountName:
        probe.account_name ||
        visitContext.helpMeta?.accountName ||
        previousName ||
        null,
    };
    await ucCollectService
      .persistHelpMeta(queueId, visitContext.helpMeta)
      .catch(() => { });

    logger.info(
      "BROWSER_POOL",
      `Link #${queueId}: help meta player=${visitContext.helpMeta.customerPlayerId || "-"} ` +
      `value=${visitContext.helpMeta.helpValue ?? "-"} ` +
      `charge=${visitContext.helpMeta.chargeLabel || "-"} ` +
      `name=${visitContext.helpMeta.accountName || "-"} ` +
      `count=${mpHelpCount}/${TARGET_SLAVE_HELPS}`,
    );

    // Already at/over target before we help — finish without debit
    if (mpHelpCount >= TARGET_SLAVE_HELPS) {
      logger.info(
        "BROWSER_POOL",
        `Link #${queueId}: already at target (${mpHelpCount}/${TARGET_SLAVE_HELPS}) — no SlaveHelp`,
      );
      return {
        status: LinkQueueStatuses.COMPLETED,
        alreadyDone: true,
        reason: VisitResultReasons.ALREADY_AT_TARGET,
        slaveHelpCount: 0,
        progress: {
          mp_help_count: Math.max(mpHelpCount, TARGET_SLAVE_HELPS),
          mp_help_count_max: TARGET_SLAVE_HELPS,
        },
        visitedAccountIds: [...visitContext.visitedAccountIds],
        helpMeta: visitContext.helpMeta,
      };
    }

    let wavesRun = 0;
    let totalOk = 0;

    // Up to SLAVEHELP_MAX_BATCHES loops; each loop uses remaining visits needed.
    // If the target is still not reached, fail this attempt and retry later.
    while (wavesRun < SLAVEHELP_MAX_BATCHES) {
      if (this._isVisitCancelled(queueId)) {
        return {
          status: LinkQueueStatuses.CANCELLED,
          reason: "ADMIN_CANCELLED",
          slaveHelpCount: totalOk,
          progress: {
            mp_help_count: mpHelpCount,
            mp_help_count_max: TARGET_SLAVE_HELPS,
          },
          visitedAccountIds: [...visitContext.visitedAccountIds],
          helpMeta: visitContext.helpMeta,
        };
      }

      const needed = Math.max(TARGET_SLAVE_HELPS - mpHelpCount, 0);
      if (needed <= 0) {
        break;
      }

      const batch = await this._pickSlaveHelpBatch(
        visitContext.visitedAccountIds,
        needed,
      );

      if (batch.length === 0) {
        logger.warn(
          "BROWSER_POOL",
          `Link #${queueId}: no unused eligible accounts (progress=${mpHelpCount}/${TARGET_SLAVE_HELPS}, needed=${needed}) — failing`,
        );
        return {
          status: LinkQueueStatuses.FAILED,
          reason: VisitResultReasons.INSUFFICIENT_ACCOUNTS,
          slaveHelpCount: totalOk,
          progress: {
            mp_help_count: mpHelpCount,
            mp_help_count_max: TARGET_SLAVE_HELPS,
          },
          visitedAccountIds: [...visitContext.visitedAccountIds],
          helpMeta: visitContext.helpMeta,
        };
      }

      wavesRun += 1;
      logger.info(
        "BROWSER_POOL",
        `Link #${queueId}: SlaveHelp loop ${wavesRun}/${SLAVEHELP_MAX_BATCHES} size=${batch.length}/${needed} remaining=${needed} (helpInfo=${mpHelpCount}/${TARGET_SLAVE_HELPS})`,
      );

      const batchResult = await this._runSlaveHelpBatch(
        visitContext,
        batch,
        mpHelpId,
        mpHelpCount,
        0,
        TARGET_SLAVE_HELPS,
      );

      await this._applyBatchOutcomes(batchResult.outcomes);
      totalOk += batchResult.okCount;

      if (batchResult.helpExpired) {
        logger.warn(
          "BROWSER_POOL",
          `Link #${queueId}: SlaveHelp 2041021 help expire — stopping without account penalties or retry (progress=${mpHelpCount}/${TARGET_SLAVE_HELPS})`,
        );
        return {
          status: LinkQueueStatuses.EXPIRED,
          reason: VisitResultReasons.HELP_EXPIRED,
          slaveHelpCount: totalOk,
          progress: {
            mp_help_count: mpHelpCount,
            mp_help_count_max: TARGET_SLAVE_HELPS,
          },
          visitedAccountIds: [...visitContext.visitedAccountIds],
          helpMeta: visitContext.helpMeta,
        };
      }

      await this._persistVisitedAccountIds(visitContext).catch((e) =>
        logger.warn(
          "BROWSER_POOL",
          `Persist visited IDs warn: ${e.message}`,
        ),
      );

      // Re-check real progress via HelpInfo (source of truth)
      const refreshed = await this._refreshHelpInfoCount(visitContext, mpHelpId);
      if (refreshed.ok) {
        mpHelpCount = Number(refreshed.mp_help_count || 0);
        if (refreshed.customer_player_id) {
          visitContext.helpMeta.customerPlayerId = refreshed.customer_player_id;
        }
        if (refreshed.provide_openid) {
          visitContext.helpMeta.provideOpenid = refreshed.provide_openid;
        }
        if (refreshed.mp_help_id) {
          visitContext.helpMeta.mpHelpId = refreshed.mp_help_id;
        }
        if (refreshed.account_name) {
          visitContext.helpMeta.accountName = refreshed.account_name;
        }
        if (refreshed.help_value != null) {
          visitContext.helpMeta.helpValue = refreshed.help_value;
          visitContext.helpMeta.chargeLabel = this._chargeLabelFromHelpValue(
            refreshed.help_value,
          );
        }
        logger.info(
          "BROWSER_POOL",
          `Link #${queueId}: HelpInfo refresh count=${mpHelpCount}/${TARGET_SLAVE_HELPS}` +
          (batchResult.helpMax ? " (help_max seen in wave)" : ""),
        );
      } else if (batchResult.helpMax) {
        // HelpInfo refresh failed but Midas signaled help_max — treat as fully done
        logger.warn(
          "BROWSER_POOL",
          `Link #${queueId}: HelpInfo refresh failed after help_max — completing target`,
        );
        mpHelpCount = TARGET_SLAVE_HELPS;
      } else {
        // Fall back to estimated progress so we don't spin forever on bad refresh
        const estimated = Math.min(
          mpHelpCount + batchResult.okCount,
          TARGET_SLAVE_HELPS,
        );
        logger.warn(
          "BROWSER_POOL",
          `Link #${queueId}: HelpInfo refresh failed (${refreshed.reason || "unknown"}) — using estimate ${estimated}`,
        );
        mpHelpCount = estimated;
      }

      if (mpHelpCount >= TARGET_SLAVE_HELPS) {
        logger.success(
          "BROWSER_POOL",
          `Link #${queueId}: target reached ${mpHelpCount}/${TARGET_SLAVE_HELPS} after ${wavesRun} loop(s)`,
        );
        return {
          status: LinkQueueStatuses.COMPLETED,
          slaveHelpCount: totalOk,
          progress: {
            mp_help_count: mpHelpCount,
            mp_help_count_max: TARGET_SLAVE_HELPS,
          },
          visitedAccountIds: [...visitContext.visitedAccountIds],
          helpMeta: visitContext.helpMeta,
        };
      }
    }

    if (mpHelpCount >= TARGET_SLAVE_HELPS) {
      return {
        status: LinkQueueStatuses.COMPLETED,
        slaveHelpCount: totalOk,
        progress: {
          mp_help_count: mpHelpCount,
          mp_help_count_max: TARGET_SLAVE_HELPS,
        },
        visitedAccountIds: [...visitContext.visitedAccountIds],
        helpMeta: visitContext.helpMeta,
      };
    }

    logger.warn(
      "BROWSER_POOL",
      `Link #${queueId}: still ${mpHelpCount}/${TARGET_SLAVE_HELPS} after ${wavesRun} loop(s) — failing, retry later`,
    );
    return {
      status: LinkQueueStatuses.PAUSED,
      reason: VisitResultReasons.HELP_MAX_NOT_REACHED,
      slaveHelpCount: totalOk,
      retryDelayMs: VISIT_LOOPS_EXHAUSTED_RETRY_MS,
      progress: {
        mp_help_count: mpHelpCount,
        mp_help_count_max: TARGET_SLAVE_HELPS,
      },
      visitedAccountIds: [...visitContext.visitedAccountIds],
      helpMeta: visitContext.helpMeta,
    };
  }

  /**
   * Re-fetch HelpInfo mp_help_count using a reusable (already-visited) account.
   * Never uses a fresh SlaveHelp-eligible account for this unless no visited token remains.
   */
  async _refreshHelpInfoCount(visitContext, mpHelpId) {
    const signal = this._abortController?.signal;
    const fromData = visitContext.helpInfoFromData || null;

    const tryAccount = async (account) => {
      if (!account?.session_token) return null;
      const api = await helpInfoApi.fetchHelpInfoById(account, mpHelpId, {
        fromData,
        signal,
      });
      if (api.ok) {
        visitContext.helpInfoAccount = account;
        return api;
      }
      if (api.reason === helpInfoApi.RESULT.SESSION_EXPIRED) {
        await this._invalidateSessionsAndRelogin([account]);
      }
      return api;
    };

    // 1) Preferred: account that already probed this link
    if (visitContext.helpInfoAccount) {
      const first = await tryAccount(visitContext.helpInfoAccount);
      if (first?.ok) return first;
    }

    // 2) Any other already-visited account with a live token
    const visitedIds = [...visitContext.visitedAccountIds].map(String);
    if (visitedIds.length) {
      const db = getDatabase();
      const rows = await db.allIn(
        (ph) =>
          `SELECT id, email, status, session_token, session_token_expires_at,
                  midas_appid, openid, player_id, midas_uid, pf, zoneid
           FROM accounts
           WHERE id IN (${ph})
             AND session_token IS NOT NULL
             AND session_token_expires_at > SYSUTCDATETIME()`,
        visitedIds.map(Number).filter((n) => Number.isFinite(n)),
      );
      for (const row of rows || []) {
        if (
          visitContext.helpInfoAccount &&
          String(row.id) === String(visitContext.helpInfoAccount.id)
        ) {
          continue;
        }
        const result = await tryAccount(row);
        if (result?.ok) return result;
      }
    }

    // 3) Last resort: new probe account (mark visited so it never SlaveHelps)
    const probes = await this._pickProbeAccounts(visitContext.visitedAccountIds, 1);
    if (probes.length) {
      const account = probes[0];
      visitContext.visitedAccountIds.add(String(account.id));
      const fromLink = await helpInfoApi.fetchHelpInfoFromLink(
        account,
        visitContext.linkUrl,
        { signal },
      );
      if (fromLink.ok) {
        visitContext.helpInfoAccount = account;
        if (fromLink.fromData) visitContext.helpInfoFromData = fromLink.fromData;
        return fromLink;
      }
      if (fromLink.reason === helpInfoApi.RESULT.SESSION_EXPIRED) {
        await this._invalidateSessionsAndRelogin([account]);
      }
      return fromLink;
    }

    return { ok: false, reason: "NO_PROBE_ACCOUNTS" };
  }

  /**
   * Fire a batch of SlaveHelp requests concurrently (bounded) and collect
   * outcomes for a single bulk DB write. Stops launching new requests once
   * help max is seen (or on cancel/abort).
   */
  async _runSlaveHelpBatch(visitContext, batch, mpHelpId, mpHelpCount, localOkBefore, batchTarget = TARGET_SLAVE_HELPS) {
    const queueId = visitContext.queueId;
    const signal = this._abortController?.signal;
    const fromDataPf = visitContext.helpInfoFromData || null;
    const outcomes = {
      okIds: [],
      recoveryIds: [],
      sessionExpired: [],
      visitFailIds: [],
    };
    let helpMax = false;
    let helpExpired = false;
    let okCount = 0;
    let processed = 0;

    const active = new Set();

    const runOne = async (account) => {
      const result = await slaveHelpApi.sendSlaveHelpWithRetry(account, mpHelpId, {
        signal,
        fromDataPf,
      });
      processed += 1;

      switch (result.kind) {
        case slaveHelpApi.RESULT.OK:
          outcomes.okIds.push(account.id);
          okCount += 1;
          visitContext.slaveHelpAccountIds.add(String(account.id));
          break;
        case slaveHelpApi.RESULT.HELP_MAX:
          helpMax = true;
          break;
        case slaveHelpApi.RESULT.HELP_EXPIRED:
          helpExpired = true;
          break;
        case slaveHelpApi.RESULT.HELP_LIMIT_TODAY:
          outcomes.recoveryIds.push(account.id);
          break;
        case slaveHelpApi.RESULT.SESSION_EXPIRED:
          outcomes.sessionExpired.push(account);
          break;
        default:
          outcomes.visitFailIds.push(account.id);
          break;
      }

      const runningProgress = helpMax
        ? TARGET_SLAVE_HELPS
        : Math.min(mpHelpCount + localOkBefore + okCount, batchTarget);
      const httpStatus = result.httpStatus || "ERR";
      const responseCode = result.result_code ?? result.kind;
      const responseInfo = result.result_info ? ` ${result.result_info}` : "";
      logger.info(
        "SLAVEHELP_API",
        `Link #${queueId} | account #${account.id} | HTTP ${httpStatus} | ${responseCode}${responseInfo} | progress~${runningProgress}/${TARGET_SLAVE_HELPS}`,
      );
    };

    for (const account of batch) {
      if (
        helpMax ||
        helpExpired ||
        this._isVisitCancelled(queueId) ||
        signal?.aborted
      ) {
        break;
      }

      visitContext.visitedAccountIds.add(String(account.id));

      const p = runOne(account)
        .catch((e) => {
          logger.warn(
            "SLAVEHELP_API",
            `Request error account #${account.id}: ${e.message}`,
          );
          outcomes.visitFailIds.push(account.id);
        })
        .finally(() => active.delete(p));
      active.add(p);

      if (active.size >= SLAVEHELP_CONCURRENCY) {
        await Promise.race(active);
      }
      if (
        helpExpired ||
        helpMax ||
        this._isVisitCancelled(queueId) ||
        signal?.aborted
      ) {
        break;
      }
      if (SLAVEHELP_LAUNCH_STAGGER_MS > 0) {
        await this._waitMs(SLAVEHELP_LAUNCH_STAGGER_MS);
      }
    }

    await Promise.allSettled([...active]);
    return { helpMax, helpExpired, okCount, processed, outcomes };
  }

  /**
   * Apply all collected batch side effects in bulk (few queries, not per-account).
   */
  async _applyBatchOutcomes(outcomes) {
    const db = getDatabase();
    const okIds = [...new Set((outcomes.okIds || []).map(Number))];
    const recoveryIds = [...new Set((outcomes.recoveryIds || []).map(Number))];
    const visitFailIds = [...new Set((outcomes.visitFailIds || []).map(Number))];
    const sessionExpired = outcomes.sessionExpired || [];

    // 1) Successful helps → +1 usage; those reaching the limit → recovery
    if (okIds.length) {
      const values = okIds.map(() => "(?)").join(",");
      await db
        .exec(`INSERT INTO account_usage (account_id) VALUES ${values}`, okIds)
        .catch((e) =>
          logger.warn("BROWSER_POOL", `account_usage bulk insert warn: ${e.message}`),
        );
      await db.execIn(
        (ph) => `UPDATE accounts SET usage_count = usage_count + 1 WHERE id IN (${ph})`,
        okIds,
      );
      await db.execIn(
        (ph) =>
          `UPDATE accounts SET status = 'recovery', recovery_started_at = SYSUTCDATETIME()
           WHERE status = 'active' AND usage_count >= ? AND id IN (${ph})`,
        okIds,
        { prefixArgs: [ACCOUNT_USAGE_LIMIT] },
      );
    }

    // 2) Daily limit today → recovery + usage pinned to limit
    if (recoveryIds.length) {
      await db.execIn(
        (ph) =>
          `UPDATE accounts SET status = 'recovery', recovery_started_at = SYSUTCDATETIME(), usage_count = ?
           WHERE id IN (${ph})`,
        recoveryIds,
        { prefixArgs: [ACCOUNT_USAGE_LIMIT] },
      );
      logger.info(
        "BROWSER_POOL",
        `${recoveryIds.length} account(s) → recovery (help limit today)`,
      );
    }

    // 3) Visit failures → +1 visit_fail; those over the max → visit_review
    if (visitFailIds.length) {
      await db.execIn(
        (ph) =>
          `UPDATE accounts SET visit_fail_count = visit_fail_count + 1 WHERE id IN (${ph})`,
        visitFailIds,
      );
      const overRows = await db.allIn(
        (ph) =>
          `SELECT id FROM accounts
           WHERE visit_fail_count >= ? AND status <> 'visit_review' AND id IN (${ph})`,
        visitFailIds,
        { prefixArgs: [VISIT_FAIL_MAX] },
      );
      const overIds = (overRows || []).map((r) => Number(r.id));
      if (overIds.length) {
        await db.execIn(
          (ph) => `UPDATE accounts SET status = 'visit_review' WHERE id IN (${ph})`,
          overIds,
        );
        await sessionTokenStore.removeMany(overIds.map(String));
        logger.warn(
          "BROWSER_POOL",
          `${overIds.length} account(s) → visit_review after ${VISIT_FAIL_MAX} fails`,
        );
      }
    }

    // 4) Expired sessions → clear token + enqueue relogin
    if (sessionExpired.length) {
      await this._invalidateSessionsAndRelogin(sessionExpired);
    }

    if (okIds.length || recoveryIds.length || visitFailIds.length || sessionExpired.length) {
      this._invalidateAccountStatsCache();
    }
  }

  async _probeHelpInfo(visitContext) {
    const probes = await this._pickProbeAccounts(
      visitContext.visitedAccountIds,
      HELPINFO_PROBE_MAX_ATTEMPTS,
    );

    if (!probes.length) {
      return { ok: false, reason: "NO_PROBE_ACCOUNTS" };
    }

    let lastFail = { ok: false, reason: "HELPINFO_NOT_RECEIVED" };

    for (const account of probes) {
      visitContext.visitedAccountIds.add(String(account.id));
      try {
        const apiCaptured = await helpInfoApi.fetchHelpInfoFromLink(
          account,
          visitContext.linkUrl,
        );
        if (apiCaptured.ok) {
          logger.success(
            "BROWSER_POOL",
            `HelpInfo API OK via #${account.id} count=${apiCaptured.mp_help_count} id=${apiCaptured.mp_help_id}` +
            ` player=${apiCaptured.customer_player_id || "-"}` +
            ` help_value=${apiCaptured.help_value ?? "-"}`,
          );
          return { ...apiCaptured, probeAccount: account };
        }

        if (apiCaptured.reason === helpInfoApi.RESULT.SESSION_EXPIRED) {
          lastFail = { ok: false, reason: "HELPINFO_NOT_RECEIVED" };
          await this._invalidateSessionsAndRelogin([account]);
          logger.warn(
            "BROWSER_POOL",
            `HelpInfo API session expired via #${account.id}: token invalidated and relogin queued`,
          );
          continue;
        }

        if (
          apiCaptured.reason &&
          apiCaptured.reason !== helpInfoApi.RESULT.MP_HELP_ID_NOT_RESOLVED
        ) {
          lastFail = { ok: false, reason: "HELPINFO_NOT_RECEIVED" };
          logger.warn(
            "BROWSER_POOL",
            `HelpInfo API miss via #${account.id}: ${apiCaptured.reason}`,
          );
          continue;
        }

        await probeBrowserService.injectSessionToken(
          account.id,
          account.session_token,
        );
        const captured = await probeBrowserService.captureHelpInfo(
          visitContext.linkUrl,
        );
        if (captured.ok) {
          logger.success(
            "BROWSER_POOL",
            `HelpInfo OK via #${account.id} count=${captured.mp_help_count} id=${captured.mp_help_id}` +
            ` player=${captured.customer_player_id || "-"}` +
            ` help_value=${captured.help_value ?? "-"}` +
            ` name=${captured.account_name || "-"}`,
          );
          return { ...captured, probeAccount: account };
        }
        lastFail = captured;
        if (captured.reason === "HELPINFO_NOT_RECEIVED") {
          await this._invalidateSessionsAndRelogin([account]);
          logger.warn(
            "BROWSER_POOL",
            `HelpInfo miss via #${account.id}: token invalidated and relogin queued`,
          );
        } else {
          logger.warn(
            "BROWSER_POOL",
            `HelpInfo miss via #${account.id}: ${captured.reason}`,
          );
        }
        if (captured.reason === "MISSING_MP_HELP_ID") {
          return captured;
        }
      } catch (error) {
        logger.warn(
          "BROWSER_POOL",
          `Probe error #${account.id}: ${error.message}`,
        );
        lastFail = { ok: false, reason: "PROBE_ERROR" };
      }
    }

    return lastFail;
  }

  async _pickProbeAccounts(excludeIds, limit) {
    const db = getDatabase();
    const exclude = [...excludeIds].map(String).filter(Boolean);
    const need = Math.max(1, limit);
    // Over-fetch so visited IDs filtered in JS do not empty a tiny TOP window
    const fetchTop = Math.max(need + exclude.length, need);
    const rows = await db.all(
      `SELECT TOP (${fetchTop})
         id, email, status, session_token, session_token_expires_at,
         midas_appid, openid, player_id, midas_uid, pf, zoneid,
         usage_count, visit_fail_count
       FROM accounts
       WHERE status IN ('active', 'recovery')
         AND session_token IS NOT NULL
         AND session_token_expires_at > SYSUTCDATETIME()
       ORDER BY
         CASE WHEN status = 'active' THEN 0 ELSE 1 END,
         usage_count DESC,
         visit_fail_count ASC,
         id ASC`,
    );
    const out = [];
    for (const row of rows || []) {
      if (exclude.includes(String(row.id))) continue;
      out.push(row);
      if (out.length >= need) break;
    }
    return out;
  }

  async _pickSlaveHelpBatch(excludeIds, limit) {
    const db = getDatabase();
    const exclude = [...excludeIds].map(String).filter(Boolean);
    const need = Math.max(1, limit);
    // Over-fetch past already-visited IDs so later waves can reach the rest of the pool
    const fetchTop = Math.max(need + exclude.length, need);
    const rows = await db.all(
      `SELECT TOP (${fetchTop})
         id, email, status, session_token, session_token_expires_at,
         midas_appid, openid, player_id, midas_uid, pf, zoneid,
         usage_count, visit_fail_count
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
         AND zoneid IS NOT NULL AND LEN(zoneid) > 0
       ORDER BY usage_count DESC, visit_fail_count ASC, id ASC`,
      [ACCOUNT_USAGE_LIMIT],
    );
    const out = [];
    for (const row of rows || []) {
      if (exclude.includes(String(row.id))) continue;
      out.push(row);
      if (out.length >= need) break;
    }
    return out;
  }

  // ─────────────────────────────────────────────
  // Result handling
  // ─────────────────────────────────────────────

  async _debitLinkOnComplete(userId, queueId, _skipDecrementHint) {
    const db = getDatabase();
    // Always re-read DB flags — skip_decrement means "queued as free trial",
    // but after trial ends those links must still be charged.
    const queueRow = await db.one(
      "SELECT skip_decrement, decrement_applied FROM link_queue WHERE id = ?",
      [queueId],
    );
    if (Number(queueRow?.decrement_applied || 0) === 1) {
      return;
    }

    const wasFreeTrial = Number(queueRow?.skip_decrement || 0) === 1;
    if (wasFreeTrial) {
      const { isTrialActive } = require("../utils/freeTrial");
      if (await isTrialActive()) {
        return;
      }
      // Trial closed — fall through and debit like a paid link.
    }

    const userFlags = await db.one(
      "SELECT infinite_links, is_vip, infinite_links_until FROM users WHERE id = ?",
      [userId],
    );
    const { clearExpiredTimedInfinity } = require("../utils/infiniteAccess");
    const access = await clearExpiredTimedInfinity(db, userId, userFlags);
    if (access.infinite) return;

    await db.exec(
      "UPDATE user_packages SET remaining_links = remaining_links - 1 WHERE user_id = ? AND remaining_links > 0",
      [userId],
    );
    await db.exec(
      "UPDATE link_queue SET decrement_applied = 1 WHERE id = ?",
      [queueId],
    );
  }

  async _writeTerminalLinkProgress(
    db,
    {
      queueId,
      status,
      completedVisits,
      verifiedAccountIds,
      visitsCount = null,
      setCompletedAt = false,
    },
  ) {
    const remaining = Math.max(TARGET_SLAVE_HELPS - completedVisits, 0);
    const verifiedJson = JSON.stringify(verifiedAccountIds);

    if (setCompletedAt) {
      await db.exec(
        `UPDATE link_queue SET
           status = ?, target_visits = ?, required_visits = ?,
           completed_visits = ?, remaining_visits = ?,
           verified_account_ids = ?, verification_timestamp = SYSUTCDATETIME(),
           verification_source = ?, visits_count = COALESCE(?, visits_count),
           completed_at = SYSUTCDATETIME()
         WHERE id = ?`,
        [
          status,
          TARGET_SLAVE_HELPS,
          TARGET_SLAVE_HELPS,
          completedVisits,
          remaining,
          verifiedJson,
          "slavehelp_api",
          visitsCount,
          queueId,
        ],
      );
      await db.exec(
        `UPDATE link_usage_detailed SET
           required_visits = ?, completed_visits = ?, remaining_visits = ?,
           verification_timestamp = SYSUTCDATETIME(), verification_source = ?,
           status = ?, visits_completed = COALESCE(?, visits_completed),
           completed_at = SYSUTCDATETIME()
         WHERE queue_id = ?`,
        [
          TARGET_SLAVE_HELPS,
          completedVisits,
          remaining,
          "slavehelp_api",
          status,
          visitsCount,
          queueId,
        ],
      );
    } else {
      await db.exec(
        `UPDATE link_queue SET
           status = ?, target_visits = ?, required_visits = ?,
           completed_visits = ?, remaining_visits = ?,
           verified_account_ids = ?, verification_timestamp = SYSUTCDATETIME(),
           verification_source = ?
         WHERE id = ?`,
        [
          status,
          TARGET_SLAVE_HELPS,
          TARGET_SLAVE_HELPS,
          completedVisits,
          remaining,
          verifiedJson,
          "slavehelp_api",
          queueId,
        ],
      );
      await db.exec(
        `UPDATE link_usage_detailed SET
           required_visits = ?, completed_visits = ?, remaining_visits = ?,
           verification_timestamp = SYSUTCDATETIME(), verification_source = ?,
           status = ?
         WHERE queue_id = ?`,
        [
          TARGET_SLAVE_HELPS,
          completedVisits,
          remaining,
          "slavehelp_api",
          status,
          queueId,
        ],
      );
    }
  }

  async _ensureAccountName(visitContext) {
    const apply = (name) => this._applyAccountName(visitContext, name);

    if (apply(visitContext.helpMeta?.accountName)) {
      return visitContext.helpMeta.accountName;
    }

    const inflight = this._accountNameScrapes.get(Number(visitContext.queueId));
    if (inflight) {
      const fromScrape = await inflight.catch(() => null);
      if (apply(fromScrape) || apply(visitContext.helpMeta?.accountName)) {
        return visitContext.helpMeta.accountName;
      }
    }

    try {
      const db = getDatabase();
      const row = await db.one(
        "SELECT account_name FROM link_queue WHERE id = ?",
        [visitContext.queueId],
      );
      if (apply(row?.account_name)) return visitContext.helpMeta.accountName;
    } catch (error) {
      logger.warn(
        "BROWSER_POOL",
        `Load account name failed for #${visitContext.queueId}: ${error.message}`,
      );
    }

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const scraped = await this._scrapeAccountNameForQueue(
          visitContext.queueId,
          visitContext.linkUrl,
        );
        if (apply(scraped) || apply(visitContext.helpMeta?.accountName)) {
          return visitContext.helpMeta.accountName;
        }
      } catch (error) {
        logger.warn(
          "BROWSER_POOL",
          `Account name scrape attempt ${attempt} failed for #${visitContext.queueId}: ${error.message}`,
        );
      }
      await this._waitMs(800);
      try {
        const db = getDatabase();
        const row = await db.one(
          "SELECT account_name FROM link_queue WHERE id = ?",
          [visitContext.queueId],
        );
        if (apply(row?.account_name)) return visitContext.helpMeta.accountName;
      } catch { }
    }

    logger.warn(
      "BROWSER_POOL",
      `Link #${visitContext.queueId}: account name still missing after retries`,
    );
    return null;
  }

  async _resolveUcForBatch(visitContext, user, { alreadyDone }) {
    const totalNow = Number(user.uc_balance || 0);
    if (alreadyDone) {
      return {
        batchUc: 0,
        totalUc: totalNow,
        showManual: false,
        couponCount: 0,
      };
    }
    await ucCollectService
      .persistHelpMeta(visitContext.queueId, visitContext.helpMeta || {})
      .catch(() => { });
    if (!Number(user.auto_uc_collect)) {
      return {
        batchUc: 0,
        totalUc: totalNow,
        showManual: true,
        couponCount: 0,
      };
    }
    const result = await ucCollectService.collectUcForQueue({
      queueId: visitContext.queueId,
      userId: visitContext.userId,
      helpMeta: visitContext.helpMeta,
      preferAccount: visitContext.helpInfoAccount,
    });
    user.uc_balance = result.totalUc;
    return {
      batchUc: Number(result.batchUc || 0),
      totalUc: Number(result.totalUc || 0),
      couponCount: Number(result.couponCount || result.okCount || 0),
      showManual: Boolean(result.failed) || (!result.ok && !result.already),
    };
  }

  async _handleVisitResult(result, visitContext) {
    const { queueId, userId, skipDecrement, linkUrl } = visitContext;
    const db = getDatabase();
    const slaveHelpCount =
      result.slaveHelpCount ?? visitContext.slaveHelpAccountIds?.size ?? 0;
    const progress = result.progress || {
      mp_help_count: slaveHelpCount,
      mp_help_count_max: TARGET_SLAVE_HELPS,
    };
    const completedVisits = Math.min(
      progress.mp_help_count ?? slaveHelpCount,
      TARGET_SLAVE_HELPS,
    );
    const verifiedAccountIds = [
      ...new Set(
        [
          ...(result.visitedAccountIds || []),
          ...visitContext.visitedAccountIds,
          ...visitContext.slaveHelpAccountIds,
        ].map(String),
      ),
    ];

    const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
    const duration = this._formatDuration(
      Date.now() - (visitContext.processingStartedAt || Date.now()),
    );

    switch (result.status) {
      case LinkQueueStatuses.COMPLETED: {
        const alreadyDone =
          result.alreadyDone === true ||
          result.reason === VisitResultReasons.ALREADY_AT_TARGET;

        if (!alreadyDone) {
          await this._debitLinkOnComplete(userId, queueId, skipDecrement);
        }

        const fullCompleted = Math.max(completedVisits, TARGET_SLAVE_HELPS);
        await this._writeTerminalLinkProgress(db, {
          queueId,
          status: LinkQueueStatuses.COMPLETED,
          completedVisits: fullCompleted,
          verifiedAccountIds,
          visitsCount: fullCompleted,
          setCompletedAt: true,
        });
        const keptAccountName = visitContext.helpMeta?.accountName;
        visitContext.helpMeta = result.helpMeta || visitContext.helpMeta || {};
        if (
          keptAccountName &&
          !String(visitContext.helpMeta.accountName || "").trim()
        ) {
          visitContext.helpMeta.accountName = keptAccountName;
        }
        await this._ensureAccountName(visitContext);
        const helpMeta = visitContext.helpMeta || {};
        const chargeLabel =
          helpMeta.chargeLabel ||
          this._chargeLabelFromHelpValue(helpMeta.helpValue) ||
          "-";
        const customerPlayerId = helpMeta.customerPlayerId || "-";
        const accountName = helpMeta.accountName || "-";
        const ucInfo = user
          ? await this._resolveUcForBatch(visitContext, user, { alreadyDone })
          : { batchUc: 0, totalUc: 0, couponCount: 0, showManual: false };
        const remainingLinksDisplay = await this._remainingLinksDisplay(
          db,
          userId,
        );
        if (user) {
          // Already-done links get the normal completion message — the user is
          // not told it was pre-completed, only the debit is skipped.
          const [successMsg, collectBtnText] = await Promise.all([
            buildVisitDoneMessage(user.telegram_id, {
              queueId,
              user,
              telegramId: user.telegram_id,
              charge: chargeLabel,
              playerId: customerPlayerId,
              accountName,
              completed: fullCompleted,
              total: TARGET_SLAVE_HELPS,
              couponCount: ucInfo.couponCount,
              batchUc: ucInfo.batchUc,
              remainingLinks: remainingLinksDisplay,
              duration,
            }),
            t(user.telegram_id, "link.collect_uc_btn"),
          ]);
          const extraOptions = ucInfo.showManual
            ? {
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: String(collectBtnText),
                      callback_data: `link:collect_uc:${queueId}`,
                    },
                  ],
                ],
              },
            }
            : {};
          this._notifyUserBackground(
            visitContext,
            user,
            successMsg,
            extraOptions,
          );
        }
        this._notifyAdminsBackground(
          alreadyDone
            ? `⚠️ <b>Link Already Done (${TARGET_SLAVE_HELPS}/${TARGET_SLAVE_HELPS})</b>\n\n` +
            `🔗 Link ID: <b>#${queueId}</b>\n` +
            `👤 User: @${user?.username || user?.telegram_id} (ID: <code>${user?.telegram_id}</code>)\n` +
            `👀 Progress: <b>${Math.max(progress.mp_help_count || TARGET_SLAVE_HELPS, TARGET_SLAVE_HELPS)}/${TARGET_SLAVE_HELPS}</b>\n` +
            `💵 Debit: <b>none</b>\n` +
            `⏱ Duration: <b>${duration}</b>`
            : buildVisitDoneMessageEn({
              queueId,
              user,
              telegramId: user?.telegram_id,
              charge: chargeLabel,
              playerId: customerPlayerId,
              accountName,
              completed: fullCompleted,
              total: TARGET_SLAVE_HELPS,
              couponCount: ucInfo.couponCount,
              batchUc: ucInfo.batchUc,
              remainingLinks: remainingLinksDisplay,
              duration,
            }),
        );
        break;
      }
      case LinkQueueStatuses.EXPIRED: {
        await this._writeTerminalLinkProgress(db, {
          queueId,
          status: LinkQueueStatuses.EXPIRED,
          completedVisits,
          verifiedAccountIds,
          setCompletedAt: true,
        });
        if (user) {
          const expiredMsg = await t(user.telegram_id, "link.visit_expired", {
            completed: String(completedVisits),
            total: String(TARGET_SLAVE_HELPS),
          });
          this._notifyUserBackground(visitContext, user, expiredMsg);
        }
        this._notifyAdminsBackground(
          `⏱ <b>Link Expired</b>\n\n` +
          `🔗 Link ID: <b>#${queueId}</b>\n` +
          `👤 User: @${user?.username || user?.telegram_id} (ID: <code>${user?.telegram_id}</code>)\n` +
          `👀 Progress: <b>${completedVisits}/${TARGET_SLAVE_HELPS}</b>`,
        );
        break;
      }
      case LinkQueueStatuses.FAILED: {
        await this._writeTerminalLinkProgress(db, {
          queueId,
          status: LinkQueueStatuses.FAILED,
          completedVisits,
          verifiedAccountIds,
          setCompletedAt: true,
        });
        if (user) {
          const failMsg = await t(user.telegram_id, "link.visit_failed");
          this._notifyUserBackground(visitContext, user, failMsg);
        }
        this._notifyAdminsBackground(
          `❌ <b>Link Visit Failed</b>\n\n` +
          `👤 User: @${user?.username || user?.telegram_id} (ID: <code>${user?.telegram_id}</code>)\n` +
          `🔗 Link ID: <b>#${queueId}</b>\n` +
          `📊 Reason: <b>${result.reason || "Unknown"}</b>\n` +
          `👀 Progress: <b>${completedVisits}/${TARGET_SLAVE_HELPS}</b>`,
        );
        break;
      }
      case LinkQueueStatuses.PAUSED: {
        await this._writeTerminalLinkProgress(db, {
          queueId,
          status: LinkQueueStatuses.RETRYING,
          completedVisits,
          verifiedAccountIds,
          setCompletedAt: false,
        });
        const retryDelayMs = Math.max(
          15_000,
          Number(result.retryDelayMs) || 15_000,
        );
        this.linkQueue.unshift({
          queueId,
          linkUrl,
          userId,
          skipDecrement,
          chatId: visitContext.chatId,
          messageId: visitContext.messageId,
          visitedAccountIds: [...visitContext.visitedAccountIds].map(String),
          isPausedRetry: true,
          notBefore: Date.now() + retryDelayMs,
        });
        logger.warn(
          "BROWSER_POOL",
          `Link #${queueId}: marked retrying after failed visit loops (delay=${retryDelayMs}ms, progress=${completedVisits}/${TARGET_SLAVE_HELPS})`,
        );
        this._scheduleTokenRefill();
        break;
      }
      case LinkQueueStatuses.CANCELLED:
        break;
      default:
        logger.warn(
          "BROWSER_POOL",
          `Unhandled visit result status: ${result.status}`,
        );
    }
  }

  async _remainingLinksDisplay(db, userId) {
    const userFull = await db.one(
      "SELECT infinite_links, is_vip, infinite_links_until, username FROM users WHERE id = ?",
      [userId],
    );
    const { clearExpiredTimedInfinity, formatInfiniteDisplay } = require("../utils/infiniteAccess");
    const access = await clearExpiredTimedInfinity(db, userId, userFull);
    const infiniteLabel = formatInfiniteDisplay(access);
    if (infiniteLabel) return infiniteLabel;
    const userPkg = await db.one(
      "SELECT remaining_links FROM user_packages WHERE user_id = ?",
      [userId],
    );
    return userPkg ? String(userPkg.remaining_links || 0) : "0";
  }

  async _notifyUser(visitContext, user, text, extraOptions = {}) {
    const { chatId, messageId } = visitContext;
    try {
      if (chatId && messageId) {
        await this._replaceQueuedMessage(visitContext, text, {
          parse_mode: "HTML",
          ...extraOptions,
        });
      } else if (this.bot) {
        await sendToUser(this.bot, user.telegram_id, text, {
          parse_mode: "HTML",
          ...extraOptions,
        });
      }
    } catch (e) {
      if (isTelegramUnreachableError(e) && user?.telegram_id) {
        await markTelegramUnreachable(user.telegram_id);
      }
      logger.error("BROWSER_POOL", `User notification failed: ${e.message}`);
    }
  }

  _notifyUserBackground(visitContext, user, text, extraOptions = {}) {
    runInBackground("notifyUser", async () => {
      await this._notifyUser(visitContext, user, text, extraOptions);
    });
  }

  async _notifyProcessingStarted(visitContext) {
    if (!this.bot || !visitContext?.chatId || !visitContext?.messageId) return;
    try {
      const db = getDatabase();
      const user = await db.one("SELECT telegram_id FROM users WHERE id = ?", [
        visitContext.userId,
      ]);
      if (!user?.telegram_id) return;
      const text = await t(user.telegram_id, "link.processing");
      await this._replaceQueuedMessage(visitContext, text, {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      logger.warn(
        "BROWSER_POOL",
        `Processing-started message failed for #${visitContext.queueId}: ${error.message}`,
      );
    }
  }

  async _replaceQueuedMessage(visitContext, text, options = {}) {
    if (!this.bot || !visitContext?.chatId || !visitContext?.messageId) return null;
    const sent = await replaceMessage(this.bot, {
      chatId: visitContext.chatId,
      messageId: visitContext.messageId,
      text,
      options,
    });
    if (sent?.message_id && sent.message_id !== visitContext.messageId) {
      visitContext.messageId = sent.message_id;
      const db = getDatabase();
      await db.exec("UPDATE link_queue SET message_id = ? WHERE id = ?", [
        sent.message_id,
        visitContext.queueId,
      ]);
    }
    return sent;
  }

  // ─────────────────────────────────────────────
  // Account / token helpers
  // ─────────────────────────────────────────────

  _getOrCreateStateMachine(account) {
    const id = String(account.id);
    let sm = this.accountStateMachines.get(id);
    if (!sm) {
      sm = new AccountStateMachine(id);
      this.accountStateMachines.set(id, sm);
    }
    return sm;
  }

  _chargeLabelFromHelpValue(helpValue) {
    if (helpValue === null || helpValue === undefined || helpValue === "") {
      return null;
    }
    const key = Number(helpValue);
    if (!Number.isFinite(key)) return null;
    return HELP_VALUE_CHARGE_LABELS[key] || null;
  }

  async _persistVisitedAccountIds(visitContext) {
    if (!visitContext?.queueId) return;
    const db = getDatabase();
    const ids = [
      ...new Set(
        [
          ...visitContext.visitedAccountIds,
          ...(visitContext.slaveHelpAccountIds || []),
        ].map(String),
      ),
    ];
    await db.exec(
      `UPDATE link_queue SET
         verified_account_ids = ?,
         verification_timestamp = SYSUTCDATETIME(),
         verification_source = ?
       WHERE id = ?`,
      [JSON.stringify(ids), "slavehelp_api", visitContext.queueId],
    );
  }

  async invalidateSessionsAndRelogin(accounts) {
    return this._invalidateSessionsAndRelogin(accounts);
  }

  async _invalidateSessionsAndRelogin(accounts) {
    const ids = [
      ...new Set(
        (accounts || [])
          .map((account) => Number(account?.id))
          .filter(Number.isFinite),
      ),
    ];
    if (!ids.length) return;

    const db = getDatabase();
    await sessionTokenStore.removeMany(ids.map(String));
    await db.execIn(
      (ph) =>
        `UPDATE accounts SET session_token = NULL, session_token_expires_at = NULL,
         session_state = 'invalid_session' WHERE id IN (${ph})`,
      ids,
    );

    // Fetch fresh complete rows because the probe/API selectors do not include passwords.
    const freshAccounts = await db.allIn(
      (ph) => `SELECT * FROM accounts WHERE id IN (${ph})`,
      ids,
    );
    for (const account of freshAccounts || []) {
      const sm = this._getOrCreateStateMachine(account);
      await loginWorker.enqueue(account.id, account, sm, false);
    }

    logger.warn(
      "BROWSER_POOL",
      `${ids.length} account(s) token invalidated → relogin queued`,
    );
    this._invalidateAccountStatsCache();
  }

  async _countApiEligibleAccounts() {
    const db = getDatabase();
    const row = await db.one(
      `SELECT COUNT(*) AS cnt FROM accounts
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
      [ACCOUNT_USAGE_LIMIT],
    );
    return Number(row?.cnt || 0);
  }

  async _countLoginEligibleAccounts() {
    const db = getDatabase();
    const row = await db.one(
      `SELECT COUNT(*) AS cnt FROM accounts
       WHERE status IN ('active', 'recovery')
         AND login_fail_count < ?`,
      [LOGIN_RETRY_MAX],
    );
    return Number(row?.cnt || 0);
  }

  async _countActiveUnderLimitAccounts() {
    const db = getDatabase();
    const row = await db.one(
      `SELECT COUNT(*) AS cnt FROM accounts
       WHERE status = 'active' AND usage_count < ?`,
      [ACCOUNT_USAGE_LIMIT],
    );
    return Number(row?.cnt || 0);
  }

  async _canDbCoverFullLink() {
    const eligible = await this._countApiEligibleAccounts();
    return eligible >= SLAVEHELP_BATCH_SIZE;
  }

  async hasEnoughAccountsToRunService() {
    return (await this._countLoginEligibleAccounts()) > 0;
  }

  async hasEnoughActiveAccountsForFullPool() {
    return this.hasEnoughAccountsToRunService();
  }

  async _collectMissingTokenLoginCandidates(limit = LOGIN_BATCH_SIZE) {
    const db = getDatabase();
    // Prefer accounts whose token is missing/expired in DB. Also exclude ids
    // already present in the in-memory store (desync safety).
    const rows = await db.all(
      `SELECT TOP (${Math.max(1, limit * 3)})
         id, email, password, status, usage_count, login_fail_count
       FROM accounts
       WHERE status IN ('active', 'recovery')
         AND login_fail_count < ?
         AND (
           session_token IS NULL
           OR session_token_expires_at IS NULL
           OR session_token_expires_at <= SYSUTCDATETIME()
         )
       ORDER BY
         CASE WHEN status = 'active' THEN 0 ELSE 1 END,
         login_fail_count ASC,
         usage_count DESC,
         id ASC`,
      [LOGIN_RETRY_MAX],
    );
    const out = [];
    for (const row of rows || []) {
      if (sessionTokenStore.has(String(row.id))) continue;
      out.push(row);
      if (out.length >= limit) break;
    }
    return out;
  }

  async _enqueueLoginBatch(accounts, isRefill = false) {
    for (const account of accounts || []) {
      const sm = this._getOrCreateStateMachine(account);
      try {
        await loginWorker.enqueue(account.id, account, sm, isRefill);
      } catch (e) {
        logger.warn(
          "BROWSER_POOL",
          `Enqueue login ${account.email}: ${e.message}`,
        );
      }
    }
  }

  _scheduleTokenRefill() {
    if (this._refillScheduled || this._refillInProgress) return;
    this._refillScheduled = true;
    setTimeout(() => {
      this._refillScheduled = false;
      this._refillTokenStore().catch((e) =>
        logger.warn("BROWSER_POOL", `refill: ${e.message}`),
      );
    }, 500);
  }

  async _countAccountsNeedingLogin() {
    const db = getDatabase();
    const row = await db.one(
      `SELECT COUNT(*) AS cnt FROM accounts
       WHERE status IN ('active', 'recovery')
         AND login_fail_count < ?
         AND (
           session_token IS NULL
           OR session_token_expires_at IS NULL
           OR session_token_expires_at <= SYSUTCDATETIME()
         )`,
      [LOGIN_RETRY_MAX],
    );
    return Number(row?.cnt || 0);
  }

  async _refillTokenStore({ force = false } = {}) {
    if (this._refillInProgress && !force) return;
    this._refillInProgress = true;
    try {
      // Pull any valid DB tokens that memory missed FIRST — tokens written
      // by the external desktop app must sync in even while server-side
      // logins are disabled.
      try {
        await sessionTokenStore.syncMissingFromDb();
      } catch (e) {
        logger.warn("BROWSER_POOL", `token sync warn: ${e.message}`);
      }

      if (!loginWorker._acceptingLogins && !force) return;

      const slots = loginWorker.queueSlotsAvailable();
      if (slots <= 0) return;

      const needToken = await this._collectMissingTokenLoginCandidates(slots);
      if (!needToken.length) return;

      await this._enqueueLoginBatch(needToken, true);

      const stillMissing = await this._countAccountsNeedingLogin();
      if (stillMissing > 0 && loginWorker.queueSlotsAvailable() > 0) {
        // Keep draining until queue is full or candidates are gone
        this._scheduleTokenRefill();
      } else if (stillMissing > 0) {
        logger.info(
          "BROWSER_POOL",
          `Token refill queued; ${stillMissing} account(s) still need login (store=${sessionTokenStore.count()})`,
        );
      }
    } finally {
      this._refillInProgress = false;
    }
  }

  _invalidateAccountStatsCache() {
    this._accountStatsCache = null;
    this._accountStatsCacheAt = 0;
  }

  // ─────────────────────────────────────────────
  // Daily reset / service lifecycle
  // ─────────────────────────────────────────────

  _getUtcResetDate(now = new Date()) {
    return now.toISOString().slice(0, 10);
  }

  _getDailyResetUtcClock() {
    const hour = Math.min(
      23,
      Math.max(0, Math.trunc(Number(DAILY_ACCOUNT_RESET_UTC_HOUR)) || 0),
    );
    const minute = Math.min(
      59,
      Math.max(0, Math.trunc(Number(DAILY_ACCOUNT_RESET_UTC_MINUTE)) || 0),
    );
    return { hour, minute };
  }

  _formatDailyResetUtc() {
    const { hour, minute } = this._getDailyResetUtcClock();
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} UTC`;
  }

  _getDailyResetUtcDate(now = new Date()) {
    const { hour, minute } = this._getDailyResetUtcClock();
    return new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        hour,
        minute,
        0,
        0,
      ),
    );
  }

  _getLatestDailyResetDate(now = new Date()) {
    const d = this._getDailyResetUtcDate(now);
    if (now.getTime() < d.getTime()) {
      d.setUTCDate(d.getUTCDate() - 1);
    }
    return d.toISOString().slice(0, 10);
  }

  _hasDailyResetTimePassed(now = new Date()) {
    const { hour, minute } = this._getDailyResetUtcClock();
    const nowMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    return nowMinutes >= hour * 60 + minute;
  }

  _getNextDailyResetDelayMs(now = new Date()) {
    const next = this._getDailyResetUtcDate(now);
    if (next.getTime() <= now.getTime()) {
      next.setUTCDate(next.getUTCDate() + 1);
    }
    return Math.max(1000, next.getTime() - now.getTime());
  }

  _formatOutageUntilVars(now = new Date()) {
    const delayMs = this._getNextDailyResetDelayMs(now);
    const restoreAt = new Date(now.getTime() + delayMs);
    const totalMinutes = Math.max(1, Math.ceil(delayMs / 60_000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(restoreAt);
    return {
      hours: String(hours),
      minutes: String(minutes).padStart(2, "0"),
      time,
    };
  }

  async _broadcastToReachableApproved(buildText) {
    if (!this.bot) return 0;
    const users = await getReachableApprovedUsers();
    let sent = 0;
    for (const user of users) {
      try {
        const text = await buildText(user);
        if (await sendToUser(this.bot, user.telegram_id, text, { parse_mode: "HTML" })) {
          sent++;
        }
      } catch (error) {
        logger.warn(
          "BROWSER_POOL",
          `User broadcast failed for ${user.telegram_id}: ${error.message}`,
        );
      }
    }
    return sent;
  }

  async _loadUserOutageNoticeFlag() {
    try {
      const value = await settingsService.getSetting(
        USER_OUTAGE_NOTICE_SETTING_KEY,
      );
      this._userOutageBroadcastSent = String(value ?? "") === "1";
      if (this._userOutageBroadcastSent) {
        logger.info(
          "BROWSER_POOL",
          "Users were told the bot is down before restart; back-online message pending",
        );
      }
    } catch (error) {
      logger.warn(
        "BROWSER_POOL",
        `Could not load outage notice flag: ${error.message}`,
      );
    }
  }

  async _saveUserOutageNoticeFlag(sent) {
    try {
      await settingsService.setSetting(
        USER_OUTAGE_NOTICE_SETTING_KEY,
        sent ? "1" : "0",
      );
    } catch (error) {
      logger.warn(
        "BROWSER_POOL",
        `Could not save outage notice flag: ${error.message}`,
      );
    }
  }

  _broadcastUserBackOnlineInBackground() {
    if (!this._userOutageBroadcastSent) return;
    this._broadcastUserBackOnline().catch((error) =>
      logger.warn(
        "BROWSER_POOL",
        `Back-online broadcast failed: ${error.message}`,
      ),
    );
  }

  async _broadcastUserOutageUntil() {
    if (this._userOutageBroadcastSent) return;
    this._userOutageBroadcastSent = true;
    await this._saveUserOutageNoticeFlag(true);
    const vars = this._formatOutageUntilVars();
    const sent = await this._broadcastToReachableApproved((user) =>
      tLang(user.language || "en", "pool.outage_until", vars),
    );
    logger.info(
      "BROWSER_POOL",
      `Outage ETA broadcast sent to ${sent} user(s) (restore ~${vars.time} Cairo, ${vars.hours}h ${vars.minutes}m)`,
    );
  }

  async _broadcastUserBackOnline() {
    if (!this._userOutageBroadcastSent) return;
    // Clear first so two callers (startup + restore) can't both send it.
    this._userOutageBroadcastSent = false;
    await this._saveUserOutageNoticeFlag(false);
    const sent = await this._broadcastToReachableApproved((user) =>
      tLang(user.language || "en", "pool.back_online"),
    );
    logger.info("BROWSER_POOL", `Back-online broadcast sent to ${sent} user(s)`);
  }

  async _getLastDailyAccountResetDate() {
    const db = getDatabase();
    const row = await db.one("SELECT value FROM settings WHERE [key] = ?", [
      DAILY_ACCOUNT_RESET_SETTING_KEY,
    ]);
    return row?.value || null;
  }

  async _setLastDailyAccountResetDate(resetDate) {
    const db = getDatabase();
    const existing = await db.one(
      "SELECT [key] FROM settings WHERE [key] = ?",
      [DAILY_ACCOUNT_RESET_SETTING_KEY],
    );
    if (existing) {
      await db.exec("UPDATE settings SET value = ? WHERE [key] = ?", [
        resetDate,
        DAILY_ACCOUNT_RESET_SETTING_KEY,
      ]);
      return;
    }
    await db.exec("INSERT INTO settings ([key], value) VALUES (?, ?)", [
      DAILY_ACCOUNT_RESET_SETTING_KEY,
      resetDate,
    ]);
  }

  /**
   * Absolute time (ms) of the next daily reset run, i.e. the next HH:MM UTC
   * boundary plus a small grace so the run always sees the new day.
   */
  _getNextDailyResetTargetMs(now = new Date()) {
    const next = this._getDailyResetUtcDate(now);
    let target = next.getTime() + DAILY_ACCOUNT_RESET_GRACE_MS;
    if (target <= now.getTime()) {
      next.setUTCDate(next.getUTCDate() + 1);
      target = next.getTime() + DAILY_ACCOUNT_RESET_GRACE_MS;
    }
    return target;
  }

  _scheduleDailyAccountReset(targetMs = null) {
    if (this.dailyResetTimer) clearTimeout(this.dailyResetTimer);
    const target = targetMs ?? this._getNextDailyResetTargetMs();
    const delayMs = Math.max(0, target - Date.now());
    if (targetMs == null) {
      logger.info(
        "BROWSER_POOL",
        `Next daily account reset in ${Math.round(delayMs / 1000)}s (${this._formatDailyResetUtc()})`,
      );
    }
    // setTimeout caps at ~24.8 days; our delay is always < 1 day + grace.
    this.dailyResetTimer = setTimeout(async () => {
      this.dailyResetTimer = null;
      // Timers can wake a few ms early. Never run (or skip) before the
      // target: wait out the remainder for the same target instead.
      if (Date.now() < target) {
        this._scheduleDailyAccountReset(target);
        return;
      }
      try {
        await this._runDueDailyAccountReset();
      } catch (error) {
        logger.error(
          "BROWSER_POOL",
          `Daily account reset failed: ${error.message}`,
          error,
        );
      } finally {
        // Schedule from the target we just handled, not from "now", so a
        // slow run can never push the next reset past a boundary.
        this._scheduleDailyAccountReset(
          this._getNextDailyResetTargetMs(new Date(target + 1)),
        );
      }
    }, delayMs);
  }

  /** Startup catch-up: reset only the DB counters if a reset was missed. */
  async _catchUpDailyAccountReset(now = new Date()) {
    try {
      const resetDate = await this._getDueDailyResetDate(now);
      if (!resetDate) return;
      logger.warn(
        "BROWSER_POOL",
        `Daily reset for ${resetDate} was missed — catching up at startup`,
      );
      await this._resetDailyAccountCounters(resetDate);
    } catch (error) {
      logger.error(
        "BROWSER_POOL",
        `Daily reset catch-up failed: ${error.message}`,
        error,
      );
    }
  }

  /**
   * Cheap periodic check (in-memory first) that today's reset happened.
   * Covers clock jumps or a timer that got lost.
   */
  async _dailyResetSafetyCheck(now = new Date()) {
    if (
      this._lastDailyResetSafetyCheckAt &&
      now.getTime() - this._lastDailyResetSafetyCheckAt <
        DAILY_ACCOUNT_RESET_SAFETY_CHECK_MS
    ) {
      return;
    }
    this._lastDailyResetSafetyCheckAt = now.getTime();
    const latest = this._getLatestDailyResetDate(now);
    if (this._lastKnownDailyResetDate === latest) return;
    if (this._recoveryCheckInProgress) return;
    const resetDate = await this._getDueDailyResetDate(now);
    if (!resetDate) return;
    logger.warn(
      "BROWSER_POOL",
      `Daily reset for ${resetDate} not recorded — running it now (safety check)`,
    );
    await this.runRecoveryCheck(resetDate);
  }

  _scheduleExpiredTokenRevoke() {
    if (this.expiredTokenRevokeTimer) clearInterval(this.expiredTokenRevokeTimer);
    const intervalMs = Math.max(
      60_000,
      Number(EXPIRED_TOKEN_REVOKE_INTERVAL_MS) || 6 * 60 * 60 * 1000,
    );
    logger.info(
      "BROWSER_POOL",
      `Expired-token revoke worker every ${Math.round(intervalMs / 3600000)}h`,
    );
    this.expiredTokenRevokeTimer = setInterval(() => {
      this._runExpiredTokenRevoke().catch((e) =>
        logger.error(
          "BROWSER_POOL",
          `Expired-token revoke failed: ${e.message}`,
          e,
        ),
      );
    }, intervalMs);
  }

  async _runExpiredTokenRevoke() {
    if (this._expiredTokenRevokeInProgress || this._manualStop) return;
    this._expiredTokenRevokeInProgress = true;
    try {
      const result = await sessionTokenStore.purgeExpired();
      const purged = Number(result?.purged || 0);

      // Re-login only when the server login worker is enabled; otherwise
      // accounts are logged in from the desktop app.
      let needToken = [];
      if (loginWorker.enabled) {
        loginWorker.setAcceptingLogins(true);
        const slots =
          loginWorker.queueSlotsAvailable() || LOGIN_BATCH_SIZE * 2;
        needToken = await this._collectMissingTokenLoginCandidates(slots);
        if (needToken.length) {
          await this._enqueueLoginBatch(needToken, true);
        }
      }

      const stillMissing = await this._countAccountsNeedingLogin();
      logger.info(
        "BROWSER_POOL",
        `Expired-token revoke: purged=${purged}, enqueued=${needToken.length}, stillNeedLogin=${stillMissing}`,
      );

      if (purged > 0 || needToken.length > 0) {
        this._notifyAdminsBackground(
          `<b>Expired Token Revoke</b>\n\n` +
            `Cleared expired tokens: <b>${purged}</b>\n` +
            (loginWorker.enabled
              ? `Queued for re-login: <b>${needToken.length}</b>\n`
              : `Log in from the desktop Account Manager app.\n`) +
            `Still need login: <b>${stillMissing}</b>`,
        );
      }

      if (!this.isRunning && !this._manualStop) {
        await this.tryReEnable();
      } else if (stillMissing > 0) {
        this._scheduleTokenRefill();
      }
    } finally {
      this._expiredTokenRevokeInProgress = false;
    }
  }

  /**
   * Returns the reset date (YYYY-MM-DD, UTC) that is due but not recorded
   * yet, or null when nothing is due.
   */
  async _getDueDailyResetDate(now = new Date()) {
    const lastResetDate = await this._getLastDailyAccountResetDate();
    if (lastResetDate) this._lastKnownDailyResetDate = lastResetDate;
    if (!this._hasDailyResetTimePassed(now) && !lastResetDate) return null;

    const resetDate = this._getLatestDailyResetDate(now);
    // Dates are YYYY-MM-DD so string compare is chronological. Only reset
    // when the stored date is older than the latest boundary.
    if (lastResetDate && lastResetDate >= resetDate) return null;
    return resetDate;
  }

  async _runDueDailyAccountReset(now = new Date()) {
    const resetDate = await this._getDueDailyResetDate(now);
    if (!resetDate) {
      logger.info(
        "BROWSER_POOL",
        `Daily reset already recorded for ${this._getLatestDailyResetDate(now)} — nothing to do`,
      );
      return;
    }
    await this.runRecoveryCheck(resetDate);
  }

  /**
   * Only the DB part of the daily reset: usage counters back to 0, store the
   * reset date and tell admins. Returns how many accounts were reset.
   */
  async _resetDailyAccountCounters(resetDate) {
    let resetCount = 0;
    const db = getDatabase();
    try {
      const resetAccounts = await db.all(
        "SELECT id, email FROM accounts WHERE status NOT IN ('need_review', 'visit_review') AND (status = 'recovery' OR usage_count > 0)",
      );
      resetCount = resetAccounts.length;
      await db.exec(
        "UPDATE accounts SET status = 'active', usage_count = 0, recovery_started_at = NULL, session_state = 'init' WHERE status NOT IN ('need_review', 'visit_review') AND (status = 'recovery' OR usage_count > 0)",
      );
      await db.exec("DELETE FROM account_usage").catch(() => { });
      logger.info(
        "BROWSER_POOL",
        `Daily reset (${resetDate}): ${resetCount} accounts → active 0/${ACCOUNT_USAGE_LIMIT}`,
      );
      this._invalidateAccountStatsCache();
    } catch (stepError) {
      logger.error(
        "BROWSER_POOL",
        `Daily reset UPDATE failed: ${stepError.message}`,
        stepError,
      );
    }

    try {
      await this._setLastDailyAccountResetDate(resetDate);
      this._lastKnownDailyResetDate = resetDate;
    } catch (error) {
      logger.error(
        "BROWSER_POOL",
        `Could not store daily reset date ${resetDate}: ${error.message}`,
      );
    }

    if (resetCount > 0) {
      this._notifyAdminsBackground(
        `<b>Daily Account Reset</b>\n\n` +
        `Reset accounts to 0/${ACCOUNT_USAGE_LIMIT}: <b>${resetCount}</b>`,
      );
    }
    return resetCount;
  }

  async runRecoveryCheck(resetDate = this._getUtcResetDate()) {
    if (this._recoveryCheckInProgress) return;
    this._recoveryCheckInProgress = true;
    try {
      await this._resetDailyAccountCounters(resetDate);

      if (!this.isRunning && !this._manualStop) {
        await this.tryReEnable();
      }

      if (this.isRunning) {
        const needToken = await this._collectMissingTokenLoginCandidates(
          loginWorker.queueSlotsAvailable() || LOGIN_BATCH_SIZE * 2,
        );
        await this._enqueueLoginBatch(needToken, true);
        if (this.linkQueue.length > 0 && !this.isProcessing) {
          this._scheduleVisitCheck(1000);
        }
      }
    } finally {
      this._recoveryCheckInProgress = false;
    }
  }

  async handleServiceDown(reason) {
    try {
      this.isRunning = false;
      this.isStopped = true;

      if (!this._manualStop) {
        loginWorker.setAcceptingLogins(true);
        setImmediate(() => {
          this._refillTokenStore({ force: true }).catch(() => { });
        });
      } else {
        loginWorker.setAcceptingLogins(false);
        await loginWorker.closeAllGenerators();
      }

      await this._cancelWaitingLinksForServiceDown(reason);

      for (const item of this.linkQueue) {
        item.isPausedRetry = true;
      }

      this._notifyAdminsBackground(
        `🛑 <b>Link Processing Service — DOWN</b>\n\n` +
        `❌ Reason: ${reason}\n\n` +
        `Visit service rejects new links until at least ${SLAVEHELP_BATCH_SIZE} API-eligible accounts exist.\n` +
        (loginWorker.enabled
          ? `Login continues for active + recovery accounts.`
          : `Logins are done from the desktop Account Manager app.`),
      );
      logger.error("BROWSER_POOL", `Visit service down: ${reason}`);

      if (reason !== "Manual stop") {
        await this._broadcastUserOutageUntil();
      }
    } catch (error) {
      logger.error(
        "BROWSER_POOL",
        `handleServiceDown error: ${error.message}`,
        error,
      );
    }
  }

  async _cancelWaitingLinksForServiceDown(reason) {
    const db = getDatabase();
    const waitingLinks = await db.all(
      `SELECT l.*, u.telegram_id
       FROM link_queue l
       JOIN users u ON u.id = l.user_id
       WHERE l.status IN (?, ?, ?)`,
      [
        LinkQueueStatuses.PENDING,
        LinkQueueStatuses.RETRYING,
        LinkQueueStatuses.PAUSED,
      ],
    );

    if (waitingLinks.length === 0) {
      this.linkQueue = [];
      return 0;
    }

    for (const link of waitingLinks) {
      await db.exec(
        "UPDATE link_queue SET status = ?, completed_at = SYSUTCDATETIME() WHERE id = ?",
        [LinkQueueStatuses.CANCELLED, link.id],
      );
      await db.exec(
        "UPDATE link_usage_detailed SET status = ?, completed_at = SYSUTCDATETIME() WHERE queue_id = ?",
        [LinkQueueStatuses.CANCELLED, link.id],
      );
      if (this.bot) {
        const msg = await t(link.telegram_id, "pool.service_down");
        await sendToUser(this.bot, link.telegram_id, msg, {
          parse_mode: "HTML",
        });
      }
    }

    const cancelledIds = new Set(waitingLinks.map((l) => l.id));
    this.linkQueue = this.linkQueue.filter(
      (item) => !cancelledIds.has(item.queueId),
    );
    logger.warn(
      "BROWSER_POOL",
      `Cancelled ${waitingLinks.length} waiting link(s): ${reason}`,
    );
    return waitingLinks.length;
  }

  async tryReEnable() {
    if (this._manualStop || this.isRunning || this._tryReEnableInProgress) return;
    this._tryReEnableInProgress = true;
    try {
      const loginEligible = await this._countLoginEligibleAccounts();
      if (loginEligible > 0) {
        loginWorker.setAcceptingLogins(true);
        const needToken = await this._collectMissingTokenLoginCandidates(
          loginWorker.queueSlotsAvailable() || LOGIN_BATCH_SIZE,
        );
        await this._enqueueLoginBatch(needToken, false);
      }

      await probeBrowserService.ensureAlive().catch(() => { });
      if (!(await this._canDbCoverFullLink()) || !probeBrowserService.isReady()) {
        return;
      }

      this.isRunning = true;
      this.isStopped = false;
      loginWorker.setAcceptingLogins(true);

      const eligible = await this._countApiEligibleAccounts();
      this._notifyAdminsBackground(
        `✅ <b>Link Processing Service — RESTORED</b>\n\n` +
        `Eligible API accounts: ${eligible}. Probe browser ready.`,
      );

      await this._broadcastUserBackOnline();

      if (this.linkQueue.length > 0) this._scheduleVisitCheck();
    } catch (error) {
      logger.error("BROWSER_POOL", `tryReEnable error: ${error.message}`, error);
    } finally {
      this._tryReEnableInProgress = false;
    }
  }

  async onAccountsAdded() {
    try {
      const needToken = await this._collectMissingTokenLoginCandidates(
        loginWorker.queueSlotsAvailable() || LOGIN_BATCH_SIZE,
      );
      await this._enqueueLoginBatch(needToken, true);
      if (!this.isRunning) {
        await this.tryReEnable();
      }
    } catch (error) {
      logger.error(
        "BROWSER_POOL",
        `onAccountsAdded error: ${error.message}`,
        error,
      );
    }
  }

  async onAccountPermanentlyFailed(accountId) {
    await sessionTokenStore.remove(String(accountId));
    this.accountStateMachines.delete(String(accountId));
    this._invalidateAccountStatsCache();
    if (!(await this._canDbCoverFullLink())) {
      const eligible = await this._countApiEligibleAccounts();
      await this.handleServiceDown(
        `Insufficient eligible API accounts after permanent fail (${eligible}/${SLAVEHELP_BATCH_SIZE})`,
      );
    } else {
      this._scheduleTokenRefill();
    }
  }

  async onAccountDeleted(accountId) {
    if (accountId == null) return;
    const id = String(accountId);
    try {
      await sessionTokenStore.remove(id);
      this.accountStateMachines.delete(id);
      loginWorker.removeQueuedAccount(id);
      this._invalidateAccountStatsCache();
      if (this.isRunning && !(await this._canDbCoverFullLink())) {
        const eligible = await this._countApiEligibleAccounts();
        await this.handleServiceDown(
          `Insufficient eligible API accounts after account delete (${eligible}/${SLAVEHELP_BATCH_SIZE})`,
        );
      } else {
        this._scheduleTokenRefill();
      }
      logger.info("BROWSER_POOL", `Account ${id} fully purged from caches`);
    } catch (error) {
      logger.error(
        "BROWSER_POOL",
        `onAccountDeleted error for ${id}: ${error.message}`,
        error,
      );
    }
  }

  async maintainPool() {
    if (this._manualStop) return;
    if (this.isProcessing) {
      this._maintenanceDeferred = true;
      return;
    }
    try {
      if (this.isRunning && !(await this._canDbCoverFullLink())) {
        const eligible = await this._countApiEligibleAccounts();
        await this.handleServiceDown(
          `Insufficient eligible API accounts (${eligible}/${SLAVEHELP_BATCH_SIZE})`,
        );
        return;
      }
      if (!this.isRunning) {
        await this.tryReEnable();
      }
      await probeBrowserService.ensureAlive().catch(() => { });
      this._scheduleTokenRefill();
      if (this.linkQueue.length > 0 && this.isRunning && !this.isProcessing) {
        this._scheduleVisitCheck(0);
      }
    } catch (error) {
      logger.error("BROWSER_POOL", `maintainPool: ${error.message}`);
    }
  }

  // ─────────────────────────────────────────────
  // Status / shutdown / reload
  // ─────────────────────────────────────────────

  async getPoolStatus() {
    const tokenCount = sessionTokenStore.count();
    let eligibleAccountCount = 0;
    let visitDistribution = {};
    let loginEligibleCount = 0;
    let needingLoginCount = 0;
    try {
      eligibleAccountCount = await this._countApiEligibleAccounts();
      visitDistribution = await this._getVisitDistribution();
      loginEligibleCount = await this._countLoginEligibleAccounts();
      needingLoginCount = await this._countAccountsNeedingLogin();
    } catch { }

    let serviceState = "Down";
    if (this._manualStop || this.isStopped) serviceState = "Stopped";
    else if (!this.isRunning) serviceState = "Down";
    else if (this.isProcessing) serviceState = "Busy";
    else if (!probeBrowserService.isReady()) serviceState = "Preparing";
    else serviceState = "Running";

    return {
      isRunning: this.isRunning,
      isStopped: this.isStopped,
      isProcessing: this.isProcessing,
      serviceState,
      poolSize: 1,
      tempPoolSize: loginEligibleCount,
      totalSessionTarget: 1,
      tokenTarget: this.tokenTarget,
      activeSessions: probeBrowserService.isReady() ? 1 : 0,
      authenticatedSessions: probeBrowserService.isReady() ? 1 : 0,
      originalAuthenticatedSessions: probeBrowserService.isReady() ? 1 : 0,
      physicalSessions: probeBrowserService.isReady() ? 1 : 0,
      recoveryInPool: 0,
      tempAuthenticatedSessions: tokenCount,
      tokenStoreCount: tokenCount,
      tokenUsableForLink: eligibleAccountCount,
      activeTempTokenCount: tokenCount,
      eligibleAccountCount,
      loginEligibleCount,
      needingLoginCount,
      liveSessionCount: probeBrowserService.isReady() ? 1 : 0,
      emptySlots: 0,
      availableSessions: eligibleAccountCount,
      loginQueueSize: loginWorker.getQueueSize(),
      activeLogins: loginWorker.getActiveLogins(),
      loginGenerators: loginWorker._generators?.length || 0,
      isBusyMode: loginWorker.isInBusyMode?.() || false,
      queueLength: this.linkQueue.length,
      sessions: [],
      stateCounts: {},
      visitDistribution,
      usageLimit: ACCOUNT_USAGE_LIMIT,
      // Logins are disabled when the login worker master switch is off
      // (LOGIN_WORKER_ENABLED) or MAX_CONCURRENT_LOGINS is 0 — tokens are
      // harvested outside the bot; the status message reads this to avoid
      // showing meaningless zeros as if the worker were broken.
      loginWorkerEnabled: MAX_CONCURRENT_LOGINS > 0 && loginWorker.enabled,
      probeReady: probeBrowserService.isReady(),
      probeAccountId: probeBrowserService.getCurrentAccountId(),
    };
  }

  async _getVisitDistribution() {
    const db = getDatabase();
    const rows = await db.all(
      `SELECT usage_count, COUNT(*) AS total
       FROM accounts
       WHERE status IN ('active', 'recovery')
       GROUP BY usage_count`,
    );
    const dist = {};
    for (let i = 0; i <= ACCOUNT_USAGE_LIMIT; i++) {
      dist[i] = { total: 0, open: 0, busy: 0, inUse: 0 };
    }
    for (const row of rows || []) {
      // usage_count above the limit is clamped into the last bucket, so several
      // rows can land on the same key — accumulate instead of overwrite.
      const u = Math.min(Number(row.usage_count || 0), ACCOUNT_USAGE_LIMIT);
      dist[u].total += Number(row.total || 0);
    }
    return dist;
  }

  async shutdownPool() {
    this._manualStop = true;
    this.isRunning = false;
    this.isStopped = true;
    if (this._visitCheckTimer) {
      clearTimeout(this._visitCheckTimer);
      this._visitCheckTimer = null;
    }
    if (this.maintenanceInterval) {
      clearInterval(this.maintenanceInterval);
      this.maintenanceInterval = null;
    }
    if (this.dailyResetTimer) {
      clearTimeout(this.dailyResetTimer);
      this.dailyResetTimer = null;
    }
    if (this.expiredTokenRevokeTimer) {
      clearInterval(this.expiredTokenRevokeTimer);
      this.expiredTokenRevokeTimer = null;
    }
    try {
      this._abortController?.abort();
    } catch { }
    loginWorker.setAcceptingLogins(false);
    await loginWorker.closeAllGenerators();
    await probeBrowserService.shutdown();
    await this.handleServiceDown("Manual stop");
  }

  async reloadPool() {
    try {
      this._manualStop = false;
      try {
        this._abortController?.abort();
      } catch { }
      await probeBrowserService.reload();
      loginWorker.setAcceptingLogins(true);
      const needToken = await this._collectMissingTokenLoginCandidates(
        loginWorker.queueSlotsAvailable() || LOGIN_BATCH_SIZE,
      );
      await this._enqueueLoginBatch(needToken, true);
      this.isRunning = true;
      this.isStopped = false;
      if (this.linkQueue.length > 0) this._scheduleVisitCheck(1000);
      this._broadcastUserBackOnlineInBackground();
      return {
        success: true,
        accountsEnqueued: needToken.length,
        poolSize: 1,
        tempPoolSize: 0,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // ─────────────────────────────────────────────
  // Telegram / utils
  // ─────────────────────────────────────────────

  _notifyAdminsBackground(message, options = {}) {
    if (!this.bot) return;
    runInBackground("notifyAdmins", async () => {
      await notifyAdmins(this.bot, message, {
        parse_mode: "HTML",
        ...options,
      });
    });
  }

  _formatDuration(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  _waitMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async _refreshQueuePositionMessages() {
    if (!this.bot) return;
    const db = getDatabase();
    const queuedLinks = await db.all(
      `SELECT l.id, l.chat_id, l.message_id, u.telegram_id
       FROM link_queue l
       JOIN users u ON u.id = l.user_id
       WHERE l.status = ?
       ORDER BY l.created_at ASC`,
      [LinkQueueStatuses.PENDING],
    );
    if (!queuedLinks.length) return;

    const processingRow = await db.one(
      "SELECT COUNT(*) as cnt FROM link_queue WHERE status IN (?, ?)",
      [LinkQueueStatuses.PROCESSING, LinkQueueStatuses.RETRYING],
    );
    const positionOffset = Number(processingRow?.cnt || 0);
    const queueState = this.getQueueWaitState();

    for (let index = 0; index < queuedLinks.length; index++) {
      const link = queuedLinks[index];
      if (!link.chat_id || !link.message_id || !link.telegram_id) continue;
      try {
        const [queueStatus, cancelBtnText] = await Promise.all([
          t(link.telegram_id, queueState.key, queueState.vars),
          t(link.telegram_id, "link.cancel_btn"),
        ]);
        const text = await t(link.telegram_id, "link.queued", {
          position: String(positionOffset + index + 1),
          queueStatus,
        });
        const sent = await replaceMessage(this.bot, {
          chatId: link.chat_id,
          messageId: link.message_id,
          text,
          options: {
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: String(cancelBtnText),
                    callback_data: `link:cancel:${link.id}`,
                  },
                ],
              ],
            },
          },
        });
        if (sent?.message_id && sent.message_id !== link.message_id) {
          await db.exec("UPDATE link_queue SET message_id = ? WHERE id = ?", [
            sent.message_id,
            link.id,
          ]);
        }
      } catch (error) {
        logger.warn(
          "BROWSER_POOL",
          `Could not refresh queue message for #${link.id}: ${error.message}`,
        );
      }
    }
  }
}

module.exports = new BrowserPoolService();

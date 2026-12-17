const { chromium } = require("playwright");
const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");
const { notifyAdmins } = require("../utils/notifyAdmins");
const { States } = require("./accountStateMachine");
const sessionTokenStore = require("./sessionTokenStore");
const sessionPool = require("./sessionPool");
const {
  MAX_CONCURRENT_LOGINS,
  LOGIN_TIMEOUT_MS,
  LOGIN_JITTER_MIN_MS,
  LOGIN_JITTER_MAX_MS,
  LOGIN_RETRY_MAX,
  LOGIN_BUSY_RETRY_DELAY_MS,
  LOGIN_BUSY_CONCURRENT_LIMIT,
  LOGIN_BATCH_SIZE,
  LOGIN_QUEUE_PENDING_MAX,
  BROWSER_POOL_SIZE,
  TEMP_BROWSER_POOL_SIZE,
  REFILL_JITTER_MIN_MS,
  REFILL_JITTER_MAX_MS,
} = require("../utils/constants");

const LOGIN_DETECTION_TIMEOUT_MS = LOGIN_TIMEOUT_MS + 5000;
const BUSY_TEXT_PATTERNS = [
  "system is busy",
  "try again later -1",
  "try again later",
  "too many requests",
];
const MIDAS_URL = "https://www.midasbuy.com/midasbuy/eg/usercenter";
const LOGIN_CDP_PORT = Number(process.env.LOGIN_CDP_PORT || 9222) || 9222;

/**
 * Server-side login master switch. Default: OFF — MidasBuy logins are done
 * only by the desktop Account Manager app (human captcha). The bot still
 * accepts tokens written to the DB by the app (sessionTokenStore
 * .syncMissingFromDb). Set LOGIN_WORKER_ENABLED=true to re-enable the
 * legacy server login worker.
 */
const LOGIN_WORKER_ENABLED =
  String(process.env.LOGIN_WORKER_ENABLED || "").toLowerCase() === "true";

/**
 * Token-generator login worker.
 * Exactly one browser + one tab. Accounts login sequentially:
 * login → save session_token → clear cookies → next account.
 */
class LoginWorker {
  constructor() {
    this.enabled = LOGIN_WORKER_ENABLED;
    this.queue = [];
    this.activeLogins = 0;
    this.bot = null;
    /**
     * Legacy soft target kept for status/logging only.
     * Login inventory is uncapped — soft queue size is the only throttle.
     */
    this.tokenTarget = 5000;
    this._enqueuedIds = new Set();
    this._busyCooldownUntil = 0;
    this._busyMode = false;
    this._busyReenqueueMap = new Map();
    this._onTokenSaved = null;
    this._onLoginSettled = null;
    this._loginDelayTimers = new Set();
    this._generation = 0;
    this._acceptingLogins = true;
    this._forceClosing = false;
    /** Persistent generator browsers (length <= MAX_CONCURRENT_LOGINS) */
    this._generators = [];
    /** Serialize processQueue so await-inside-loop cannot overshoot activeLogins */
    this._processQueueRunning = false;
    this._processQueueAgain = false;
    /** Serialize generator open/claim so we never launch past the cap */
    this._acquireLock = Promise.resolve();
  }

  setBot(bot) {
    this.bot = bot;
  }

  setPoolSize(size) {
    this.tokenTarget = size;
  }

  setOnTokenSaved(callback) {
    this._onTokenSaved = callback;
  }

  setOnLoginSettled(callback) {
    this._onLoginSettled = callback;
  }

  setAcceptingLogins(value) {
    // Hard clamp: while the master switch is off, nothing can re-enable
    // server-side logins (init, refill, recovery, reload paths included).
    this._acceptingLogins = LOGIN_WORKER_ENABLED && Boolean(value);
  }

  getTokenTarget() {
    return this.tokenTarget;
  }

  getActiveLogins() {
    return this.activeLogins;
  }

  getQueueSize() {
    return this.queue.length;
  }

  isInBusyMode() {
    return this._busyMode;
  }

  inFlightCount() {
    return this.activeLogins + this.queue.length;
  }

  /** Accounts already holding a visit-browser session (outside the JSON store). */
  _poolOccupiedCount() {
    try {
      return sessionPool.size();
    } catch {
      return 0;
    }
  }

  /**
   * Live sessions + store tokens + in-flight logins (status/logging only).
   */
  reservedSessionCount() {
    return (
      sessionTokenStore.count() +
      this._poolOccupiedCount() +
      this.activeLogins +
      this.queue.length
    );
  }

  /** Soft cap on waiting login jobs (keeps refill moving without parking thousands). */
  _maxLoginQueuePending() {
    return Math.max(
      LOGIN_QUEUE_PENDING_MAX,
      MAX_CONCURRENT_LOGINS * 4,
      LOGIN_BATCH_SIZE * 2,
    );
  }

  getMaxQueuePending() {
    return this._maxLoginQueuePending();
  }

  hasQueueCapacity() {
    return this.queue.length < this._maxLoginQueuePending();
  }

  queueSlotsAvailable() {
    return Math.max(0, this._maxLoginQueuePending() - this.queue.length);
  }

  removeQueuedAccount(accountId) {
    const id = String(accountId);
    const before = this.queue.length;
    this.queue = this.queue.filter((item) => String(item.accountId) !== id);
    this._enqueuedIds.delete(id);
    const removed = before - this.queue.length;
    if (removed > 0) {
      logger.info(
        "LOGIN_WORKER",
        `Removed ${removed} queued login(s) for deleted account ${id}`,
      );
    }
    return removed;
  }

  _drainLoginQueue(reason) {
    if (this.queue.length === 0) return;
    const dropped = this.queue.length;
    for (const item of this.queue) {
      this._enqueuedIds.delete(String(item.accountId));
    }
    this.queue = [];
    logger.info(
      "LOGIN_WORKER",
      `Drained ${dropped} waiting login(s) (${reason})`,
    );
  }

  /**
   * Enqueue an account that needs a fresh session_token.
   * Never double-queues / double-logins: reserved in _enqueuedIds before any await.
   * Skips if JSON already has a token or account is already in the visit pool.
   */
  async enqueue(accountId, account, stateMachine, isRefill = false) {
    if (!LOGIN_WORKER_ENABLED) {
      // Logins happen only in the desktop app — never on the server.
      return false;
    }
    if (!this._acceptingLogins || this._forceClosing) {
      return false;
    }

    const id = String(accountId);

    // Already queued or actively generating — never enqueue twice
    if (this._enqueuedIds.has(id)) {
      return false;
    }

    // Already has a JSON token — logging again would revoke it
    if (sessionTokenStore.has(id)) {
      logger.debug(
        "LOGIN_WORKER",
        `Account ${account?.email || id} already has a stored token, skipping`,
      );
      return false;
    }

    // Already injected in the visit pool — do not mint a second token
    if (sessionPool.get(id) || sessionPool.get(accountId)) {
      logger.debug(
        "LOGIN_WORKER",
        `Account ${account?.email || id} already in visit pool, skipping login`,
      );
      return false;
    }

    // Reserve immediately (before await) so concurrent enqueue cannot race
    this._enqueuedIds.add(id);

    // Fresh DB gate — never trust a stale account row / new state machine
    let liveStatus = account?.status || null;
    let liveFail = Number(account?.login_fail_count || 0);
    try {
      const db = getDatabase();
      const row = await db.one(
        "SELECT status, login_fail_count, email FROM accounts WHERE id = ?",
        [accountId],
      );
      if (!row) {
        this._enqueuedIds.delete(id);
        return false;
      }
      liveStatus = String(row.status || "");
      liveFail = Number(row.login_fail_count || 0);
      if (account) {
        account.status = liveStatus;
        account.login_fail_count = liveFail;
        if (row.email) account.email = row.email;
      }
    } catch (e) {
      logger.warn(
        "LOGIN_WORKER",
        `Enqueue DB check failed for ${id}: ${e.message}`,
      );
      this._enqueuedIds.delete(id);
      return false;
    }

    stateMachine.loginRetryCount = Math.max(
      Number(stateMachine.loginRetryCount || 0),
      liveFail,
    );

    if (
      liveStatus === "need_review" ||
      liveStatus === "visit_review" ||
      liveFail >= LOGIN_RETRY_MAX
    ) {
      logger.warn(
        "LOGIN_WORKER",
        `Skip enqueue ${account?.email || id}: status=${liveStatus}, login_fail_count=${liveFail}`,
      );
      this._enqueuedIds.delete(id);
      if (liveStatus !== "need_review" && liveStatus !== "visit_review" && liveFail >= LOGIN_RETRY_MAX) {
        try {
          const db = getDatabase();
          await db.exec(
            "UPDATE accounts SET status = 'need_review' WHERE id = ?",
            [accountId],
          );
        } catch { }
      }
      return false;
    }

    // Re-check after await — token/pool may have claimed this account
    if (sessionTokenStore.has(id) || sessionPool.get(id) || sessionPool.get(accountId)) {
      this._enqueuedIds.delete(id);
      return false;
    }

    if (!this.hasQueueCapacity()) {
      logger.debug(
        "LOGIN_WORKER",
        `Login queue full (${this.queue.length}/${this.getMaxQueuePending()}), skipping ${account?.email || id}`,
      );
      this._enqueuedIds.delete(id);
      return false;
    }

    // Always force — authenticating/invalid_session cannot regular-transition to login_pending
    stateMachine.forceTransition(States.LOGIN_PENDING);

    this.queue.push({ accountId: id, account, stateMachine, isRefill });
    logger.info(
      "LOGIN_WORKER",
      `Enqueued ${account.email} for token gen (queue=${this.queue.length}, store=${sessionTokenStore.count()}, pool=${this._poolOccupiedCount()}, status=${liveStatus}, fails=${liveFail})`,
    );
    this.processQueue();
    return true;
  }

  async processQueue() {
    if (!LOGIN_WORKER_ENABLED) return;
    if (this._forceClosing || !this._acceptingLogins) return;

    // Re-entrancy guard: concurrent enqueue/finally must not race activeLogins
    if (this._processQueueRunning) {
      this._processQueueAgain = true;
      return;
    }
    this._processQueueRunning = true;

    try {
      do {
        this._processQueueAgain = false;

        const maxConcurrent = this._busyMode
          ? LOGIN_BUSY_CONCURRENT_LIMIT
          : MAX_CONCURRENT_LOGINS;

        if (this._busyMode && Date.now() < this._busyCooldownUntil) {
          break;
        }

        while (this.activeLogins < maxConcurrent && this.queue.length > 0) {
          // Reserve the slot BEFORE any await so a nested processQueue cannot overshoot
          this.activeLogins++;
          const item = this.queue.shift();
          if (!item) {
            this.activeLogins = Math.max(0, this.activeLogins - 1);
            break;
          }

          if (sessionTokenStore.has(item.accountId)) {
            this._enqueuedIds.delete(String(item.accountId));
            this.activeLogins = Math.max(0, this.activeLogins - 1);
            continue;
          }

          // Re-check DB gate at dequeue time (status / fails may have changed while waiting)
          let drop = false;
          try {
            const db = getDatabase();
            const row = await db.one(
              "SELECT status, login_fail_count FROM accounts WHERE id = ?",
              [item.accountId],
            );
            const fail = Number(row?.login_fail_count || 0);
            const status = String(row?.status || "");
            if (
              !row ||
              status === "need_review" ||
              status === "visit_review" ||
              fail >= LOGIN_RETRY_MAX
            ) {
              logger.warn(
                "LOGIN_WORKER",
                `Drop queued ${item.account?.email || item.accountId}: status=${status}, fails=${fail}`,
              );
              drop = true;
            } else {
              if (item.account) {
                item.account.status = status;
                item.account.login_fail_count = fail;
              }
              item.stateMachine.loginRetryCount = Math.max(
                Number(item.stateMachine.loginRetryCount || 0),
                fail,
              );
            }
          } catch (e) {
            logger.warn(
              "LOGIN_WORKER",
              `Dequeue DB check failed for ${item.accountId}: ${e.message}`,
            );
            drop = true;
          }

          if (drop) {
            this._enqueuedIds.delete(String(item.accountId));
            this.activeLogins = Math.max(0, this.activeLogins - 1);
            continue;
          }

          // Cap may have changed (busy mode) while we awaited — don't exceed
          const liveMax = this._busyMode
            ? LOGIN_BUSY_CONCURRENT_LIMIT
            : MAX_CONCURRENT_LOGINS;
          if (this.activeLogins > liveMax) {
            this.queue.unshift(item);
            this.activeLogins = Math.max(0, this.activeLogins - 1);
            break;
          }

          const jitter = item.isRefill
            ? REFILL_JITTER_MIN_MS +
            Math.floor(
              Math.random() * (REFILL_JITTER_MAX_MS - REFILL_JITTER_MIN_MS),
            )
            : LOGIN_JITTER_MIN_MS +
            Math.floor(
              Math.random() * (LOGIN_JITTER_MAX_MS - LOGIN_JITTER_MIN_MS),
            );

          this._runGeneratorLogin(item, jitter).finally(() => {
            this.activeLogins = Math.max(0, this.activeLogins - 1);
            if (typeof this._onLoginSettled === "function") {
              Promise.resolve(this._onLoginSettled(item)).catch(() => { });
            }
            this.processQueue();
          });
        }
      } while (this._processQueueAgain && !this._forceClosing && this._acceptingLogins);
    } finally {
      this._processQueueRunning = false;
      if (
        this._processQueueAgain &&
        !this._forceClosing &&
        this._acceptingLogins
      ) {
        this._processQueueAgain = false;
        setImmediate(() => this.processQueue());
      }
    }
  }

  async _runGeneratorLogin(item, jitterMs) {
    const generation = this._generation;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, jitterMs);
      this._loginDelayTimers.add(timer);
      setTimeout(() => this._loginDelayTimers.delete(timer), jitterMs + 10);
    });

    if (generation !== this._generation || this._forceClosing) {
      this._enqueuedIds.delete(String(item.accountId));
      return;
    }

    try {
      await this._generateToken(item);
    } catch (error) {
      logger.error(
        "LOGIN_WORKER",
        `Token gen failed for ${item.account.email}: ${error.message}`,
      );
    }
  }

  _pruneDeadGenerators() {
    this._generators = this._generators.filter((gen) => {
      if (gen?.browser?.isConnected?.()) return true;
      this._disposeGeneratorBrowser(gen).catch(() => { });
      return false;
    });
  }

  async _withAcquireLock(fn) {
    const prev = this._acquireLock;
    let release;
    this._acquireLock = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _wantHeadless() {
    const v = String(process.env.LOGIN_CDP_HEADLESS || "").toLowerCase();
    if (v === "true") return true;
    if (v === "false") return false;
    return process.platform !== "win32" && !process.env.DISPLAY;
  }

  _resolveChromePath() {
    const fs = require("fs");
    const candidates = [
      process.env.LOGIN_BROWSER_PATH,
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium-browser",
      "/usr/bin/chromium",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "/usr/bin/microsoft-edge",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) || null;
  }

  async _getFreeTcpPort() {
    const net = require("net");
    return await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = addr && typeof addr === "object" ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
      srv.on("error", reject);
    });
  }

  _listeningPidOnPort(port) {
    const { spawnSync } = require("child_process");
    const p = Number(port);
    if (!p) return null;
    try {
      if (process.platform === "win32") {
        const out = spawnSync("cmd.exe", ["/c", `netstat -ano | findstr :${p}`], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 10000,
        });
        for (const line of String(out.stdout || "").split(/\r?\n/)) {
          if (!/LISTENING/i.test(line)) continue;
          if (!new RegExp(`:${p}(?!\\d)`).test(line)) continue;
          const m = line.trim().match(/(\d+)\s*$/);
          const pid = m ? Number(m[1]) : 0;
          if (pid > 0 && pid !== process.pid) return pid;
        }
      } else {
        const lsof = spawnSync("lsof", ["-ti", `tcp:${p}`], {
          encoding: "utf8",
          timeout: 5000,
        });
        for (const x of String(lsof.stdout || "").split(/\s+/)) {
          const pid = Number(x);
          if (pid > 0) return pid;
        }
      }
    } catch {}
    return null;
  }

  _killPortSync(port) {
    const p = Number(port);
    if (!p) return;
    try {
      for (let i = 0; i < 8; i++) {
        const pid = this._listeningPidOnPort(p);
        if (!pid) return;
        this._killPidSync(pid);
      }
    } catch {}
  }

  /** Kill Chrome tagged midas-login-cdp (+ optional ports / profile dirs). */
  _killAllLoginChromeSync(extraPorts = [], profileDirs = []) {
    const { spawnSync } = require("child_process");
    const ports = new Set(
      [
        LOGIN_CDP_PORT,
        ...extraPorts,
        ...this._generators.map((g) => g?.cdpPort),
      ].filter(Boolean),
    );
    for (const port of ports) this._killPortSync(port);

    const profiles = [
      ...profileDirs,
      ...this._generators.map((g) => g?.profileDir),
    ].filter(Boolean);

    try {
      if (process.platform === "win32") {
        const profileClauses = profiles
          .map((d) => {
            const leaf = String(d).replace(/'/g, "''");
            // Match unique profile folder name (short, survives CommandLine truncation).
            const name = leaf.split(/[/\\]/).filter(Boolean).pop() || leaf;
            return `$_.CommandLine -like '*${name.replace(/'/g, "''")}*'`;
          })
          .join(" -or ");
        const ps = `
$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.CommandLine -and (
      $_.CommandLine -like '*midas-login-cdp*'${profileClauses ? ` -or (${profileClauses})` : ""}
    )
  }
foreach ($p in @($procs)) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  & taskkill /F /T /PID $p.ProcessId 2>$null | Out-Null
}
`;
        spawnSync(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
          { stdio: "ignore", windowsHide: true, timeout: 25000 },
        );
      } else {
        spawnSync("pkill", ["-9", "-f", "midas-login-cdp"], {
          stdio: "ignore",
          timeout: 8000,
        });
        for (const d of profiles) {
          const name = String(d).split(/[/\\]/).filter(Boolean).pop();
          if (name) {
            spawnSync("pkill", ["-9", "-f", name], {
              stdio: "ignore",
              timeout: 8000,
            });
          }
        }
      }
    } catch {}
    for (const port of ports) this._killPortSync(port);
  }

  async _waitForCdpGone(port, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this._probeCdp(port, 300)) && !this._listeningPidOnPort(port)) {
        return true;
      }
      this._killPortSync(port);
      await new Promise((r) => setTimeout(r, 250));
    }
    return !(await this._probeCdp(port, 300)) && !this._listeningPidOnPort(port);
  }

  _killPidSync(pid) {
    const n = Number(pid);
    if (!n || n === process.pid) return;
    try {
      if (process.platform === "win32") {
        const { spawnSync } = require("child_process");
        spawnSync("cmd.exe", ["/c", `taskkill /F /T /PID ${n}`], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 10000,
        });
      } else {
        try {
          process.kill(-n, "SIGKILL");
        } catch {}
        try {
          process.kill(n, "SIGKILL");
        } catch {}
      }
    } catch {}
  }

  async _probeCdp(port, timeoutMs = 1000) {
    const http = require("http");
    return await new Promise((resolve) => {
      const req = http.get(
        { host: "127.0.0.1", port, path: "/json/version", timeout: timeoutMs },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        },
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        try {
          req.destroy();
        } catch {}
        resolve(false);
      });
    });
  }

  async _startChromeForCdp(exe, port, profileDir) {
    const fs = require("fs");
    const { spawn } = require("child_process");
    fs.mkdirSync(profileDir, { recursive: true });
    const headless = this._wantHeadless();
    const args = [
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "about:blank",
    ];
    if (headless) {
      args.push("--headless=new", "--disable-gpu");
    }

    // Prefer direct spawn so we own the real PID.
    const direct = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      let child;
      try {
        child = spawn(exe, args, {
          detached: true,
          stdio: "ignore",
          windowsHide: false,
          env: { ...process.env },
        });
      } catch (err) {
        return done({ ok: false, error: err });
      }
      child.on("error", (err) => done({ ok: false, error: err }));
      try {
        child.unref();
      } catch {}
      setTimeout(() => {
        done({
          ok: !child.killed && Number.isFinite(child.pid),
          childPid: child.pid,
        });
      }, 400);
    });
    if (direct.ok) return direct;

    if (process.platform === "win32") {
      logger.warn(
        "LOGIN_WORKER",
        `[LOGIN] direct Chrome spawn failed (${direct.error?.message || "unknown"}), trying PowerShell`,
      );
      const quoted = args
        .map((a) => "'" + String(a).replace(/'/g, "''") + "'")
        .join(",");
      const ps =
        "$p = Start-Process -FilePath '" +
        exe.replace(/'/g, "''") +
        "' -ArgumentList @(" +
        quoted +
        ") -PassThru; Write-Output $p.Id";
      return await new Promise((resolve) => {
        const child = spawn(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
          { windowsHide: true },
        );
        let out = "";
        child.stdout?.on("data", (d) => {
          out += String(d);
        });
        child.on("error", () => resolve({ ok: false }));
        child.on("exit", (code) => {
          const pid = Number(String(out).trim().split(/\r?\n/).pop());
          resolve({
            ok: code === 0 && Number.isFinite(pid),
            childPid: Number.isFinite(pid) ? pid : undefined,
          });
        });
      });
    }
    return direct;
  }

  async _ensureSingleTab(context) {
    const stale = context.pages().filter((p) => {
      try {
        return !p.isClosed();
      } catch {
        return false;
      }
    });
    const page = await context.newPage();
    for (const p of stale) {
      try {
        await p.close();
      } catch {}
    }
    try {
      await page.bringToFront();
    } catch {}
    page.setDefaultTimeout(LOGIN_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(60000);
    return page;
  }

  /**
   * Open the single login browser (system Chrome).
   * Prefer Playwright-owned process. Fall back to CDP on a FREE port so we
   * never reconnect to a zombie still holding :9222.
   */
  async _launchLoginBrowser() {
    const path = require("path");
    const os = require("os");
    const exe = this._resolveChromePath();
    const headless = this._wantHeadless();

    if (!exe) {
      throw new Error(
        "No Chrome/Edge found. Install Google Chrome or set LOGIN_BROWSER_PATH",
      );
    }

    this._killAllLoginChromeSync();

    try {
      const browser = await chromium.launch({
        executablePath: exe,
        headless,
        args: [
          "--disable-blink-features=AutomationControlled",
          "--disable-dev-shm-usage",
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--no-first-run",
          "--no-default-browser-check",
        ],
      });
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();
      page.setDefaultTimeout(LOGIN_TIMEOUT_MS);
      page.setDefaultNavigationTimeout(60000);
      logger.info(
        "LOGIN_WORKER",
        `[LOGIN] browser ready via Playwright (${path.basename(exe)}, headless=${headless})`,
      );
      return {
        browser,
        context,
        page,
        cdp: false,
        childPid: null,
        spawnPid: null,
        cdpPort: null,
        profileDir: null,
      };
    } catch (err) {
      logger.warn(
        "LOGIN_WORKER",
        `[LOGIN] Playwright launch failed, using free-port CDP: ${err.message}`,
      );
    }

    const port = await this._getFreeTcpPort();
    const profileDir = path.join(
      os.tmpdir(),
      `midas-login-cdp-${process.pid}-${Date.now()}`,
    );
    logger.info(
      "LOGIN_WORKER",
      `[LOGIN] starting ${path.basename(exe)} CDP :${port} headless=${headless}`,
    );
    const started = await this._startChromeForCdp(exe, port, profileDir);
    if (!started?.ok) {
      throw new Error(
        `Failed to start Chrome for CDP on :${port}: ${started?.error?.message || "spawn failed"}`,
      );
    }

    const deadline = Date.now() + 45000;
    let lastErr = null;
    while (Date.now() < deadline) {
      if (await this._probeCdp(port, 800)) {
        try {
          const browser = await chromium.connectOverCDP(
            `http://127.0.0.1:${port}`,
          );
          const context =
            browser.contexts()[0] ||
            (await browser.newContext({
              viewport: { width: 1280, height: 800 },
            }));
          const page = await this._ensureSingleTab(context);
          await page.goto(MIDAS_URL, {
            waitUntil: "domcontentloaded",
            timeout: 60000,
          });
          await page.bringToFront().catch(() => {});
          const livePid = this._listeningPidOnPort(port) || started.childPid;
          logger.info(
            "LOGIN_WORKER",
            `[LOGIN] CDP connected :${port} pid=${livePid || "—"} url=${page.url()}`,
          );
          return {
            browser,
            context,
            page,
            cdp: true,
            childPid: livePid,
            spawnPid: started.childPid || null,
            cdpPort: port,
            profileDir,
          };
        } catch (err) {
          lastErr = err;
        }
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    this._killPidSync(started.childPid);
    this._killPortSync(port);
    this._killAllLoginChromeSync([port], [profileDir]);
    throw new Error(
      `CDP unreachable on :${port}: ${lastErr?.message || "timeout"}`,
    );
  }

  async _disposeGeneratorBrowser(gen) {
    if (!gen) return;
    const port = gen.cdpPort;
    const pid = gen.childPid;
    const spawnPid = gen.spawnPid;
    const profileDir = gen.profileDir;

    // 1) Close every page/target, then ask Chromium to quit over CDP.
    try {
      if (gen.browser?.isConnected?.()) {
        for (const ctx of gen.browser.contexts()) {
          for (const p of ctx.pages()) {
            try {
              await p.close({ runBeforeUnload: false });
            } catch {}
          }
        }
      }
    } catch {}
    try {
      if (gen.cdp && gen.browser?.isConnected?.()) {
        const session = await gen.browser.newBrowserCDPSession();
        try {
          const { targetInfos } = await session.send("Target.getTargets");
          for (const t of targetInfos || []) {
            try {
              await session.send("Target.closeTarget", { targetId: t.targetId });
            } catch {}
          }
        } catch {}
        await session.send("Browser.close").catch(() => {});
      }
    } catch {}
    try {
      await gen.page?.close().catch(() => {});
    } catch {}
    try {
      if (!gen.cdp) await gen.context?.close().catch(() => {});
    } catch {}
    try {
      if (gen.browser?.isConnected?.()) await gen.browser.close().catch(() => {});
    } catch {}

    // 2) Force-kill OS processes (CDP Browser.close often leaves the window on Windows).
    await new Promise((r) => setTimeout(r, 300));
    this._killPidSync(pid);
    this._killPidSync(spawnPid);
    if (port) this._killPortSync(port);
    this._killAllLoginChromeSync(port ? [port] : [], profileDir ? [profileDir] : []);

    // 3) Verify death; second pass if needed.
    if (port) {
      const gone = await this._waitForCdpGone(port, 4000);
      if (!gone) {
        logger.warn(
          "LOGIN_WORKER",
          `[LOGIN] browser still alive after dispose (port=${port}, pid=${pid}) — force kill retry`,
        );
        this._killPidSync(pid);
        this._killPidSync(spawnPid);
        this._killPortSync(port);
        this._killAllLoginChromeSync([port], profileDir ? [profileDir] : []);
        await this._waitForCdpGone(port, 3000);
      } else {
        logger.info(
          "LOGIN_WORKER",
          `[LOGIN] browser closed (port=${port || "pw"}, pid=${pid || "—"})`,
        );
      }
    } else {
      logger.info("LOGIN_WORKER", `[LOGIN] Playwright browser closed`);
    }
  }

  /**
   * Claim the single idle generator or open one browser (cap = MAX_CONCURRENT_LOGINS).
   */
  async _acquireGenerator() {
    const maxGens = Math.max(1, MAX_CONCURRENT_LOGINS);
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;

    while (!this._forceClosing && Date.now() < deadline) {
      const claimed = await this._withAcquireLock(async () => {
        this._pruneDeadGenerators();

        for (const gen of this._generators) {
          if (!gen.busy && gen.browser?.isConnected()) {
            gen.busy = true;
            try {
              gen.page = await this._ensureSingleTab(gen.context);
              await this._wipeBrowserSession(gen.context, gen.page);
            } catch {}
            return gen;
          }
        }

        if (this._generators.length >= maxGens) {
          return null;
        }

        const launched = await this._launchLoginBrowser();
        this._pruneDeadGenerators();
        if (this._generators.length >= maxGens) {
          await this._disposeGeneratorBrowser(launched);
          return null;
        }

        const gen = {
          browser: launched.browser,
          context: launched.context,
          page: launched.page,
          busy: true,
          cdp: launched.cdp,
          childPid: launched.childPid,
          spawnPid: launched.spawnPid || null,
          cdpPort: launched.cdpPort,
          profileDir: launched.profileDir || null,
        };
        this._generators.push(gen);
        logger.info(
          "LOGIN_WORKER",
          `Generator ready (1 browser / 1 tab, ${this._generators.length}/${maxGens})`,
        );
        return gen;
      });

      if (claimed) return claimed;
      await new Promise((r) => setTimeout(r, 200));
    }

    throw new Error(
      `No free login generator within timeout (cap=${MAX_CONCURRENT_LOGINS})`,
    );
  }

  _releaseGenerator(gen) {
    if (gen) gen.busy = false;
  }

  async _recycleGenerator(gen) {
    if (!gen) return;
    const idx = this._generators.indexOf(gen);
    if (idx >= 0) this._generators.splice(idx, 1);
    gen.busy = false;
    await this._disposeGeneratorBrowser(gen);
    logger.info(
      "LOGIN_WORKER",
      `Generator recycled — next login gets a fresh browser`,
    );
  }

  _isPasswordStepFailure(error) {
    const msg = String(error?.message || "");
    return (
      msg.includes("PASSWORD_FIELD_MISSING") ||
      msg.includes("Password field never became visible") ||
      msg.includes("Login form timed out") ||
      msg.includes("Login email field not found")
    );
  }

  /**
   * Fully wipe auth state before the next account login.
   * Cookies alone are not enough — MidasBuy also keeps localStorage / sessionStorage.
   */
  async _wipeBrowserSession(context, page) {
    if (!context) return;

    const clearCookiePass = async () => {
      try {
        await context.clearCookies();
      } catch (error) {
        logger.warn("LOGIN_WORKER", `clearCookies failed: ${error.message}`);
      }
      try {
        const leftover = await context.cookies();
        if (leftover.length) {
          await context.clearCookies();
          for (const c of leftover) {
            try {
              await context.clearCookies({
                name: c.name,
                domain: c.domain,
                path: c.path || "/",
              });
            } catch {}
          }
        }
      } catch {}
    };

    await clearCookiePass();

    // CDP wipe (covers partitioned / http-only cookies clearCookies can miss).
    if (page && !page.isClosed?.()) {
      try {
        const client = await context.newCDPSession(page);
        await client.send("Network.clearBrowserCookies").catch(() => {});
        await client.send("Network.clearBrowserCache").catch(() => {});
        await client.send("Storage.clearDataForOrigin", {
          origin: "https://www.midasbuy.com",
          storageTypes:
            "cookies,local_storage,session_storage,indexeddb,cache_storage,service_workers",
        }).catch(() => {});
        await client.send("Storage.clearDataForOrigin", {
          origin: "https://midasbuy.com",
          storageTypes:
            "cookies,local_storage,session_storage,indexeddb,cache_storage,service_workers",
        }).catch(() => {});
        try {
          await client.detach();
        } catch {}
      } catch {}

      try {
        await page.goto("about:blank", { timeout: 5000 }).catch(() => {});
        await page
          .evaluate(async () => {
            try {
              localStorage.clear();
            } catch {}
            try {
              sessionStorage.clear();
            } catch {}
            try {
              if (indexedDB?.databases) {
                const dbs = await indexedDB.databases();
                await Promise.all(
                  (dbs || []).map(
                    (db) =>
                      new Promise((resolve) => {
                        if (!db?.name) return resolve();
                        const req = indexedDB.deleteDatabase(db.name);
                        req.onsuccess = req.onerror = req.onblocked = () =>
                          resolve();
                      }),
                  ),
                );
              }
            } catch {}
            try {
              if (typeof caches !== "undefined") {
                const keys = await caches.keys();
                await Promise.all(keys.map((k) => caches.delete(k)));
              }
            } catch {}
          })
          .catch(() => {});
      } catch {}
    }

    await clearCookiePass();

    try {
      const remaining = await context.cookies();
      const midasLeft = remaining.filter((c) =>
        String(c.domain || "").includes("midasbuy"),
      );
      if (midasLeft.length) {
        logger.warn(
          "LOGIN_WORKER",
          `Session wipe incomplete — ${midasLeft.length} midasbuy cookie(s) remain; clearing again`,
        );
        await clearCookiePass();
      } else {
        logger.debug(
          "LOGIN_WORKER",
          `Session wiped (cookies left=${remaining.length})`,
        );
      }
    } catch {}
  }

  /** @deprecated use _wipeBrowserSession */
  async _clearCookies(context, page) {
    await this._wipeBrowserSession(context, page);
  }

  _extractSessionToken(cookies) {
    const hit = cookies.find(
      (c) => c.name === "session_token" || c.name === "sessionToken",
    );
    return hit?.value || null;
  }

  async _generateToken({ accountId, account, stateMachine }) {
    let gen = null;
    let recycleGenerator = false;
    const id = String(accountId);
    try {
      // Final guard: never mint a second token that would revoke the JSON one
      if (sessionTokenStore.has(id) || sessionPool.get(id)) {
        logger.info(
          "LOGIN_WORKER",
          `Skip token gen for ${account?.email || id} — already stored or in visit pool`,
        );
        this._enqueuedIds.delete(id);
        return;
      }

      stateMachine.startLoginAttempt();
      gen = await this._acquireGenerator();
      const { page, context } = gen;

      // Hard wipe any previous account session before this login.
      await this._wipeBrowserSession(context, page);

      const detection = this._setupLoginDetection(page, account, stateMachine);

      logger.info("LOGIN_WORKER", `[LOGIN] opening usercenter for ${account.email}`);
      try {
        await page.bringToFront();
      } catch { }
      await page.goto(MIDAS_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      logger.info(
        "LOGIN_WORKER",
        `[LOGIN] page url=${page.url()} for ${account.email}`,
      );

      const alreadyLoggedIn = await page.evaluate(() => {
        return document.querySelector('div[class*="userInfoText"]') !== null;
      });

      let ok = false;
      if (alreadyLoggedIn) {
        detection.resolve(true);
        ok = true;
      } else {
        await this._withTimeout(
          this._fillLoginForm(page, account),
          Math.max(LOGIN_TIMEOUT_MS * 2, 60000),
          `Login form timed out for ${account.email}`,
        );
        logger.info(
          "LOGIN_WORKER",
          `Login form submitted for ${account.email}, waiting for getLoginInfoV2...`,
        );
        detection.startTimeout();
        const result = await detection.promise;
        if (result === "busy") {
          this._markBusyForRetry(accountId, account, stateMachine);
          return;
        }
        ok = result === true;
      }

      if (!ok) {
        await this._handleLoginFailure(accountId, account, stateMachine);
        return;
      }

      const cookies = await context.cookies();
      const sessionToken = this._extractSessionToken(cookies);
      if (!sessionToken) {
        logger.warn(
          "LOGIN_WORKER",
          `Login OK but no session_token cookie for ${account.email}`,
        );
        await this._handleLoginFailure(accountId, account, stateMachine);
        return;
      }

      await sessionTokenStore.put(accountId, sessionToken, account.email);
      stateMachine.markAuthenticated(
        stateMachine.uid,
        stateMachine.token,
        cookies,
      );
      // Generators do not keep the session — reset to INIT for token-only flow
      stateMachine.forceTransition(States.INIT);
      stateMachine.cookies = null;
      stateMachine.loginRetryCount = 0;

      const db = getDatabase();
      await db.exec("UPDATE accounts SET login_fail_count = 0 WHERE id = ?", [
        accountId,
      ]);

      this._busyMode = false;
      this._enqueuedIds.delete(String(accountId));

      logger.success(
        "LOGIN_WORKER",
        `Token saved for ${account.email} (store=${sessionTokenStore.count()}, pool=${this._poolOccupiedCount()})`,
      );

      if (typeof this._onTokenSaved === "function") {
        Promise.resolve(
          this._onTokenSaved({ accountId, account, sessionToken }),
        ).catch(() => { });
      }
    } catch (error) {
      const msg = String(error?.message || "").toLowerCase();
      // Real MidasBuy busy signals only — not password/form timeouts
      if (msg.includes("midasbuy busy")) {
        logger.warn(
          "LOGIN_WORKER",
          `MidasBuy busy for ${account.email}: ${error.message}`,
        );
        this._markBusyForRetry(accountId, account, stateMachine);
        return;
      }
      if (
        msg.includes("cdp") ||
        msg.includes("chrome") ||
        msg.includes("eacces") ||
        msg.includes("has been closed") ||
        msg.includes("econnrefused") ||
        msg.includes("no chrome")
      ) {
        recycleGenerator = true;
        logger.warn(
          "LOGIN_WORKER",
          `Browser unavailable for ${account.email} (not a login fail): ${error.message.split("\n")[0]}`,
        );
        this._markBusyForRetry(accountId, account, stateMachine);
        return;
      }
      if (this._isPasswordStepFailure(error)) {
        recycleGenerator = true;
        logger.warn(
          "LOGIN_WORKER",
          `Password step stuck for ${account.email} — marking 1 fail and recycling generator browser`,
        );
      } else {
        logger.error(
          "LOGIN_WORKER",
          `Token gen failed for ${account.email}: ${error.message}`,
        );
      }
      try {
        await this._handleLoginFailure(accountId, account, stateMachine);
      } catch { }
    } finally {
      if (gen) {
        // Always close the browser after each account — never leave Chrome windows around.
        await this._recycleGenerator(gen);
      }
      this._enqueuedIds.delete(String(accountId));
    }
  }

  async _handleLoginFailure(accountId, account, stateMachine) {
    const db = getDatabase();

    // Increment DB fail count — DB is source of truth across restarts
    await db.exec(
      "UPDATE accounts SET login_fail_count = login_fail_count + 1 WHERE id = ?",
      [accountId],
    );
    const row = await db.one(
      "SELECT login_fail_count, status FROM accounts WHERE id = ?",
      [accountId],
    );
    const failCount = Number(row?.login_fail_count || 0);

    // Sync memory from DB (do NOT use markInvalid() — it would ++ again)
    stateMachine.forceTransition(States.INVALID_SESSION);
    stateMachine.uid = null;
    stateMachine.token = null;
    stateMachine.cookies = null;
    stateMachine.loginRetryCount = failCount;
    this._enqueuedIds.delete(String(accountId));

    logger.warn(
      "LOGIN_WORKER",
      `Login fail for ${account.email}: db login_fail_count=${failCount}/${LOGIN_RETRY_MAX}`,
    );

    if (failCount >= LOGIN_RETRY_MAX) {
      await db.exec(
        "UPDATE accounts SET status = 'need_review', login_fail_count = ? WHERE id = ?",
        [failCount, accountId],
      );
      if (this.bot) {
        notifyAdmins(
          this.bot,
          `⚠️ Account <code>${account.email}</code> marked as <b>NEED_REVIEW</b> after ${failCount} consecutive login failures.`,
        ).catch(() => { });
      }
      try {
        const browserPoolService = require("./browserPoolService");
        await browserPoolService.onAccountPermanentlyFailed(accountId);
      } catch { }
    } else {
      // Park this account — do not immediate-retry. Refill prefers lower fail counts first.
      if (account) account.login_fail_count = failCount;
      logger.info(
        "LOGIN_WORKER",
        `Parked ${account.email} after fail (${failCount}/${LOGIN_RETRY_MAX}); will retry later behind fresher accounts`,
      );
      try {
        const browserPoolService = require("./browserPoolService");
        browserPoolService._scheduleTokenRefill?.();
      } catch { }
    }
  }

  _markBusyForRetry(accountId, account, stateMachine) {
    this._busyMode = true;
    this._busyCooldownUntil = Date.now() + LOGIN_BUSY_RETRY_DELAY_MS;
    stateMachine.forceTransition(States.LOGIN_PENDING);
    this._enqueuedIds.delete(String(accountId));

    if (this._busyReenqueueMap.has(accountId)) return;
    const timer = setTimeout(() => {
      this._busyReenqueueMap.delete(accountId);
      // Prefer other accounts first; schedule global refill then soft-retry this one via DB gate
      try {
        const browserPoolService = require("./browserPoolService");
        browserPoolService._scheduleTokenRefill?.();
      } catch { }
      this.enqueue(accountId, account, stateMachine, true).catch(() => { });
      this.processQueue();
    }, LOGIN_BUSY_RETRY_DELAY_MS);
    this._busyReenqueueMap.set(accountId, timer);

    logger.warn(
      "LOGIN_WORKER",
      `Busy mode: retry ${account.email} in ${LOGIN_BUSY_RETRY_DELAY_MS / 1000}s`,
    );
  }

  _setupLoginDetection(page, account, stateMachine) {
    let resolveFunc;
    let resolved = false;
    let timeoutId = null;
    let responseHandler = null;

    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (responseHandler) page.off("response", responseHandler);
      timeoutId = null;
      responseHandler = null;
    };

    const promise = new Promise((resolve) => {
      resolveFunc = (value) => {
        if (!resolved) {
          resolved = true;
          cleanup();
          resolve(value);
        }
      };
    });

    const startTimeout = () => {
      timeoutId = setTimeout(() => {
        logger.warn(
          "LOGIN_WORKER",
          `Login timeout for ${account.email}`,
        );
        resolveFunc(false);
      }, LOGIN_DETECTION_TIMEOUT_MS);
    };

    responseHandler = async (res) => {
      if (resolved) return;
      try {
        if (
          !res.url().includes("/interface/getLoginInfoV2") &&
          !res.url().includes("/interface/getUserInfo")
        ) {
          return;
        }
        const data = await res.json().catch(() => null);
        if (!data) return;

        if (data?.ret === 0 && data?.data?.user?.uid) {
          stateMachine.uid = String(data.data.user.uid);
          stateMachine.token = data.data.user.token || null;
          resolveFunc(true);
        } else if (data?.ret !== 0) {
          this._markBusyForRetry(
            account.id,
            account,
            stateMachine,
          );
          resolveFunc("busy");
        }
      } catch (e) {
        logger.warn(
          "LOGIN_WORKER",
          `Login detect parse error for ${account.email}: ${e.message}`,
        );
      }
    };

    page.on("response", responseHandler);
    return { promise, resolve: resolveFunc, startTimeout };
  }

  async _resolveLoginScope(page) {
    // Prefer #login-iframe; otherwise any child frame that already has an email input.
    const iframeLoc = page.frameLocator("#login-iframe");
    const iframeEmail = iframeLoc.locator('input[type="email"]');
    try {
      await page.locator("#login-iframe").waitFor({
        state: "attached",
        timeout: 20000,
      });
      await iframeEmail.waitFor({ state: "visible", timeout: 25000 });
      return iframeLoc;
    } catch { }

    for (const frame of page.frames()) {
      try {
        const handle = await frame
          .locator('input[type="email"]')
          .first()
          .elementHandle({ timeout: 1500 });
        if (handle) {
          await handle.dispose().catch(() => { });
          return frame;
        }
      } catch { }
    }

    const pageEmail = page.locator('input[type="email"]');
    try {
      await pageEmail.first().waitFor({ state: "visible", timeout: 8000 });
      return page;
    } catch { }

    const dump = await page
      .evaluate(() => {
        const iframe = document.querySelector("#login-iframe");
        const inputs = Array.from(document.querySelectorAll("input"))
          .slice(0, 20)
          .map((i) => `${i.type}:${i.name || i.id || i.className}`)
          .join(", ");
        return {
          url: location.href,
          hasLoginIframe: !!iframe,
          iframeSrc: iframe?.src || null,
          inputs,
          frames: window.frames?.length ?? 0,
        };
      })
      .catch((e) => ({ error: e.message }));
    throw new Error(
      `Login email field not found (dom=${JSON.stringify(dump)})`,
    );
  }

  async _fillLoginForm(page, account) {
    logger.info("LOGIN_WORKER", `[LOGIN] waiting for email field for ${account.email}`);
    const scope = await this._resolveLoginScope(page);
    const email = scope.locator('input[type="email"]');
    await email.first().waitFor({ state: "visible", timeout: 15000 });
    await email.first().click({ timeout: 5000 }).catch(() => { });
    await email.first().fill(account.email);
    logger.info("LOGIN_WORKER", `[LOGIN] email filled for ${account.email}`);

    const confirmBtn = scope.locator("div.btn.comfirm-btn").first();
    await confirmBtn.waitFor({ state: "visible", timeout: 10000 });

    let networkBusyDetected = false;
    const busyNetworkListener = async (res) => {
      try {
        if (res.url().includes("/interface/") || res.url().includes("/api/")) {
          const json = await res.json().catch(() => null);
          if (json && typeof json.ret === "number" && json.ret !== 0) {
            networkBusyDetected = true;
          }
        }
      } catch { }
    };
    page.on("response", busyNetworkListener);

    const PASSWORD_OR_BUSY_TIMEOUT = Math.max(
      15_000,
      LOGIN_TIMEOUT_MS,
    );
    let passwordVisible = false;

    try {
      await confirmBtn.click({ force: true });

      logger.info(
        "LOGIN_WORKER",
        `Email submitted for ${account.email}, waiting for password step...`,
      );

      const start = Date.now();
      while (Date.now() - start < PASSWORD_OR_BUSY_TIMEOUT) {
        if (networkBusyDetected) {
          throw new Error(
            `Midasbuy busy: "network-level ret != 0 during email step"`,
          );
        }

        const domBusy = await this._checkBusyMessageInIframe(page);
        if (domBusy) {
          throw new Error(`Midasbuy busy: "${domBusy}"`);
        }

        const pwdField = await scope
          .locator('input[type="password"]')
          .isVisible()
          .catch(() => false);
        if (pwdField) {
          passwordVisible = true;
          break;
        }

        const elapsed = Date.now() - start;
        if (elapsed > 10000 && elapsed % 8000 < 900) {
          const iframeContent = await page
            .evaluate(() => {
              const iframeEl = document.querySelector("#login-iframe");
              if (!iframeEl) return "no login iframe found in DOM";
              try {
                const doc =
                  iframeEl.contentDocument || iframeEl.contentWindow?.document;
                if (!doc) return "iframe contentDocument null (cross-origin)";
                const body = doc.body;
                if (!body) return "iframe body null";
                const visibleText =
                  body.innerText?.substring(0, 500) || "no text";
                const inputTypes = Array.from(doc.querySelectorAll("input"))
                  .map((i) => `${i.type}:${i.name || i.id || "unnamed"}`)
                  .join(", ");
                const btnTexts = Array.from(
                  doc.querySelectorAll("div.btn, button, .comfirm-btn"),
                )
                  .map((b) => b.innerText?.trim())
                  .filter(Boolean)
                  .join(", ");
                return `text: ${visibleText} | inputs: ${inputTypes} | buttons: ${btnTexts}`;
              } catch (e) {
                return `iframe access error: ${e.message}`;
              }
            })
            .catch((e) => `page evaluate error: ${e.message}`);
          logger.warn(
            "LOGIN_WORKER",
            `Password field not visible after ${Math.round(elapsed / 1000)}s for ${account.email} — iframe content: ${iframeContent}`,
          );
        }

        await page.waitForTimeout(800);
      }
    } finally {
      page.off("response", busyNetworkListener);
    }

    if (!passwordVisible) {
      throw new Error(
        `PASSWORD_FIELD_MISSING: Password field never became visible for ${account.email} after ${PASSWORD_OR_BUSY_TIMEOUT / 1000}s`,
      );
    }

    await scope.locator('input[type="password"]').fill(account.password);

    const checkbox = scope.locator("div.check");
    await checkbox.waitFor({ state: "attached", timeout: 15000 });
    await checkbox.scrollIntoViewIfNeeded();
    await checkbox.click({ force: true });

    await scope.locator("div.btn.comfirm-btn").first().click({ force: true });

    logger.info(
      "LOGIN_WORKER",
      `Password + remember-me submitted for ${account.email}`,
    );
  }

  async _checkBusyMessageInIframe(page) {
    try {
      const iframe = page.frameLocator("#login-iframe");
      const selectors = [
        "div.error-msg",
        "div.toast-msg",
        "div.err-tip",
        "div.toast",
        "p.err",
        "div[class*='error']",
        "div[class*='toast']",
      ];
      for (const sel of selectors) {
        const text = await iframe
          .locator(sel)
          .innerText({ timeout: 1500 })
          .catch(() => "");
        if (text) {
          const lower = text.toLowerCase();
          for (const pattern of BUSY_TEXT_PATTERNS) {
            if (lower.includes(pattern)) return pattern;
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  _withTimeout(promise, timeoutMs, message) {
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      clearTimeout(timeoutId);
    });
  }

  async closeAllGenerators() {
    this._forceClosing = true;
    this._generation++;
    for (const timer of this._loginDelayTimers) clearTimeout(timer);
    this._loginDelayTimers.clear();
    for (const timer of this._busyReenqueueMap.values()) clearTimeout(timer);
    this._busyReenqueueMap.clear();

    const gens = [...this._generators];
    this._generators = [];
    await Promise.allSettled(gens.map((g) => this._disposeGeneratorBrowser(g)));
    this._killAllLoginChromeSync();
    this.queue = [];
    this._enqueuedIds.clear();
    this.activeLogins = 0;
    this._forceClosing = false;
    logger.info("LOGIN_WORKER", "Login browser closed");
  }
}

module.exports = new LoginWorker();

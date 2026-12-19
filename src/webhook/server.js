const express = require("express");
const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");

function normalizePhone(phone) {
  if (!phone) return null;

  let p = phone.replace(/\D/g, "");

  if (p.startsWith("20") && p.length === 12) {
    p = "+" + p;
  } else if (p.startsWith("01") && p.length === 11) {
    p = "+2" + p;
  }

  return p;
}

function parseVodafoneSMS(text, receiverPhone = null) {
  let normalized = text
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/\r/g, "")
    .trim();

  let amount = null;
  let amountSource = null;
  let amountRawMatch = null;

  const mablaghMatch = normalized.match(/مبلغ\s*(\d+(?:\.\d{1,2})?)/);
  if (mablaghMatch) {
    amount = parseFloat(mablaghMatch[1]);
    amountSource = "mablagh";
    amountRawMatch = mablaghMatch[0];
  }

  if (amount === null) {
    const currencyMatch = normalized.match(
      /(\d+(?:\.\d{1,2})?)\s*(جنيه|ج\.م|EGP)/i,
    );
    if (currencyMatch) {
      amount = parseFloat(currencyMatch[1]);
      amountSource = "currency";
      amountRawMatch = currencyMatch[0];
    }
  }

  if (amount === null) {
    const decimalMatches = normalized.match(/\d+\.\d{1,2}/g) || [];
    if (decimalMatches.length > 0) {
      amount = parseFloat(decimalMatches[0]);
      amountSource = "decimal";
      amountRawMatch = decimalMatches[0];
    }
  }

  let textWithoutAmount = normalized;
  if (amountRawMatch) {
    textWithoutAmount = textWithoutAmount.replace(amountRawMatch, "");
  }

  const allNumbers = textWithoutAmount.match(/\d+/g) || [];

  let senderPhone = null;
  let reference = null;
  const potentialPhones = [];

  allNumbers.forEach((num) => {
    if (num.length === 11 && /^(010|011|012|015)/.test(num)) {
      potentialPhones.push(num);
    } else if (num.length === 10 || num.length === 12) {
      reference = num;
    }
  });

  if (potentialPhones.length > 0) {
    if (receiverPhone) {
      senderPhone = potentialPhones.find((p) => p !== receiverPhone) || null;
    } else {
      senderPhone = potentialPhones[0];
    }
  }

  console.log(
    "PARSED RESULTS -> AMOUNT:",
    amount,
    "AMOUNT SOURCE:",
    amountSource,
    "SENDER PHONE:",
    senderPhone,
    "REF:",
    reference,
  );

  return {
    amount,
    senderPhone,
    normalizedPhone: senderPhone ? normalizePhone(senderPhone) : null,
    reference,
  };
}

function createWebhookServer(port = 3000) {
  const app = express();
  app.use(
    express.json({
      charset: "utf-8",
      // Keep the raw body so signed requests (MO bot API) can be checked.
      verify: (req, res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(express.text({ charset: "utf-8" }));
  app.use(express.urlencoded({ charset: "utf-8" }));

  app.post("/vodafone-webhook", async (req, res) => {
    try {
      const webhookSecret = process.env.WEBHOOK_SECRET;
      const headerSecret = req.headers["x-webhook-secret"];

      if (!webhookSecret || headerSecret !== webhookSecret) {
        logger.warn("WEBHOOK", "Invalid webhook secret");
        return res.status(401).json({ error: "Unauthorized" });
      }

      const { from, text, sentStamp, receivedStamp, sim } = req.body;

      if (!text) {
        logger.warn("WEBHOOK", "Missing SMS text");
        return res.status(400).json({ error: "Missing SMS text" });
      }

      const parsed = parseVodafoneSMS(text);

      if (!parsed.amount || !parsed.senderPhone) {
        logger.warn(
          "WEBHOOK",
          `Could not parse amount/phone from SMS. amount=${parsed.amount} phone=${parsed.senderPhone} raw=${text}`,
        );
        return res.status(400).json({
          error: "Could not parse amount or sender phone from SMS text",
        });
      }

      const phone = normalizePhone(parsed.senderPhone);
      const createdAt = new Date().toISOString();

      const db = getDatabase();
      await db.exec(
        "INSERT INTO vodafone_messages (phone, amount, reference, raw_message, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        [
          phone,
          parsed.amount,
          parsed.reference || null,
          text,
          "pending",
          createdAt,
        ],
      );

      logger.info(
        "WEBHOOK",
        `Vodafone SMS recorded: sender=${phone}, amount=${parsed.amount}, ref=${parsed.reference}`,
      );

      res.status(200).json({
        success: true,
        message: "SMS recorded",
        parsed: { phone, amount: parsed.amount, reference: parsed.reference },
      });
    } catch (error) {
      logger.error("WEBHOOK", `Webhook error: ${error.message}`);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Shared GearUp stock for the MO bot (off until a key is set).
  require("../services/moBotGearupApi").register(app);

  app.get("/health", (req, res) => {
    res.status(200).json({ status: "ok" });
  });

  const server = app.listen(port, () => {
    logger.info("WEBHOOK", `Webhook server started on port ${port}`);
  });

  return server;
}

module.exports = { createWebhookServer };

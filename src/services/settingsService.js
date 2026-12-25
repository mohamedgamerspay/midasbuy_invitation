const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");

// The owner asked (2026-12-25) for the "55 Links" package (no free links)
// to be the first package in every list, for users and in the admin panel.
// Order only: no package data is changed.
const FIRST_PACKAGE = { links_count: 55, free_links: 0 };

function pinFirstPackage(packages) {
  const list = Array.isArray(packages) ? packages : [];
  const isFirst = (p) =>
    Number(p.links_count) === FIRST_PACKAGE.links_count &&
    Number(p.free_links || 0) === FIRST_PACKAGE.free_links;
  return [...list.filter(isFirst), ...list.filter((p) => !isFirst(p))];
}

class SettingsService {
  async getSetting(key) {
    try {
      const db = getDatabase();
      const result = await db.one("SELECT value FROM settings WHERE [key] = ?", [
        key,
      ]);
      return result?.value || null;
    } catch (error) {
      logger.error("SettingsService", `getSetting error: ${error.message}`);
      throw error;
    }
  }

  async setSetting(key, value) {
    try {
      const db = getDatabase();
      await db.exec(
        `MERGE settings AS target
         USING (SELECT ? AS [key], ? AS value) AS source
         ON target.[key] = source.[key]
         WHEN MATCHED THEN UPDATE SET value = source.value
         WHEN NOT MATCHED THEN INSERT ([key], value) VALUES (source.[key], source.value);`,
        [key, value],
      );
    } catch (error) {
      logger.error("SettingsService", `setSetting error: ${error.message}`);
      throw error;
    }
  }

  async getAllSettings() {
    try {
      const db = getDatabase();
      const results = await db.all("SELECT [key], value FROM settings");
      const settings = {};
      for (const row of results) {
        settings[row.key] = row.value;
      }
      return settings;
    } catch (error) {
      logger.error("SettingsService", `getAllSettings error: ${error.message}`);
      throw error;
    }
  }

  async getPaymentMethods() {
    try {
      const settings = await this.getAllSettings();
      return {
        binance_id: settings.binance_id || "",
        bybit_id: settings.bybit_id || "",
        trc20_address: settings.trc20_address || "",
        bep20_address: settings.bep20_address || "",
        vodafone_number: settings.vodafone_number || "",
      };
    } catch (error) {
      logger.error(
        "SettingsService",
        `getPaymentMethods error: ${error.message}`,
      );
      throw error;
    }
  }

  async getPaymentAPICredentials() {
    try {
      const settings = await this.getAllSettings();
      return {
        binance_api_key: settings.binance_api_key || "not_set",
        binance_api_secret: settings.binance_api_secret || "not_set",
        bybit_api_key: settings.bybit_api_key || "not_set",
        bybit_api_secret: settings.bybit_api_secret || "not_set",
      };
    } catch (error) {
      logger.error(
        "SettingsService",
        `getPaymentAPICredentials error: ${error.message}`,
      );
      throw error;
    }
  }

  async getPackages() {
    try {
      const db = getDatabase();
      const packages = await db.all(
        "SELECT * FROM packages WHERE active = 1 AND (package_type IS NULL OR package_type = 'links') ORDER BY links_count ASC",
      );
      return pinFirstPackage(packages);
    } catch (error) {
      logger.error("SettingsService", `getPackages error: ${error.message}`);
      throw error;
    }
  }

  async getTimedInfinityPackages() {
    try {
      const db = getDatabase();
      return await db.all(
        "SELECT * FROM packages WHERE active = 1 AND package_type = 'timed_infinity' ORDER BY duration_minutes ASC, id ASC",
      );
    } catch (error) {
      logger.error(
        "SettingsService",
        `getTimedInfinityPackages error: ${error.message}`,
      );
      throw error;
    }
  }

  async getPackageById(packageId) {
    try {
      const db = getDatabase();
      return await db.one("SELECT * FROM packages WHERE id = ? AND active = 1", [
        packageId,
      ]);
    } catch (error) {
      logger.error("SettingsService", `getPackageById error: ${error.message}`);
      throw error;
    }
  }

  async addPackage(
    name,
    linksCount,
    freeLinks,
    price,
    priceEgp,
    { packageType = "links", durationMinutes = null } = {},
  ) {
    try {
      const db = getDatabase();
      await db.exec(
        "INSERT INTO packages (name, links_count, free_links, price, price_egp, active, package_type, duration_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          name,
          linksCount,
          freeLinks,
          price,
          priceEgp,
          1,
          packageType || "links",
          durationMinutes,
        ],
      );
    } catch (error) {
      logger.error("SettingsService", `addPackage error: ${error.message}`);
      throw error;
    }
  }

  async updateTimedInfinityPackage(
    packageId,
    name,
    price,
    priceEgp,
    durationMinutes,
  ) {
    try {
      const db = getDatabase();
      await db.exec(
        `UPDATE packages
         SET name = ?, price = ?, price_egp = ?, duration_minutes = ?, links_count = 0, free_links = 0
         WHERE id = ? AND package_type = 'timed_infinity' AND active = 1`,
        [name, price, priceEgp, durationMinutes, packageId],
      );
    } catch (error) {
      logger.error(
        "SettingsService",
        `updateTimedInfinityPackage error: ${error.message}`,
      );
      throw error;
    }
  }

  async updatePackage(packageId, name, linksCount, freeLinks, price, priceEgp) {
    try {
      const db = getDatabase();
      await db.exec(
        "UPDATE packages SET name = ?, links_count = ?, free_links = ?, price = ?, price_egp = ? WHERE id = ? AND (package_type IS NULL OR package_type = 'links')",
        [name, linksCount, freeLinks, price, priceEgp, packageId],
      );
    } catch (error) {
      logger.error("SettingsService", `updatePackage error: ${error.message}`);
      throw error;
    }
  }

  async deletePackage(packageId) {
    try {
      const db = getDatabase();
      await db.exec("UPDATE packages SET active = 0 WHERE id = ?", [packageId]);
    } catch (error) {
      logger.error("SettingsService", `deletePackage error: ${error.message}`);
      throw error;
    }
  }

  async recalculateAllPackagePrices(pricePerLinkUsd, pricePerLinkEgp) {
    try {
      const db = getDatabase();
      const packages = await db.all(
        "SELECT * FROM packages WHERE active = 1 AND (package_type IS NULL OR package_type = 'links')",
      );
      for (const pkg of packages) {
        const newPrice = pkg.links_count * pricePerLinkUsd;
        const newPriceEgp = pkg.links_count * pricePerLinkEgp;
        await db.exec("UPDATE packages SET price = ?, price_egp = ? WHERE id = ?", [
          newPrice,
          newPriceEgp,
          pkg.id,
        ]);
      }
      return packages;
    } catch (error) {
      logger.error(
        "SettingsService",
        `recalculateAllPackagePrices error: ${error.message}`,
      );
      throw error;
    }
  }
}

module.exports = new SettingsService();

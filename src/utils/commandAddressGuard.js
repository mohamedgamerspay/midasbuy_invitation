/**
 * In groups several bots share the chat. A command written for another bot,
 * like "/start@OtherBot", must be ignored here. Commands with no "@name" or
 * with this bot's own username still work as before.
 *
 * Installed as a processUpdate wrapper, so it runs before every handler
 * (onText and bot.on("message") alike).
 */

const logger = require("./logger");

const COMMAND_TARGET_RE = /^\/[A-Za-z0-9_]+@([A-Za-z0-9_]+)/;

function commandTarget(text) {
  if (typeof text !== "string") return null;
  const match = text.trimStart().match(COMMAND_TARGET_RE);
  return match ? match[1] : null;
}

function isForAnotherBot(update, ownUsername) {
  if (!ownUsername) return false;
  const msg = update?.message || update?.edited_message;
  if (!msg) return false;
  const target = commandTarget(msg.text ?? msg.caption);
  if (!target) return false;
  return target.toLowerCase() !== String(ownUsername).toLowerCase();
}

function installCommandAddressGuard(bot) {
  if (!bot || bot._commandAddressGuardInstalled) return bot;
  bot._commandAddressGuardInstalled = true;

  let ownUsername = process.env.BOT_USERNAME
    ? String(process.env.BOT_USERNAME).replace(/^@/, "")
    : null;

  const loadUsername = () =>
    bot
      .getMe()
      .then((me) => {
        if (me?.username) ownUsername = me.username;
      })
      .catch((error) => {
        logger.warn("BOT", `getMe for command guard failed: ${error.message}`);
      });
  loadUsername();

  const originalProcessUpdate = bot.processUpdate.bind(bot);
  bot.processUpdate = function commandAddressGuarded(update) {
    if (!ownUsername) loadUsername();
    if (isForAnotherBot(update, ownUsername)) return undefined;
    return originalProcessUpdate(update);
  };

  return bot;
}

module.exports = { installCommandAddressGuard, isForAnotherBot, commandTarget };

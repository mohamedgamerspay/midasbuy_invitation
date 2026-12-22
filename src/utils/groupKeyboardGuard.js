/**
 * Keep the reply keyboard (the big menu / admin control panel buttons) out of
 * group chats. The menu should only show in the bot's private chat.
 *
 * Works at the lowest send layer, so every path (start, menu refresh,
 * notifications, ...) is covered. In a group/supergroup/channel chat:
 *   - a reply keyboard is replaced by remove_keyboard, which also clears a
 *     keyboard that was shown there before;
 *   - inline buttons (Approve, Cancel, links, ...) are kept as they are.
 * Private chats are not touched.
 */

function isGroupChatId(chatId) {
  if (chatId === null || chatId === undefined) return false;
  const value = String(chatId).trim();
  // Private chats have positive ids; groups, supergroups and channels have
  // negative ids. "@name" targets a public channel/group by username.
  return value.startsWith("-") || value.startsWith("@");
}

function parseMarkup(markup) {
  if (!markup) return null;
  if (typeof markup === "string") {
    try {
      return JSON.parse(markup);
    } catch (_) {
      return null;
    }
  }
  return typeof markup === "object" ? markup : null;
}

function stripReplyKeyboard(chatId, options) {
  if (!options || !isGroupChatId(chatId)) return options;
  const markup = parseMarkup(options.reply_markup);
  if (!markup || !Array.isArray(markup.keyboard)) return options;
  return { ...options, reply_markup: { remove_keyboard: true } };
}

function wrap(bot, name, optionsIndex) {
  const original = bot[name];
  if (typeof original !== "function") return;
  bot[name] = function groupKeyboardGuarded(...args) {
    if (args.length > optionsIndex) {
      args[optionsIndex] = stripReplyKeyboard(args[0], args[optionsIndex]);
    }
    return original.apply(this, args);
  };
}

/**
 * Call right after installCustomEmoji(bot): it wraps the raw senders that
 * every higher layer ends up calling.
 */
function installGroupKeyboardGuard(bot) {
  if (!bot || bot._groupKeyboardGuardInstalled) return bot;
  bot._groupKeyboardGuardInstalled = true;

  // (chatId, text, options)
  wrap(bot, "_rawSendMessage", 2);
  // (chatId, file, options, ...)
  wrap(bot, "_rawSendPhoto", 2);
  wrap(bot, "_rawSendVideo", 2);
  wrap(bot, "_rawSendDocument", 2);
  wrap(bot, "sendAnimation", 2);
  wrap(bot, "sendAudio", 2);
  wrap(bot, "sendVoice", 2);
  wrap(bot, "sendSticker", 2);
  wrap(bot, "copyMessage", 3);

  return bot;
}

module.exports = {
  installGroupKeyboardGuard,
  isGroupChatId,
  stripReplyKeyboard,
};

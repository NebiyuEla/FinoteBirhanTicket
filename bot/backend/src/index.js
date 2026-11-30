import { config, assertRuntimeConfig } from './config.js';
import { TicketDatabase } from './db.js';
import { TelegramBotApi, inlineKeyboard, replyKeyboard, removeKeyboard } from './telegram.js';
import { VerifyEtClient, looksLikePaymentReference, extractPaymentReference, parsePaymentReference } from './verifyEt.js';
import { ticketLauncherKeyboard, ticketLauncherInline, parseBuyerTicketDeepLink, parseSellerTicketDeepLink } from './miniAppTransport.js';
import { deliverReceiptToAdmins } from './adminReceipt.js';
import { generateTicketPng } from './ticketImage.js';
import { processUpdateBatch } from './updateDispatcher.js';
import {
  amountForPackage, csvEscape, encodeUnavailableBitset, formatNumber, htmlEscape,
  maskPhone, normalizePhone, packagePools, safeJsonParse, shortCode, truncate
} from './utils.js';

assertRuntimeConfig();

const BOT_BUILD = '1.4.0';

const db = new TicketDatabase(config.dbPath, {
  reservationMinutes: config.reservationMinutes,
  manualReviewMinutes: config.manualReviewMinutes
});
const bot = new TelegramBotApi(config.botToken);
const verifier = new VerifyEtClient({
  apiKey: config.verifyEtApiKey,
  baseUrl: config.verifyEtBaseUrl,
  pollTimeoutSeconds: config.pollTimeoutSeconds
});

bootstrapRuntimeSettings();

function langOf(telegramId) { return db.getUserLanguage(telegramId); }
function tr(telegramId, am, en) { return langOf(telegramId) === 'en' ? en : am; }
function prizeSetting(pool, lang) {
  const language = lang === 'en' ? 'en' : 'am';
  if (Number(pool) === 100 && language === 'am') return 'በእንጨት የተደጎሰ መጽሐፍ ቅዱስ';
  return db.getSetting(`prize_${pool}_${language}`) || '';
}

let botInfo = null;
let stopping = false;
let offset = 0;
let inlineBuyerFrontendReady = false;
let inlineSellerFrontendReady = false;

async function probeInlineBuyerFrontend() {
  // Never turn on inline launcher until its matching JavaScript is genuinely
  // deployed. Otherwise existing working keyboard purchases would regress.
  try {
    const response = await fetch(config.miniAppUrl, {
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(4000)
    });
    const html = response.ok ? await response.text() : '';
    inlineBuyerFrontendReady = html.includes('app.js?v=20261029-inline-ticket-');
    inlineSellerFrontendReady = html.includes('20261105-inline-seller-v1');
  } catch {
    inlineBuyerFrontendReady = false;
    inlineSellerFrontendReady = false;
  }
}

main().catch((error) => {
  console.error('[fatal]', error);
  process.exitCode = 1;
});

async function main() {
  botInfo = await bot.getMe();
  console.log(`[boot] @${botInfo.username} (${botInfo.id})`);
  void probeInlineBuyerFrontend();
  setInterval(() => { void probeInlineBuyerFrontend(); }, 5 * 60_000).unref();
  db.releaseExpiredReservations();
  setInterval(() => {
    try { db.releaseExpiredReservations(); } catch (error) { console.error('[cleanup]', error); }
  }, 60_000).unref();

  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  while (!stopping) {
    try {
      const updates = await bot.getUpdates({
        offset,
        timeout: 30,
        allowed_updates: ['message', 'callback_query']
      });
      if (updates.length) {
        // Telegram acknowledges the batch on the next poll. Keep each chat in
        // order, but never block unrelated chats behind a slow payment check.
        offset = updates.at(-1).update_id + 1;
        await processUpdateBatch(updates, handleUpdate, async (update, error) => {
          console.error('[update]', update.update_id, error);
          const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
          if (chatId) await safeSend(chatId, 'Something went wrong. Please try again.');
        });
      }
    } catch (error) {
      if (!stopping) {
        console.error('[poll]', error.message);
        await sleep(1800);
      }
    }
  }
}

function stop() {
  stopping = true;
  try { db.close(); } catch {}
}

function bootstrapRuntimeSettings() {
  if (config.adminTelegramId && !db.isAdmin(config.adminTelegramId)) {
    db.addAdmin(config.adminTelegramId);
  }

  const hasDefaultPayment =
    config.defaultPaymentProvider &&
    config.defaultPaymentAccountName &&
    config.defaultPaymentAccountNumber;

  if (hasDefaultPayment) {
    const currentProvider = db.getSetting('payment_provider');
    if (!currentProvider) {
      db.setSetting('payment_provider', config.defaultPaymentProvider, config.adminTelegramId);
    } else {
      const compact = String(currentProvider).toLowerCase().replace(/[^a-z0-9]/g, '');
      const defaultCompact = String(config.defaultPaymentProvider).toLowerCase().replace(/[^a-z0-9]/g, '');
      // Earlier builds allowed labels such as "CBE/Telebirr". That is not a valid
      // Verify.et bank identifier. Normalize the FinoteBirhan bank account to CBE.
      if (compact.includes('cbe') && compact.includes('telebirr') && defaultCompact === 'cbe') {
        db.setSetting('payment_provider', 'cbe', config.adminTelegramId);
      }
    }
    if (!db.getSetting('payment_account_name')) {
      db.setSetting('payment_account_name', config.defaultPaymentAccountName, config.adminTelegramId);
    }
    if (!db.getSetting('payment_account_number')) {
      db.setSetting('payment_account_number', config.defaultPaymentAccountNumber, config.adminTelegramId);
    }
  }

  const defaultAccount = db.ensureLegacyPaymentAccount(config.adminTelegramId);
  if (defaultAccount && hasDefaultPayment) {
    const compact = String(defaultAccount.provider || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const defaultCompact = String(config.defaultPaymentProvider || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    // Keep the V10 provider normalization effective after the legacy account is
    // migrated into the V12 multi-account table.
    if (compact.includes('cbe') && compact.includes('telebirr') && defaultCompact === 'cbe') {
      db.updatePaymentAccount(defaultAccount.id, {
        provider: 'cbe',
        accountName: defaultAccount.account_name,
        accountNumber: defaultAccount.account_number
      }, config.adminTelegramId);
    }
  }

  const repairedSellerAccounts = db.repairCorruptedSellerAccounts?.() || 0;
  if (repairedSellerAccounts) console.warn(`[repair] cleared ${repairedSellerAccounts} seller payment account(s) corrupted by menu-label input`);
}

function normalizeNavigationLabel(value) {
  return String(value || '')
    .replace(/[\uFE0E\uFE0F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const MAIN_MENU_NAVIGATION = new Map([
  ['🎫 የእኔ ትኬቶች', 'tickets'], ['🎫 My Tickets', 'tickets'],
  ['🏆 ውጤት', 'results'], ['🏆 Results', 'results'],
  ['📈 የሽያጭ ሪፖርት', 'seller_stats'], ['📈 Seller Stats', 'seller_stats'],
  ['💳 የሻጭ አካውንት', 'seller_account'], ['💳 Seller Account', 'seller_account'],
  ['🌐 ቋንቋ', 'language'], ['🌐 Language', 'language'],
  ['🛠 አስተዳዳሪ', 'admin'], ['🛠 Admin', 'admin'],
  ['🎟 ትኬት ይግዙ', 'buy'], ['🎟 Buy Ticket', 'buy'],
  ['🧾 ትኬት ይሽጡ', 'sell'], ['🧾 Sell Tickets', 'sell']
].map(([label, action]) => [normalizeNavigationLabel(label), action]));

function isMainMenuNavigation(text) {
  return MAIN_MENU_NAVIGATION.has(normalizeNavigationLabel(text));
}

async function handleMainMenuNavigation(telegramId, text) {
  const action = MAIN_MENU_NAVIGATION.get(normalizeNavigationLabel(text));
  if (!action) return false;

  // Navigation always wins over a half-finished wizard/payment input state.
  // Never save button labels such as "Seller Stats" as account/provider data.
  db.clearUserState(telegramId);

  if (action === 'tickets') await showMyTickets(telegramId);
  else if (action === 'results') await showResults(telegramId);
  else if (action === 'seller_stats') await showSellerPanel(telegramId);
  else if (action === 'seller_account') await startSellerAccountSetup(telegramId);
  else if (action === 'language') await showLanguagePicker(telegramId);
  else if (action === 'admin') await showAdminDashboard(telegramId);
  else if (action === 'buy') await sendFreshMiniAppLauncher(telegramId, 'buyer');
  else if (action === 'sell') await sendFreshMiniAppLauncher(telegramId, 'seller');
  return true;
}

async function handleUpdate(update) {
  if (update.callback_query) return handleCallback(update.callback_query);
  const message = update.message;
  if (!message || message.chat?.type !== 'private') return;

  const telegramId = message.from?.id;
  if (!telegramId) return;
  db.ensureUser(telegramId);

  if (message.web_app_data?.data) {
    try {
      return await handleWebAppData(message);
    } finally {
      // Cleaning up the Telegram transport message must never delay the ticket
      // reservation. Do it after processing, without blocking future updates.
      if (message.chat?.id && message.message_id) {
        void bot.deleteMessage(message.chat.id, message.message_id)
          .catch((error) => console.warn('[webapp-message-cleanup]', error.message));
      }
    }
  }

  const text = String(message.text || '').trim();
  if (text.startsWith('/')) {
    const handled = await handleCommand(message, text);
    if (handled) return;
  }

  const user = db.getUser(telegramId);
  if (!user || user.registration_state !== 'complete') {
    return handleRegistrationMessage(message);
  }

  // Reply-keyboard navigation must be handled before any persisted wizard state.
  // This is the hard boundary that prevents menu labels from becoming payment
  // references, account names, account numbers, etc.
  if (await handleMainMenuNavigation(telegramId, text)) return;

  const state = db.getUserState(telegramId);
  if (state) {
    const handled = await handleStateMessage(message, state);
    if (handled) return;
  }

  // Accept a transaction link sent after an image put the payment in manual review.
  if (message.photo?.length || message.document || looksLikePaymentReference(text)) {
    const purchase = db.getOpenPurchaseForUser(telegramId);
    if (purchase && purchase.source === 'direct' &&
        ['awaiting_proof', 'manual_review', 'verification_pending'].includes(purchase.status)) {
      return handlePaymentProof(message, purchase);
    }
  }

  return sendMainMenu(telegramId);
}

async function handleCommand(message, text) {
  const telegramId = message.from.id;
  const [rawCmd, ...parts] = text.split(/\s+/);
  const cmd = rawCmd.split('@')[0].toLowerCase();
  const args = parts.join(' ').trim();

  if (cmd === '/version') {
    await bot.sendMessage(telegramId, `FinoteBirhan Ticket Bot v${BOT_BUILD}`);
    return true;
  }
  if (cmd === '/verifystatus') {
    if (!db.isAdmin(telegramId)) return true;
    const health = await verifier.diagnostics();
    await bot.sendMessage(telegramId, 'Verify.et: ' + health.status + '\n' + health.detail);
    return true;
  }

  if (cmd === '/start') {
    // The original in-message ticket launcher returns selected numbers through
    // Telegram's own /start deep-link. This is not an unauthenticated purchase:
    // handleWebAppData checks that the one-use session belongs to this user.
    const sellerSelection = parseSellerTicketDeepLink(args);
    if (sellerSelection) {
      const seller = db.getSellerByTelegram(telegramId);
      const session = db.getUsableWebSession(sellerSelection.session, telegramId);
      if (!seller || seller.status !== 'approved' || !session || Number(session.seller_id) !== Number(seller.id)) {
        await bot.sendMessage(telegramId, tr(telegramId, 'የሻጭ ምርጫው አልፎታል። ከምናሌው እንደገና ይክፈቱ።', 'Seller selection expired. Open Sell Tickets again.'));
        await sendMainMenu(telegramId);
        return true;
      }
      db.setUserState(telegramId, 'seller_sale_buyer_name', { selection: sellerSelection });
      await bot.sendMessage(telegramId, tr(telegramId, '👤 ለተመረጠው ትኬት የገዢውን ሙሉ ስም ይላኩ።', '👤 Send the buyer full name for the selected ticket.'));
      return true;
    }
    const selection = parseBuyerTicketDeepLink(args);
    if (selection) {
      return handleWebAppData({
        ...message,
        web_app_data: { data: JSON.stringify({ ...selection, lang: langOf(telegramId) }) }
      }).then(() => true);
    }
    const user = db.getUser(telegramId);
    if (!user?.full_name || user.registration_state === 'new') {
      db.setUserState(telegramId, 'register_name');
      await bot.sendMessage(telegramId,
        tr(telegramId,
          '✝️ ፍኖተ ብርሃን ዲጂታል ዕጣ\n\nሙሉ ስምዎን ይላኩ።',
          '✝️ FinoteBirhan Digital Tickets\n\nSend your full name.'),
        { reply_markup: inlineKeyboard([[{ text: 'አማርኛ', callback_data: 'lang:am' }, { text: 'English', callback_data: 'lang:en' }]]) }
      );
      return true;
    }
    if (!user.phone || user.registration_state !== 'complete') {
      db.setUserState(telegramId, 'register_phone');
      await askForPhone(telegramId);
      return true;
    }
    // /start is a clean navigation reset. Keep purchases/reservations intact,
    // but discard stale wizard input so an old Seller Account/payment state
    // cannot swallow the next menu press after a restart/outage.
    db.clearUserState(telegramId);
    const activatedSeller = db.activateSellerIfInvited(telegramId);
    const linkedPurchases = db.linkSellerTicketsForUser(telegramId);
    if (linkedPurchases.length) {
      await bot.sendMessage(telegramId, tr(telegramId, `🎫 በስምዎ ወይም በስልክዎ የተመዘገቡ ${linkedPurchases.length} ትኬት(ዎች) ከአካውንትዎ ጋር ተገናኙ።`, `🎫 We linked ${linkedPurchases.length} ticket purchase${linkedPurchases.length === 1 ? '' : 's'} matching your name or phone number.`));
      for (const purchaseId of linkedPurchases) {
        await sendIssuedTickets(telegramId, purchaseId);
        const winner = db.winnerForPurchase(purchaseId);
        if (winner) await sendPersonalWinnerMessage(telegramId, winner);
      }
    }
    await sendMainMenu(telegramId, activatedSeller ? tr(telegramId, 'የትኬት ሻጭ ፈቃድዎ ነቅቷል።', 'Ticket Seller access is now active.') : tr(telegramId, 'ወደ ፍኖተ ብርሃን ዲጂታል ዕጣ እንኳን ደህና መጡ።', 'Welcome to FinoteBirhan Digital Tickets.'));
    return true;
  }

  if (cmd === '/cancel') {
    db.clearUserState(telegramId);
    const cancelled = db.cancelLatestOpenPurchaseForUser(telegramId, 'Cancelled by user from /cancel');
    await sendMainMenu(telegramId, cancelled ? tr(telegramId, 'ተሰርዟል። የተያዘው ቁጥር እንደገና ነፃ ሆኗል።', 'Cancelled. Your reserved number was released.') : tr(telegramId, 'ተሰርዟል።', 'Cancelled.'));
    return true;
  }

  if (cmd === '/claimadmin') {
    if (db.adminCount() > 0) {
      await bot.sendMessage(telegramId, 'The first administrator has already been claimed.');
      return true;
    }
    if (!args || args !== config.adminSetupCode) {
      await bot.sendMessage(telegramId, 'Invalid setup code.');
      return true;
    }
    db.addAdmin(telegramId);
    await bot.sendMessage(telegramId, '✅ You are now the FinoteBirhan ticket administrator.');
    await showAdminDashboard(telegramId);
    return true;
  }

  if (cmd === '/mytickets') { await showMyTickets(telegramId); return true; }
  if (cmd === '/results') { await showResults(telegramId); return true; }
  if (cmd === '/language' || cmd === '/lang') { await showLanguagePicker(telegramId); return true; }
  if (cmd === '/sellerpanel' || cmd === '/sellerstats') { await showSellerPanel(telegramId); return true; }

  if (cmd === '/admin') { await showAdminDashboard(telegramId); return true; }

  if (['/setpayment','/addpayment','/paymentaccounts','/setdraw','/setprize','/sales','/broadcast','/export','/draw','/redraw','/publish','/addadmin','/addseller','/sellerlist','/suspendseller','/approveseller','/ticket','/customer','/audit','/forceclear'].includes(cmd)) {
    if (!db.isAdmin(telegramId)) {
      await bot.sendMessage(telegramId, 'Admin access required.');
      return true;
    }
    if (cmd === '/setpayment') return adminSetPayment(telegramId, args).then(() => true);
    if (cmd === '/addpayment') return adminAddPayment(telegramId, args).then(() => true);
    if (cmd === '/paymentaccounts') { await showPaymentAccounts(telegramId); return true; }
    if (cmd === '/setdraw') return adminSetDraw(telegramId, args).then(() => true);
    if (cmd === '/setprize') return adminSetPrize(telegramId, args).then(() => true);
    if (cmd === '/sales') return adminSetSales(telegramId, args).then(() => true);
    if (cmd === '/broadcast') return adminBroadcast(telegramId, args).then(() => true);
    if (cmd === '/export') { await adminExport(telegramId); return true; }
    if (cmd === '/draw') { await adminDraw(telegramId); return true; }
    if (cmd === '/redraw') { await adminRedraw(telegramId, Number(args)); return true; }
    if (cmd === '/publish') { await adminPublish(telegramId); return true; }
    if (cmd === '/addadmin') {
      const id = Number(args);
      if (!Number.isSafeInteger(id)) await bot.sendMessage(telegramId, 'Usage: /addadmin TELEGRAM_NUMERIC_ID');
      else { db.addAdmin(id); await bot.sendMessage(telegramId, `Admin added: ${id}`); }
      return true;
    }
    if (cmd === '/addseller') {
      await adminAddSeller(telegramId, args);
      return true;
    }
    if (cmd === '/sellerlist') { await adminSellerList(telegramId); return true; }
    if (cmd === '/suspendseller' || cmd === '/approveseller') {
      const id = Number(args);
      if (!Number.isInteger(id)) await bot.sendMessage(telegramId, `Usage: ${cmd} SELLER_ID`);
      else { const seller = db.setSellerStatus(id, cmd === '/approveseller' ? 'approved' : 'suspended', telegramId); await bot.sendMessage(telegramId, seller ? `${seller.display_name}: ${seller.status}` : 'Seller not found.'); }
      return true;
    }
    if (cmd === '/ticket') { await adminTicketLookup(telegramId, args); return true; }
    if (cmd === '/customer') { await adminCustomerLookup(telegramId, args); return true; }
    if (cmd === '/forceclear') { await adminForceClearCommand(telegramId, args); return true; }
    if (cmd === '/audit') { await adminAudit(telegramId, args); return true; }
  }

  return false;
}

async function handleRegistrationMessage(message) {
  const telegramId = message.from.id;
  const state = db.getUserState(telegramId);
  if (!state || !['register_name','register_phone'].includes(state.state)) {
    db.setUserState(telegramId, 'register_name');
    await bot.sendMessage(telegramId, tr(telegramId, 'እባክዎ መጀመሪያ ሙሉ ስምዎን ይላኩ።', 'Please send your full name first.'));
    return;
  }

  if (state.state === 'register_name') {
    const name = String(message.text || '').trim().replace(/\s+/g, ' ');
    if (name.length < 3 || name.length > 80) {
      await bot.sendMessage(telegramId, tr(telegramId, 'እባክዎ ትክክለኛ ሙሉ ስም ይላኩ።', 'Please send a valid full name.'));
      return;
    }
    db.setUserName(telegramId, name);
    db.setUserState(telegramId, 'register_phone');
    await askForPhone(telegramId);
    return;
  }

  const rawPhone = message.contact?.phone_number || message.text || '';
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    await bot.sendMessage(telegramId, tr(telegramId, 'እባክዎ ትክክለኛ የኢትዮጵያ ሞባይል ቁጥር ይላኩ፤ ለምሳሌ 0912345678 ወይም 0712345678።', 'Please send a valid Ethiopian mobile number such as 0912345678 or 0712345678.'));
    return;
  }
  if (message.contact?.user_id && message.contact.user_id !== telegramId) {
    await bot.sendMessage(telegramId, tr(telegramId, 'እባክዎ የራስዎን ስልክ ቁጥር ያጋሩ።', 'Please share your own phone number.'));
    return;
  }
  db.setUserPhone(telegramId, phone);
  db.clearUserState(telegramId);
  const activatedSeller = db.activateSellerIfInvited(telegramId);
  const linkedPurchases = db.linkSellerTicketsForUser(telegramId);
  await bot.sendMessage(telegramId, activatedSeller
    ? tr(telegramId, '✅ ምዝገባዎ ተጠናቋል። የትኬት ሻጭ ፈቃድዎ ነቅቷል።', '✅ Registration complete. Ticket Seller access is now active.')
    : tr(telegramId, '✅ ምዝገባዎ ተጠናቋል።', '✅ Registration complete.'), { reply_markup: removeKeyboard() });
  if (linkedPurchases.length) {
    await bot.sendMessage(telegramId, tr(telegramId, `🎫 በስምዎ ወይም በስልክዎ የተመዘገቡ ${linkedPurchases.length} ትኬት(ዎች) አግኝተን ከአካውንትዎ ጋር አገናኘናቸው።`, `🎫 We found ${linkedPurchases.length} ticket purchase${linkedPurchases.length === 1 ? '' : 's'} matching your name or phone number and linked them to your account.`));
    for (const purchaseId of linkedPurchases) {
      await sendIssuedTickets(telegramId, purchaseId);
      const winner = db.winnerForPurchase(purchaseId);
      if (winner) await sendPersonalWinnerMessage(telegramId, winner);
    }
  }
  await sendMainMenu(telegramId, tr(telegramId, 'ወደ ፍኖተ ብርሃን ዲጂታል ዕጣ እንኳን ደህና መጡ።', 'Welcome to FinoteBirhan Digital Tickets.'));
}

async function askForPhone(chatId) {
  const am = langOf(chatId) !== 'en';
  await bot.sendMessage(chatId,
    am ? '📱 ስልክ ቁጥርዎን ያጋሩ።' : '📱 Share your phone number.', {
      reply_markup: replyKeyboard([[{ text: am ? '📱 ስልኬን አጋራ' : '📱 Share my phone', request_contact: true }]], { oneTime: true, placeholder: '09XXXXXXXX' })
    }
  );
}

async function showLanguagePicker(chatId) {
  await bot.sendMessage(chatId, '🌐 ቋንቋ / Language', {
    reply_markup: inlineKeyboard([[{ text: '🇪🇹 አማርኛ', callback_data: 'lang:am' }, { text: '🇬🇧 English', callback_data: 'lang:en' }]])
  });
}

async function sendMainMenu(chatId, intro = '') {
  const user = db.getUser(chatId);
  if (!user || user.registration_state !== 'complete') return;
  const seller = db.getSellerByTelegram(chatId);
  const am = langOf(chatId) !== 'en';
  const rows = [];
  const buyText = am ? '🎟 ትኬት ይግዙ' : '🎟 Buy Ticket';
  // Persistent keyboard buttons are plain text so every press creates a fresh
  // availability snapshot from the live database instead of reopening a stale URL.
  rows.push([{ text: buyText }]);
  rows.push([{ text: am ? '🎫 የእኔ ትኬቶች' : '🎫 My Tickets' }, { text: am ? '🏆 ውጤት' : '🏆 Results' }]);
  rows.push([{ text: am ? '🌐 ቋንቋ' : '🌐 Language' }]);
  if (seller?.status === 'approved') {
    rows.push([{ text: am ? '🧾 ትኬት ይሽጡ' : '🧾 Sell Tickets' }]);
    rows.push([{ text: am ? '📈 የሽያጭ ሪፖርት' : '📈 Seller Stats' }]);
  }
  if (db.isAdmin(chatId)) rows.push([{ text: am ? '🛠 አስተዳዳሪ' : '🛠 Admin' }]);

  await bot.sendMessage(chatId, `${intro ? `${intro}

` : ''}${am ? '👇 ይምረጡ' : '👇 Choose'}`, {
    reply_markup: replyKeyboard(rows, { placeholder: am ? 'ይምረጡ' : 'Choose' })
  });
}

async function sendFreshMiniAppLauncher(telegramId, type = 'buyer') {
  if (!config.miniAppUrl) {
    return bot.sendMessage(telegramId, tr(telegramId, 'የMini App ሊንክ አልተዘጋጀም።', 'The Mini App URL is not configured yet.'));
  }
  const am = langOf(telegramId) !== 'en';
  const useInlineBuyer = type !== 'seller' && inlineBuyerFrontendReady;
  const useInlineSeller = type === 'seller' && inlineSellerFrontendReady;
  let url;
  let buttonText;
  if (type === 'seller') {
    const seller = db.getSellerByTelegram(telegramId);
    if (!seller || seller.status !== 'approved') {
      return bot.sendMessage(telegramId, am ? 'የትኬት ሻጭ ፈቃድዎ ንቁ አይደለም።' : 'Ticket Seller access is not active.');
    }
    url = buildSellerMiniAppUrl(seller, useInlineSeller);
    buttonText = am ? '🧾 ትኬቶችን ክፈት' : '🧾 Open live tickets';
  } else {
    url = buildMiniAppUrl(telegramId, useInlineBuyer);
    buttonText = am ? '🎟 ትኬቶችን ክፈት' : '🎟 Open live tickets';
  }
  return bot.sendMessage(telegramId,
    am ? '🔄 የሚታዩት ቁጥሮች ከአሁኑ ዳታ ተዘምነዋል። የተያዙ እና የተሸጡ ቁጥሮች አይታዩም።'
       : '🔄 Availability is refreshed from the live database. Reserved and sold numbers are hidden.',
    { reply_markup: useInlineBuyer || useInlineSeller
      ? ticketLauncherInline({ url: url.toString(), lang: am ? 'am' : 'en', seller: type === 'seller' })
      : ticketLauncherKeyboard({ url: url.toString(), lang: am ? 'am' : 'en', seller: type === 'seller' }) }
  );
}

function addMiniAppContext(url, telegramId) {
  const lang = langOf(telegramId);
  url.searchParams.set('lang', lang);
  for (const pool of [200,100,50]) {
    url.searchParams.set(`p${pool}am`, prizeSetting(pool, 'am'));
    url.searchParams.set(`p${pool}en`, prizeSetting(pool, 'en'));
  }
}

function buildMiniAppUrl(telegramId, inline = false) {
  const url = new URL(config.miniAppUrl);
  const session = db.createWebSession(telegramId, null, 30);
  url.searchParams.set('transport', inline ? 'inline' : 'keyboard');
  if (inline) url.searchParams.set('bot', botInfo.username);
  const availability = db.availability();
  url.searchParams.set('s', session);
  url.searchParams.set('at', String(Date.now()));
  addMiniAppContext(url, telegramId);
  url.searchParams.set('a200', encodeUnavailableBitset(availability[200]));
  url.searchParams.set('a100', encodeUnavailableBitset(availability[100]));
  url.searchParams.set('a50', encodeUnavailableBitset(availability[50]));
  return url.toString();
}

function buildSellerMiniAppUrl(seller, inline = false) {
  const url = new URL(config.miniAppUrl);
  const session = db.createWebSession(seller.telegram_id, seller.id, 30);
  url.searchParams.set('transport', inline ? 'inline' : 'keyboard');
  if (inline) url.searchParams.set('bot', botInfo.username);
  const availability = db.availability();
  url.searchParams.set('s', session);
  url.searchParams.set('at', String(Date.now()));
  url.searchParams.set('mode', 'seller');
  url.searchParams.set('seller', seller.display_name.slice(0, 35));
  url.searchParams.set('sellerpay', db.sellerHasPaymentAccount(seller.id) ? '1' : '0');
  addMiniAppContext(url, seller.telegram_id);
  url.searchParams.set('a200', encodeUnavailableBitset(availability[200]));
  url.searchParams.set('a100', encodeUnavailableBitset(availability[100]));
  url.searchParams.set('a50', encodeUnavailableBitset(availability[50]));
  return url.toString();
}

async function handleWebAppData(message) {
  const telegramId = message.from.id;
  const payload = safeJsonParse(message.web_app_data.data, null);
  if (payload?.lang === 'am' || payload?.lang === 'en') db.setUserLanguage(telegramId, payload.lang);
  if (!payload || !['ticket_selection', 'seller_sale_selection'].includes(payload.type)) {
    await bot.sendMessage(telegramId, tr(telegramId, 'የትኬት ምርጫው ትክክል አይደለም። እንደገና ይሞክሩ።', 'Invalid ticket selection. Please try again.'));
    return sendMainMenu(telegramId);
  }
  const launcherType = payload.type === 'seller_sale_selection' ? 'seller' : 'buyer';
  // Validate first, but consume only after a successful atomic reservation.
  // A race for a just-taken number must not burn the session and turn the retry into "expired".
  const session = db.getUsableWebSession(payload.session, telegramId);
  if (!session) {
    await bot.sendMessage(telegramId, tr(telegramId, 'ይህ የትኬት ገጽ አርጅቷል። አዲስ የቀጥታ ዝርዝር ይክፈቱ።', 'That ticket page is stale. Open a fresh live list.'));
    return sendFreshMiniAppLauncher(telegramId, launcherType);
  }

  try {
    if (payload.type === 'seller_sale_selection') {
      const seller = db.getSellerByTelegram(telegramId);
      if (!seller || seller.status !== 'approved' || Number(session.seller_id) !== Number(seller.id)) {
        throw new Error('Ticket seller access is not active.');
      }
      const purchase = db.reserveSellerSale({
        sellerTelegramId: telegramId,
        buyerName: payload.buyer_name,
        buyerPhone: payload.buyer_phone,
        packageType: payload.package,
        selectedNumbers: payload.numbers,
        paymentTarget: payload.payment_target || 'finote'
      });
      db.consumeWebSession(payload.session, telegramId);
      await beginSellerPaymentAccountSelection(telegramId, purchase);
      return;
    }

    const purchase = db.reservePurchase({
      telegramId,
      packageType: payload.package,
      selectedNumbers: payload.numbers
    });
    db.consumeWebSession(payload.session, telegramId);
    await beginDirectPaymentAccountSelection(telegramId, purchase);
  } catch (error) {
    await bot.sendMessage(telegramId, tr(telegramId, `⚠️ ${error.message}\n\nክፍያ አልተጠየቀም። እንደገና ይምረጡ።`, `⚠️ ${error.message}\n\nNo payment was requested. Please choose again.`));
    await sendMainMenu(telegramId);
  }
}

function paymentAccountButtonLabel(account) {
  const provider = String(account.provider || '').trim();
  const raw = String(account.account_number || '').replace(/\s+/g, '');
  const suffix = raw.length > 4 ? raw.slice(-4) : raw;
  return `${provider}${suffix ? ` · ••••${suffix}` : ''}`.slice(0, 55);
}

async function beginDirectPaymentAccountSelection(chatId, purchase) {
  const accounts = db.listPaymentAccounts({ activeOnly: true });
  if (!accounts.length) {
    db.cancelPurchase(purchase.id, chatId, 'FinoteBirhan payment account not configured');
    await bot.sendMessage(chatId, tr(chatId,
      'የክፍያ አካውንት ለጊዜው አልተዘጋጀም። ቁጥርዎ ተለቋል፤ ክፍያ አልተጠየቀም።',
      'Payment setup is temporarily unavailable. Your numbers were released; you were not charged.'));
    return notifyAdmins(`⚠️ Direct sale blocked because no active FinoteBirhan transfer account is configured. Purchase ${purchase.id}.`);
  }
  if (accounts.length === 1) {
    const assigned = db.assignPaymentAccountToPurchase(purchase.id, accounts[0].id, chatId);
    return sendPaymentInstructions(chatId, assigned);
  }
  await bot.sendMessage(chatId, tr(chatId,
    '🏦 የክፍያ አካውንት ይምረጡ።',
    '🏦 Choose a payment account.'), {
    reply_markup: inlineKeyboard(accounts.map((account) => [{
      text: `${account.is_default ? '★ ' : ''}${paymentAccountButtonLabel(account)}`,
      callback_data: `payacct:${purchase.id}:${account.id}`
    }]))
  });
}

async function beginSellerPaymentAccountSelection(sellerTelegramId, purchase) {
  if (purchase.payment_target === 'seller') return sendSellerSaleCheckout(sellerTelegramId, purchase);
  const accounts = db.listPaymentAccounts({ activeOnly: true });
  if (!accounts.length) {
    db.cancelPurchase(purchase.id, sellerTelegramId, 'FinoteBirhan payment account not configured');
    return bot.sendMessage(sellerTelegramId, tr(sellerTelegramId,
      '⚠️ የፍኖተ ብርሃን የክፍያ አካውንት አልተዘጋጀም። የተያዘው ቁጥር ተለቋል።',
      '⚠️ No active FinoteBirhan transfer account is configured. The reserved number was released.'));
  }
  if (accounts.length === 1) {
    const assigned = db.assignPaymentAccountToPurchase(purchase.id, accounts[0].id, sellerTelegramId);
    return sendSellerSaleCheckout(sellerTelegramId, assigned);
  }
  await bot.sendMessage(sellerTelegramId, tr(sellerTelegramId,
    '🏦 ገዢው ወደ የትኛው የፍኖተ ብርሃን አካውንት እንዲከፍል ይምረጡ።',
    '🏦 Choose which FinoteBirhan transfer account the buyer will pay.'), {
    reply_markup: inlineKeyboard(accounts.map((account) => [{
      text: `${account.is_default ? '★ ' : ''}${paymentAccountButtonLabel(account)}`,
      callback_data: `seller_payacct:${purchase.id}:${account.id}`
    }]))
  });
}

async function sendSellerSaleCheckout(sellerTelegramId, purchase) {
  const seller = purchase.seller;
  const am = langOf(sellerTelegramId) !== 'en';
  const numbers = purchase.numbers.map((n) => `${n.pool} ${am ? 'ብር' : 'ETB'}: #${formatNumber(n.number)}`).join(' · ');
  const useSellerAccount = purchase.payment_target === 'seller';
  const provider = purchase.payment_provider || (useSellerAccount ? seller.payment_provider : '');
  const accountName = purchase.payment_account_name || (useSellerAccount ? seller.account_name : '');
  const accountNumber = purchase.payment_account_number || (useSellerAccount ? seller.account_number : '');
  if (!provider || !accountName || !accountNumber) {
    db.cancelPurchase(purchase.id, sellerTelegramId, 'Selected payment account is not configured');
    return bot.sendMessage(sellerTelegramId, am ? '⚠️ የተመረጠው የክፍያ አካውንት አልተዘጋጀም። ቁጥሩ እንደገና ነፃ ሆኗል።' : '⚠️ The selected payment account is not configured. The ticket number was released.');
  }
  const linked = purchase.linked_telegram_id
    ? (am ? `
✅ ገዢው ቦቱን ተመዝግቧል፤ “ገዢው ከፍሏል” ሲጫኑ ትኬቱ በቀጥታ ይላካል።` : `
✅ Buyer already has the bot — the ticket will be delivered automatically after you mark it sold.`)
    : (am ? `
ℹ️ ገዢው ገና ከቦቱ ጋር አልተገናኘም። በዚሁ ስም ወይም ስልክ ሲመዘገብ ትኬቱ በራሱ ይገናኛል።` : `
ℹ️ Buyer is not linked yet. If they register later with the same phone or full name, the ticket will attach automatically.`);
  await bot.sendMessage(sellerTelegramId, am
    ? `🧾 አዲስ የትኬት ሽያጭ

👤 ገዢ: ${purchase.buyer_name}
📱 ${purchase.buyer_phone}
🎟 ${packageLabel(purchase.package_type)}
${numbers}
💰 ${purchase.amount_etb} ብር

🏦 ክፍያ ወደ: ${useSellerAccount ? 'የእርስዎ አካውንት' : 'ፍኖተ ብርሃን'}
${provider}
${accountName}
${accountNumber}${linked}

ገንዘቡ ከገባ በኋላ ብቻ “✅ ተሽጧል” ይጫኑ።`
    : `🧾 NEW TICKET SALE

Buyer: ${purchase.buyer_name}
Phone: ${purchase.buyer_phone}
Ticket: ${packageLabel(purchase.package_type)}
${numbers}
Amount: ${purchase.amount_etb} ETB

Payment to: ${useSellerAccount ? 'YOUR ACCOUNT' : 'FINOTE BIRHAN'}
${provider}
${accountName}
${accountNumber}${linked}

For cash, first settle the money to FinoteBirhan. Tap Buyer paid only after you have verified payment. The ticket is issued immediately; bank settlement is tracked separately.`,
    { reply_markup: inlineKeyboard([[{ text: am ? '✅ ገዢው ከፍሏል' : '✅ Buyer paid', callback_data: `seller_ok:${purchase.id}` }, { text: am ? '❌ ሽያጩን ሰርዝ' : '❌ Cancel sale', callback_data: `seller_no:${purchase.id}` }]]) }
  );
}

async function sendPaymentInstructions(chatId, purchase) {
  const am = langOf(chatId) !== 'en';
  const numbers = purchase.numbers.map((n) => `${n.pool} ${am ? 'ብር' : 'ETB'}: #${formatNumber(n.number)}`).join('\n');
  let provider = purchase.payment_provider || '';
  let accountName = purchase.payment_account_name || '';
  let accountNumber = purchase.payment_account_number || '';
  let sellerName = '';
  if (purchase.source === 'seller') sellerName = purchase.seller?.display_name || '';
  if (!provider || !accountName || !accountNumber) {
    const fallback = purchase.payment_target === 'seller' ? purchase.seller : db.getDefaultPaymentAccount();
    provider ||= fallback?.payment_provider || fallback?.provider || '';
    accountName ||= fallback?.account_name || '';
    accountNumber ||= fallback?.account_number || '';
  }
  if (!provider || !accountName || !accountNumber) {
    db.cancelPurchase(purchase.id, null, 'Selected payment account is not configured');
    await bot.sendMessage(chatId, am ? 'የክፍያ አካውንት ለጊዜው አልተዘጋጀም። ቁጥርዎ ተለቋል፤ ክፍያ አልተጠየቀም።' : 'Payment setup is temporarily unavailable. Your numbers were released; you were not charged.');
    return notifyAdmins(`⚠️ Sale blocked because the selected transfer account is not configured. Purchase ${purchase.id}.`);
  }
  const reviewText = purchase.source === 'seller'
    ? (am ? 'ማስረጃውን ከላኩ በኋላ የፍኖተ ብርሃን አስተዳዳሪ ክፍያውን ያረጋግጣል።' : 'After you send proof, a FinoteBirhan administrator will confirm the payment.')
    : verifier.enabled
      ? (am ? 'የግብይት ሊንክ/ማጣቀሻ ሲልኩ Verify.et በራሱ ያረጋግጣል።' : 'After you send the transaction reference, the payment will be verified automatically when supported.')
      : (am ? 'ማስረጃ ከላኩ በኋላ አስተዳዳሪ ያረጋግጣል።' : 'After you send proof, an administrator will review the payment.');
  db.setUserState(chatId, 'awaiting_payment', { purchaseId: purchase.id });
  const safeProvider = htmlEscape(String(provider));
  const safeAccountName = htmlEscape(String(accountName));
  const safeAccountNumber = htmlEscape(String(accountNumber));
  const safeNumbers = htmlEscape(String(numbers));
  const safePackage = htmlEscape(String(packageLabel(purchase.package_type)));
  const paymentText = am
    ? `💳 <b>ክፍያ</b>\n\n🎟 <b>${safePackage}</b>\n${safeNumbers}\n⏱ ${config.reservationMinutes} ደቂቃ ተይዟል\n\n💰 <b>${purchase.amount_etb} ብር</b>\n🏦 <b>ባንክ:</b> ${safeProvider}\n👤 <b>ስም:</b> ${safeAccountName}\n🔢 <b>አካውንት:</b> <code>${safeAccountNumber}</code>\n\nከከፈሉ በኋላ ደረሰኙን ወይም የግብይት ሊንኩን ይላኩ።`
    : `💳 <b>Payment</b>\n\n🎟 <b>${safePackage}</b>\n${safeNumbers}\n⏱ Reserved for ${config.reservationMinutes} min\n\n💰 <b>${purchase.amount_etb} ETB</b>\n🏦 <b>Bank:</b> ${safeProvider}\n👤 <b>Name:</b> ${safeAccountName}\n🔢 <b>Account:</b> <code>${safeAccountNumber}</code>\n\nAfter paying, send the receipt screenshot or transaction link/reference here.`;
  await bot.sendMessage(chatId, paymentText, {
    parse_mode: 'HTML',
    reply_markup: inlineKeyboard([
      [{ text: am ? '📋 አካውንት ቁጥር ቅዳ' : '📋 Copy account number', copy_text: { text: String(accountNumber) } }],
      [{ text: am ? '❌ ሰርዝ' : '❌ Cancel', callback_data: `cancel_pay:${purchase.id}` }]
    ])
  });
}

async function handleStateMessage(message, state) {
  const telegramId = message.from.id;
  if (state.state === 'awaiting_payment') {
    const purchase = db.getPurchase(state.data.purchaseId);
    if (!purchase) { db.clearUserState(telegramId); return false; }
    return handlePaymentProof(message, purchase).then(() => true);
  }
  if (state.state.startsWith('seller_sale_')) {
    await handleSellerInlineState(message, state);
    return true;
  }
  if (state.state.startsWith('seller_account_')) {
    await handleSellerAccountState(message, state);
    return true;
  }
  if (state.state.startsWith('admin_payment_account_')) {
    await handleAdminPaymentAccountState(message, state);
    return true;
  }
  if (state.state === 'admin_add_seller_id') {
    if (!db.isAdmin(telegramId)) { db.clearUserState(telegramId); return true; }
    const sellerTelegramId = Number(String(message.text || '').trim());
    if (!Number.isSafeInteger(sellerTelegramId) || sellerTelegramId <= 0) {
      await bot.sendMessage(telegramId, 'Send the seller Telegram numeric ID only. Example: 123456789');
      return true;
    }
    const result = db.activateSellerRole(sellerTelegramId, telegramId);
    db.clearUserState(telegramId);
    if (result.seller) {
      await bot.sendMessage(telegramId, `✅ Ticket Seller activated: #${result.seller.id} ${result.seller.display_name}.`);
      await safeSend(sellerTelegramId, `✅ Ticket Seller access is active.

Open /start. You will now see 🧾 Sell Tickets and 📈 Seller Stats. All seller sales settle to the FinoteBirhan account and require admin payment approval.`);
    } else {
      await bot.sendMessage(telegramId, `✅ Telegram ID ${sellerTelegramId} added as a Ticket Seller. They must finish normal bot registration first; access will activate automatically.`);
      await safeSend(sellerTelegramId, `✅ You were added as a FinoteBirhan Ticket Seller.

Open /start and complete your normal name + phone registration. Seller access will activate automatically.`);
    }
    return showPendingSellers(telegramId);
  }
  return false;
}

async function handleSellerInlineState(message, state) {
  const telegramId = message.from.id;
  const seller = db.getSellerByTelegram(telegramId);
  const selection = state.data?.selection;
  const session = selection && db.getUsableWebSession(selection.session, telegramId);
  if (!seller || seller.status !== 'approved' || !session || Number(session.seller_id) !== Number(seller.id)) {
    db.clearUserState(telegramId);
    await bot.sendMessage(telegramId, tr(telegramId, 'የሽያጩ ጊዜ አልፏል። ትኬቱን እንደገና ይምረጡ።', 'This selection expired. Please choose the ticket again.'));
    return sendFreshMiniAppLauncher(telegramId, 'seller');
  }
  const input = String(message.text || '').trim().replace(/\s+/g, ' ');
  if (state.state === 'seller_sale_buyer_name') {
    if (input.length < 3 || input.length > 80) {
      await bot.sendMessage(telegramId, tr(telegramId, 'የገዢውን ሙሉ ስም ያስገቡ (3–80 ፊደላት)።', 'Enter the buyer full name (3–80 characters).'));
      return;
    }
    db.setUserState(telegramId, 'seller_sale_buyer_phone', { selection, buyerName: input });
    await bot.sendMessage(telegramId, tr(telegramId, '📱 የገዢውን ስልክ ቁጥር ይላኩ።', '📱 Send the buyer phone number.'));
    return;
  }
  if (state.state === 'seller_sale_buyer_phone') {
    const buyerPhone = normalizePhone(input);
    if (!buyerPhone) {
      await bot.sendMessage(telegramId, tr(telegramId, 'ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ይላኩ።', 'Send a valid Ethiopian phone number.'));
      return;
    }
    let purchase;
    try {
      purchase = db.reserveSellerSale({
        sellerTelegramId: telegramId, buyerName: state.data.buyerName,
        buyerPhone, packageType: selection.package, selectedNumbers: selection.numbers,
        paymentTarget: 'finote'
      });
      db.consumeWebSession(selection.session, telegramId);
      db.clearUserState(telegramId);
    } catch (error) {
      db.clearUserState(telegramId);
      await bot.sendMessage(telegramId, `⚠️ ${error.message}`);
      return sendFreshMiniAppLauncher(telegramId, 'seller');
    }
    return beginSellerPaymentAccountSelection(telegramId, purchase);
  }
  db.clearUserState(telegramId);
}

async function handlePaymentProof(message, purchase) {
  const telegramId = message.from.id;
  if (purchase.buyer_telegram_id !== telegramId) return;
  // Receipt QR extraction is scoped to actual payment proof, never to a whole
  // batch of pending Telegram updates (including unrelated ticket selections).
  if ((message.photo?.length || message.document) && !message.caption) {
    try { await bot.enrichQrFromUpload({ message }); }
    catch (error) { console.warn('[receipt-qr]', error.message); }
  }
  const text = String(message.text || message.caption || '').trim();
  const photo = message.photo?.at(-1)?.file_id || null;
  const document = message.document?.file_id || null;
  const fileId = photo || document;
  // Telegram's Share action often adds explanatory text before a receipt URL.
  // Keep only the official link (or a bare transaction number), not the text.
  const rawReference = text && !text.startsWith('/') ? extractPaymentReference(text).slice(0, 300) : null;
  let reference = rawReference;
  if (reference) {
    try {
      const parsed = parsePaymentReference(reference);
      // A receipt URL with a tracking query must not bypass the unique
      // transaction-reference check by looking like a different payment.
      if (parsed.bank === 'telebirr') {
        reference = 'https://transactioninfo.ethiotelecom.et/receipt/' + parsed.reference;
      }
    } catch (error) {
      // A screenshot may have a normal caption rather than a transaction link.
      // Keep forwarding that image to admins without submitting invalid text.
      if (fileId) reference = null;
      else {
        await bot.sendMessage(telegramId, tr(telegramId,
          'ትክክለኛ የTelebirr/CBE ደረሰኝ ሊንክ ወይም የግብይት ቁጥር ይላኩ።',
          'Send a valid Telebirr/CBE receipt link or transaction reference.'));
        return;
      }
    }
  }
  if (purchase.status === 'verification_pending') {
    await bot.sendMessage(telegramId, tr(telegramId,
      'ክፍያዎ በማረጋገጥ ላይ ነው። ለተመሳሳይ ትኬት ሁለተኛ ክፍያ አይላኩ።',
      'Your payment is being checked. Please do not pay again for the same ticket.'));
    return;
  }
  if (!reference && !fileId) {
    await bot.sendMessage(telegramId, tr(telegramId, 'የግብይት ሊንክ/ማጣቀሻ ይላኩ ወይም የደረሰኝ ምስል ያስገቡ።', 'Send the transaction reference/link or upload a receipt image.'));
    return;
  }

  let updated;
  try {
    updated = db.submitPaymentProof(purchase.id, {
      provider: purchase.payment_provider || purchase.seller?.payment_provider || db.getDefaultPaymentAccount()?.provider || null,
      reference,
      fileId
    });
  } catch (error) {
    await bot.sendMessage(telegramId, `⚠️ ${error.message}`);
    return;
  }

  db.clearUserState(telegramId);

  // Seller proof belongs to the seller's sale record, not the owner's inbox.
  // The seller can separately attest payment using the existing "Buyer paid"
  // button; settlement still remains independently unreconciled until checked.
  if (updated.source === 'seller') {
    await bot.sendMessage(telegramId, tr(telegramId,
      '✅ የክፍያ ማስረጃው ተመዝግቧል። ለባለቤቱ መልእክት አልተላከም። ክፍያውን ካረጋገጡ በሽያጩ መልእክት ላይ “ገዢው ከፍሏል” ይጫኑ።',
      '✅ Payment proof saved. Nothing was sent to the owner. Once you confirm payment, use "Buyer paid" on the sale message.'));
    return sendMainMenu(telegramId);
  }

  // Direct-buyer proof continues to reach the administrators for verification.
  const receiptDelivery = await deliverReceiptToAdmins({
    bot, adminIds: db.listAdmins(), purchase: updated, message
  });
  if (fileId && receiptDelivery.delivered === 0) {
    console.error('[payment-receipt] No admin received screenshot for purchase', updated.id);
  }

  if (!reference) {
    db.markManualReview(updated.id, 'Screenshot/receipt image has no transaction link or reference for Verify.et.');
    await bot.sendMessage(telegramId, tr(telegramId, '⏳ የደረሰኝ ምስል ደርሷል። Verify.et ምስሉን ብቻ ማረጋገጥ አይችልም፤ የግብይት ሊንክ/ማጣቀሻ ያስፈልገዋል። አስተዳዳሪው ካስፈለገ እዚህ ይጠይቅዎታል።', '⏳ Receipt image received. Verify.et needs a transaction link/reference rather than the image itself. An administrator can request that detail from you here.'));
    await notifyAdminsOfReview(db.getPurchase(updated.id), message);
    return sendMainMenu(telegramId);
  }

  await bot.sendMessage(telegramId, tr(telegramId, '🔎 ክፍያዎን በማረጋገጥ ላይ…', '🔎 Verifying your payment…'));
  await verifyDirectPayment(updated, telegramId, message);
  await sendMainMenu(telegramId);
}

async function verifyDirectPayment(purchase, telegramId, proofMessage) {
  let result;
  try {
    const fallback = db.getDefaultPaymentAccount();
    result = await verifier.verify({
      provider: purchase.payment_provider || fallback?.provider || '',
      reference: purchase.payment_reference,
      accountNumber: purchase.payment_account_number || fallback?.account_number || '',
      expectedAmount: purchase.amount_etb,
      expectedAccountName: purchase.payment_account_name || fallback?.account_name || '',
      expectedAccountNumber: purchase.payment_account_number || fallback?.account_number || ''
    });
  } catch (error) {
    const reason = `Verify.et request failed: ${error?.message || String(error)}`;
    const review = db.markManualReview(purchase.id, reason);
    await bot.sendMessage(telegramId, tr(telegramId, '⏳ ራስ-ሰር ማረጋገጫው ለጊዜው አልተሳካም። አስተዳዳሪ ይመለከተዋል፤ ቁጥርዎ እስከዚያ ድረስ ተይዞ ይቆያል።', '⏳ Automatic verification is temporarily unavailable. An administrator will review your payment. Your number stays reserved during review.'));
    await notifyAdminsOfReview(review, proofMessage);
    return;
  }

  if (result.requestId) db.setVerificationPending(purchase.id, result.requestId, result.payload || result);

  if (result.outcome === 'approved') {
    db.confirmPurchase(purchase.id, null, { verificationPayload: result.payload, note: result.reason, receiptVerified: true, receiptMethod: 'verify.et' });
    await notifyAdmins('✅ PAYMENT VERIFIED (Verify.et)\nPurchase: ' + purchase.id + '\nBuyer: ' + purchase.buyer_name + '\nAmount: ' + purchase.amount_etb + ' ETB');
    await bot.sendMessage(telegramId, tr(telegramId, '✅ ክፍያዎ ተረጋግጧል። ዲጂታል ትኬትዎ ዝግጁ ነው።', '✅ Payment verified. Your digital ticket is ready.'));
    await sendIssuedTickets(telegramId, purchase.id);
    return;
  }

  if (result.outcome === 'rejected') {
    db.rejectPurchase(purchase.id, null, result.reason);
    await notifyAdmins('❌ PAYMENT VERIFICATION REJECTED\nPurchase: ' + purchase.id + '\nBuyer: ' + purchase.buyer_name + '\nReason: ' + result.reason);
    await bot.sendMessage(telegramId, tr(telegramId, `❌ ክፍያው ሊረጋገጥ አልቻለም: ${result.reason}\n\nየተያዘው ቁጥር ተለቋል።`, `❌ Payment could not be approved: ${result.reason}\n\nThe reserved number has been released.`));
    return;
  }

  const review = db.markManualReview(purchase.id, result.reason, result.payload);
  await bot.sendMessage(telegramId, tr(telegramId, `⏳ ${result.reason}\nአስተዳዳሪ ይመለከተዋል። ቁጥርዎ እስከዚያ ተይዞ ይቆያል።`, `⏳ ${result.reason}\nAn administrator will review it. Your number remains reserved during review.`));
  await notifyAdminsOfReview(review, proofMessage);
}

async function notifySellerReview(purchase, proofMessage) {
  const seller = purchase.seller;
  const numbers = purchase.numbers.map((n) => `${n.pool}: #${formatNumber(n.number)}`).join(' · ');
  const referenceLine = purchase.payment_reference ? `\nReference: ${truncate(purchase.payment_reference, 100)}` : '';
  await bot.sendMessage(seller.telegram_id,
    `💳 Payment confirmation needed\n\nBuyer: ${purchase.buyer_name}\nPhone: ${purchase.buyer_phone}\nTicket: ${packageLabel(purchase.package_type)}\nNumbers: ${numbers}\nAmount: ${purchase.amount_etb} ETB${referenceLine}\n\nConfirm only after you see the money in your account.`,
    { reply_markup: inlineKeyboard([[
      { text: '✅ Payment received', callback_data: `seller_ok:${purchase.id}` },
      { text: '❌ Not received', callback_data: `seller_no:${purchase.id}` }
    ]]) }
  );
  if (proofMessage.photo?.length || proofMessage.document) {
    try { await bot.copyMessage(seller.telegram_id, proofMessage.chat.id, proofMessage.message_id); } catch {}
  }
}

async function notifyAdminsOfReview(purchase, proofMessage = null) {
  const numbers = purchase.numbers.map((n) => `${n.pool}: #${formatNumber(n.number)}`).join(' · ');
  const hasReference = Boolean(purchase.payment_reference);
  const buttons = hasReference
    ? [[
        { text: '✅ Approve manually', callback_data: `admin_pay_ok:${purchase.id}` },
        { text: '🔗 Ask link/reference', callback_data: `admin_pay_askref:${purchase.id}` }
      ], [
        { text: '❌ Reject', callback_data: `admin_pay_no:${purchase.id}` }
      ]]
    : [[
        { text: '🔗 Ask transaction link', callback_data: `admin_pay_askref:${purchase.id}` },
        { text: '❌ Reject', callback_data: `admin_pay_no:${purchase.id}` }
      ]];

  for (const adminId of db.listAdmins()) {
    await safeSend(adminId,
      `🧾 Payment needs admin action\n\nBuyer: ${purchase.buyer_name}\nPhone: ${purchase.buyer_phone}\nAmount: ${purchase.amount_etb} ETB\nNumbers: ${numbers}\nTransfer account: ${purchase.payment_provider || 'legacy/unknown'}${purchase.payment_account_name ? ` · ${purchase.payment_account_name}` : ''}${purchase.payment_account_number ? ` · ${purchase.payment_account_number}` : ''}\nReference: ${purchase.payment_reference || 'screenshot only'}\nReason: ${purchase.note || 'Verify.et could not process this automatically'}`,
      { reply_markup: inlineKeyboard(buttons) }
    );
    // Receipt screenshots are already delivered at submission, whether Verify.et
    // approves, rejects, or returns manual review. Do not send duplicates here.
  }
}

async function sendIssuedTickets(chatId, purchaseId) {
  const purchase = db.getPurchase(purchaseId);
  const tickets = db.ticketsForPurchase(purchaseId);
  const drawAt = db.getSetting('draw_at');
  const sellerName = purchase?.seller?.display_name || '';
  const am = langOf(chatId) !== 'en';
  for (const ticket of tickets) {
    const png = generateTicketPng(ticket, { drawAt, sellerName });
    const prize = prizeSetting(ticket.pool, am ? 'am' : 'en');
    const dateLine = drawAt
      ? (am ? `📅 ዕጣ: ${formatDrawDate(drawAt)}` : `Draw: ${formatDrawDate(drawAt)}`)
      : (am ? '📅 የዕጣ ቀን: በቅርቡ' : 'Draw date: To be announced');
    const safePrize = htmlEscape(String(prize));
    const safeOwner = htmlEscape(String(ticket.owner_name || ''));
    const safeDate = htmlEscape(String(dateLine));
    const caption = am
      ? `🎟 <b>${ticket.pool} ብር · #${formatNumber(ticket.number)}</b>\n🏆 <b>ሽልማት:</b> ${safePrize}\n👤 ${safeOwner}\n${safeDate}`
      : `🎟 <b>${ticket.pool} ETB · #${formatNumber(ticket.number)}</b>\n🏆 <b>Prize:</b> ${safePrize}\n👤 ${safeOwner}\n${safeDate}`;
    await bot.sendPhoto(chatId, png, `${ticket.id}.png`, caption, { parse_mode: 'HTML' });
  }
}

async function showMyTickets(chatId) {
  const tickets = db.ticketsForUser(chatId);
  const am = langOf(chatId) !== 'en';
  if (!tickets.length) {
    await bot.sendMessage(chatId, am ? 'እስካሁን የተከፈለ ትኬት የለዎትም።' : 'You do not have any paid tickets yet.');
    return sendMainMenu(chatId);
  }
  const drawAt = db.getSetting('draw_at');
  const drawLine = drawAt ? `
${am ? '📅 ዕጣ' : 'Draw'}: ${formatDrawDate(drawAt)}` : '';
  await bot.sendMessage(chatId, am
    ? `🎫 የእኔ ትኬቶች (${tickets.length})

የእያንዳንዱ ትኬት ምስል ከታች ተልኳል።${drawLine}`
    : `🎫 Your tickets (${tickets.length})

Each digital ticket image is sent below.${drawLine}`);
  const purchases = [...new Set(tickets.map((t) => t.purchase_id))];
  for (const purchaseId of purchases) await sendIssuedTickets(chatId, purchaseId);
  await sendMainMenu(chatId);
}

async function showResults(chatId) {
  const winners = db.getWinners({ publishedOnly: true });
  const am = langOf(chatId) !== 'en';
  if (!winners.length) {
    await bot.sendMessage(chatId, am ? '🏆 አሸናፊዎች ገና አልታተሙም።' : '🏆 Winners have not been published yet.');
    return sendMainMenu(chatId);
  }
  const lines = winners.map((w) => am
    ? `🏆 ${w.pool} ብር — ${prizeSetting(w.pool,'am')}
${publicDrawNumber(w)}`
    : `🏆 ${w.pool} ETB — ${prizeSetting(w.pool,'en')}
${publicDrawNumber(w)}`);
  await bot.sendMessage(chatId, `${am ? '🏆 የፍኖተ ብርሃን አሸናፊዎች' : '🏆 FinoteBirhan Winners'}

${lines.join('\n\n')}`);
  await sendMainMenu(chatId);
}

async function startSellerAccountSetup(telegramId) {
  const seller = db.getSellerByTelegram(telegramId);
  if (!seller || seller.status !== 'approved') return bot.sendMessage(telegramId, 'Ticket Seller access is not active.');

  // Seller Account doubles as the seller's pending-payment inbox. Never start
  // editing account details while a sale is waiting for the seller's decision.
  const pending = db.sellerPendingReviews(seller.id, 30);
  if (pending.length) {
    db.clearUserState(telegramId);
    await bot.sendMessage(telegramId, `💳 ${pending.length} payment/sale confirmation${pending.length === 1 ? '' : 's'} waiting. Approve or cancel each one below.`);
    for (const purchase of pending) {
      const numbers = (purchase.numbers || []).map((n) => `${n.pool}: #${formatNumber(n.number)}`).join(' · ');
      await bot.sendMessage(telegramId,
        `💳 Payment confirmation needed\n\nBuyer: ${purchase.buyer_name}\nPhone: ${purchase.buyer_phone}\nTicket: ${purchase.package_type === 'bundle' ? 'Bundle — one number in each of the 3 draws' : `${purchase.package_type} ETB Ticket`}\nNumbers: ${numbers || '-'}\nAmount: ${purchase.amount_etb} ETB${purchase.payment_reference ? `\nReference: ${purchase.payment_reference}` : ''}\n\nConfirm only after you see the money in the account.`,
        { reply_markup: inlineKeyboard([[
          { text: '✅ Payment received', callback_data: `seller_ok:${purchase.id}` },
          { text: '❌ Not received', callback_data: `seller_no:${purchase.id}` }
        ]]) }
      );
    }
    return;
  }

  db.clearUserState(telegramId);
  db.setUserState(telegramId, 'seller_account_provider', {});
  await bot.sendMessage(telegramId,
    `💳 Seller payment account

This is optional. Buyers can always pay the main FinoteBirhan account.

Send your payment provider (for example CBE or Telebirr).`,
    { reply_markup: removeKeyboard() }
  );
}

async function handleSellerAccountState(message, state) {
  const telegramId = message.from.id;
  const seller = db.getSellerByTelegram(telegramId);
  if (!seller || seller.status !== 'approved') {
    db.clearUserState(telegramId);
    await bot.sendMessage(telegramId, 'Ticket Seller access is not active.');
    return;
  }
  const text = String(message.text || '').trim();
  if (isMainMenuNavigation(text)) {
    db.clearUserState(telegramId);
    await handleMainMenuNavigation(telegramId, text);
    return;
  }
  const data = state.data || {};
  if (state.state === 'seller_account_provider') {
    if (text.length < 2 || text.length > 30) return bot.sendMessage(telegramId, 'Send a valid provider name, for example CBE or Telebirr.');
    data.paymentProvider = text;
    db.setUserState(telegramId, 'seller_account_name', data);
    return bot.sendMessage(telegramId, 'Send the account holder name.');
  }
  if (state.state === 'seller_account_name') {
    if (text.length < 2 || text.length > 80) return bot.sendMessage(telegramId, 'Send a valid account holder name.');
    data.accountName = text;
    db.setUserState(telegramId, 'seller_account_number', data);
    return bot.sendMessage(telegramId, 'Send the account number or wallet phone number.');
  }
  if (state.state === 'seller_account_number') {
    if (text.length < 4 || text.length > 40) return bot.sendMessage(telegramId, 'Send a valid account number.');
    const updated = db.updateSellerAccount(telegramId, {
      paymentProvider: data.paymentProvider,
      accountName: data.accountName,
      accountNumber: text
    });
    db.clearUserState(telegramId);
    await bot.sendMessage(telegramId, `✅ Seller payment account saved.

${updated.payment_provider}
${updated.account_name}
${updated.account_number}`);
    return sendMainMenu(telegramId);
  }
}

function formatPackageBreakdown(rows, am = false) {
  const byType = new Map((rows || []).map((row) => [String(row.package_type), row]));
  const types = [['bundle', 'Bundle'], ['200', '200'], ['100', '100'], ['50', '50']];
  return types.map(([key, label]) => {
    const row = byType.get(key);
    const sales = Number(row?.sales || 0);
    const amount = Number(row?.amount || 0);
    return `${label}: ${sales} (${amount} ${am ? 'ብር' : 'ETB'})`;
  }).join(' · ');
}

async function showSellerPanel(telegramId) {
  const seller = db.getSellerByTelegram(telegramId);
  const am = langOf(telegramId) !== 'en';
  if (!seller || seller.status !== 'approved') return bot.sendMessage(telegramId, am ? 'የትኬት ሻጭ ፈቃድ በአስተዳዳሪ ብቻ ይሰጣል።' : 'Ticket Seller access is assigned by an administrator.');
  const stats = db.sellerStats(seller.id);
  const recent = db.recentSellerSales(seller.id, 6);
  const packageBreakdown = formatPackageBreakdown(stats.packages, am);
  const account = db.sellerHasPaymentAccount(seller.id)
    ? `${seller.payment_provider}
${seller.account_name}
${seller.account_number}`
    : (am ? 'አልተዘጋጀም — ገዢዎች ወደ ፍኖተ ብርሃን አካውንት መክፈል ይችላሉ።' : 'Not set — buyers can still pay the FinoteBirhan account.');
  const recentText = recent.length
    ? recent.map((r) => `• ${r.buyer_name} · ${r.amount_etb} ${am ? 'ብር' : 'ETB'} · ${r.numbers || '-'} · ${String(r.status).toUpperCase()}`).join('\n')
    : (am ? 'እስካሁን ሽያጭ የለም።' : 'No sales yet.');
  await bot.sendMessage(telegramId, am
    ? `📈 የትኬት ሻጭ · #${seller.id}

${seller.display_name}
${seller.phone}

👥 ገዢዎች: ${stats.customers}
✅ የተከፈሉ ሽያጮች: ${stats.paidCount}
🎟 የወጡ ትኬቶች: ${stats.tickets}
💰 የተሸጡ ትኬቶች ዋጋ: ${stats.salesValue} ብር
📦 ሽያጭ በጥቅል: ${packageBreakdown}
⏳ በመጠባበቅ ላይ: ${stats.pending}

🏦 ሁሉም አዲስ ሽያጮች ወደ ፍኖተ ብርሃን አካውንት ይመዘገባሉ።

🧾 የቅርብ ሽያጮች
${recentText}`
    : `📈 Ticket Seller · #${seller.id}

${seller.display_name}
${seller.phone}

Buyers: ${stats.customers}
Sales: ${stats.paidCount}
Tickets issued: ${stats.tickets}
Sales value: ${stats.salesValue} ETB
Sales by package: ${packageBreakdown}
Pending: ${stats.pending}

All new seller sales settle to the FinoteBirhan account and require admin approval.

Recent sales
${recentText}`,
    { reply_markup: inlineKeyboard([[{ text: am ? '🔄 አድስ' : '🔄 Refresh', callback_data: 'seller_panel' }]]) }
  );
  await sendMainMenu(telegramId);
}

async function handleCallback(query) {
  const telegramId = query.from.id;
  const data = String(query.data || '');
  await bot.answerCallbackQuery(query.id).catch(() => {});

  if (data === 'lang:am' || data === 'lang:en') {
    const language = db.setUserLanguage(telegramId, data.endsWith(':en') ? 'en' : 'am');
    const user = db.getUser(telegramId);
    const state = db.getUserState(telegramId);
    await bot.sendMessage(telegramId, language === 'en' ? '✅ Language changed to English.' : '✅ ቋንቋው ወደ አማርኛ ተቀይሯል።');
    if (!user?.full_name || state?.state === 'register_name') {
      db.setUserState(telegramId, 'register_name');
      await bot.sendMessage(telegramId, language === 'en' ? 'Please send your full name.' : 'እባክዎ ሙሉ ስምዎን ይላኩ።');
      return;
    }
    if (!user.phone || state?.state === 'register_phone') return askForPhone(telegramId);
    return sendMainMenu(telegramId);
  }

  if (data === 'seller_panel') return showSellerPanel(telegramId);
  if (data === 'seller_account') return startSellerAccountSetup(telegramId);

  if (data.startsWith('payacct:')) {
    const [, purchaseId, accountIdRaw] = data.split(':');
    const purchase = db.getPurchase(purchaseId);
    if (!purchase || purchase.source !== 'direct' || purchase.buyer_telegram_id !== telegramId) {
      return bot.answerCallbackQuery(query.id, 'Not allowed.', true).catch(() => {});
    }
    try {
      const assigned = db.assignPaymentAccountToPurchase(purchaseId, Number(accountIdRaw), telegramId);
      return sendPaymentInstructions(telegramId, assigned);
    } catch (error) {
      return bot.sendMessage(telegramId, `⚠️ ${error.message}`);
    }
  }

  if (data.startsWith('seller_payacct:')) {
    const [, purchaseId, accountIdRaw] = data.split(':');
    const seller = db.getSellerByTelegram(telegramId);
    const purchase = db.getPurchase(purchaseId);
    if (!seller || seller.status !== 'approved' || !purchase || purchase.seller_id !== seller.id || purchase.payment_target !== 'finote') {
      return bot.answerCallbackQuery(query.id, 'Not allowed.', true).catch(() => {});
    }
    try {
      const assigned = db.assignPaymentAccountToPurchase(purchaseId, Number(accountIdRaw), telegramId);
      return sendSellerSaleCheckout(telegramId, assigned);
    } catch (error) {
      return bot.sendMessage(telegramId, `⚠️ ${error.message}`);
    }
  }

  if (data.startsWith('cancel_pay:')) {
    const purchaseId = data.split(':')[1];
    const purchase = db.getPurchase(purchaseId);
    if (!purchase || purchase.buyer_telegram_id !== telegramId) {
      return bot.answerCallbackQuery(query.id, 'Not allowed.', true).catch(() => {});
    }
    const cancelled = db.cancelPurchase(purchaseId, telegramId, 'Cancelled by buyer');
    db.clearUserState(telegramId);
    await bot.sendMessage(telegramId, cancelled?.status === 'cancelled'
      ? tr(telegramId, '❌ ክፍያው ተሰርዟል። የተያዘው ቁጥር ተለቋል እና እንደገና ይገኛል።', '❌ Payment cancelled. Your reserved number has been released and is available again.')
      : tr(telegramId, 'ይህን ክፍያ ከእንግዲህ መሰረዝ አይቻልም።', 'This payment can no longer be cancelled.'));
    return sendMainMenu(telegramId);
  }

  if (data.startsWith('seller_ok:') || data.startsWith('seller_no:')) {
    const purchaseId = data.split(':')[1];
    const seller = db.getSellerByTelegram(telegramId);
    const purchase = db.getPurchase(purchaseId);
    if (!seller || seller.status !== 'approved' || !purchase || purchase.seller_id !== seller.id) {
      return bot.answerCallbackQuery(query.id, 'Not allowed.', true).catch(() => {});
    }
    if (data.startsWith('seller_ok:')) {
      if (purchase.status === 'paid') {
        return bot.sendMessage(telegramId, tr(telegramId, 'ይህ ትኬት አስቀድሞ ተሽጧል።', 'This ticket is already sold.'));
      }
      let paid;
      try { paid = db.confirmSellerSale(purchaseId, telegramId); }
      catch (error) { return bot.sendMessage(telegramId, `⚠️ ${error.message}`); }
      await bot.sendMessage(telegramId, tr(telegramId,
        '✅ ሽያጩ ተመዝግቧል፤ ትኬቱ ተሰጥቷል። የባንክ ደረሰኝ ግን ገና በተናጠል አልተረጋገጠም።',
        '✅ Seller-confirmed sale. Ticket issued. Bank settlement is still unverified.'));
      await sendIssuedTickets(telegramId, purchaseId);
      if (paid.linked_telegram_id && paid.linked_telegram_id !== telegramId) {
        await safeSend(paid.linked_telegram_id, tr(paid.linked_telegram_id,
          '🎟 በስምዎ የተሸጠ ትኬት ተመዝግቧል።',
          '🎟 A seller-issued ticket was registered in your name.'));
        await sendIssuedTickets(paid.linked_telegram_id, purchaseId);
      }
      return;
    } else {
      db.cancelPurchase(purchaseId, telegramId, `Cancelled by ticket seller ${seller.display_name}`);
      await bot.sendMessage(telegramId, tr(telegramId, '❌ ሽያጩ ተሰርዟል። የተያዘው ቁጥር እንደገና ይገኛል።', '❌ Sale cancelled. The reserved number is available again.'));
      if (purchase.linked_telegram_id && purchase.linked_telegram_id !== telegramId) {
        await safeSend(purchase.linked_telegram_id, '❌ A pending ticket sale was cancelled before payment confirmation. No ticket was issued.');
      }
    }
    return;
  }

  if (data.startsWith('admin_')) {
    if (!db.isAdmin(telegramId)) return bot.answerCallbackQuery(query.id, 'Admin only.', true).catch(() => {});

    if (data === 'admin_dashboard') return showAdminDashboard(telegramId);
    if (data === 'admin_revenue_reconcile') return showRevenueReconciliation(telegramId);
    if (data.startsWith('admin_receipt_yes:') || data.startsWith('admin_receipt_no:')) {
      const purchaseId = data.split(':').slice(1).join(':');
      const status = data.startsWith('admin_receipt_yes:') ? 'confirmed' : 'not_received';
      try {
        const updated = db.setReceiptReconciliation(purchaseId, telegramId, status);
        await bot.sendMessage(telegramId, status === 'confirmed'
          ? `✅ Receipt confirmed: ${updated.amount_etb} ETB · ${updated.id}`
          : `🚫 Marked as not received: ${updated.amount_etb} ETB · ${updated.id}`);
      } catch (error) {
        await bot.sendMessage(telegramId, `⚠️ ${error.message}`);
      }
      return showRevenueReconciliation(telegramId);
    }
    if (data === 'admin_payment_accounts') return showPaymentAccounts(telegramId);
    if (data === 'admin_payment_add') return startAdminPaymentAccountAdd(telegramId);
    if (data.startsWith('admin_payment_edit:')) return startAdminPaymentAccountEdit(telegramId, Number(data.split(':')[1]));
    if (data.startsWith('admin_payment_default:')) {
      try { db.setDefaultPaymentAccount(Number(data.split(':')[1]), telegramId); }
      catch (error) { await bot.sendMessage(telegramId, `⚠️ ${error.message}`); }
      return showPaymentAccounts(telegramId);
    }
    if (data.startsWith('admin_payment_toggle:')) {
      const id = Number(data.split(':')[1]);
      const account = db.getPaymentAccount(id);
      if (!account) await bot.sendMessage(telegramId, 'Transfer account not found.');
      else {
        try { db.setPaymentAccountActive(id, !account.is_active, telegramId); }
        catch (error) { await bot.sendMessage(telegramId, `⚠️ ${error.message}`); }
      }
      return showPaymentAccounts(telegramId);
    }
    if (data.startsWith('admin_payment_delete_confirm:')) {
      const id = Number(data.split(':')[1]);
      const account = db.getPaymentAccount(id);
      if (!account) return bot.sendMessage(telegramId, 'Transfer account not found.');
      return bot.sendMessage(telegramId, `Delete this transfer account?\n\n${account.provider}\n${account.account_name}\n${account.account_number}\n\nHistorical purchases keep their saved payment details.`, {
        reply_markup: inlineKeyboard([[{ text: '🗑 Delete', callback_data: `admin_payment_delete_yes:${id}` }, { text: 'Cancel', callback_data: 'admin_payment_accounts' }]])
      });
    }
    if (data.startsWith('admin_payment_delete_yes:')) {
      try { db.deletePaymentAccount(Number(data.split(':')[1]), telegramId); }
      catch (error) { await bot.sendMessage(telegramId, `⚠️ ${error.message}`); }
      return showPaymentAccounts(telegramId);
    }
    if (data === 'admin_sellers') return showPendingSellers(telegramId);
    if (data === 'admin_seller_add') {
      db.setUserState(telegramId, 'admin_add_seller_id', {});
      await bot.sendMessage(telegramId, `➕ Add Ticket Seller\n\nSend their Telegram numeric ID. If they are already registered, Sell Tickets appears immediately. If not, it activates automatically after their normal name + phone registration.`);
      return;
    }
    if (data === 'admin_payments') return showPendingPayments(telegramId);
    if (data.startsWith('admin_recovery_inspect:')) return showRecoveryInspection(telegramId, data.split(':').slice(1).join(':'));
    if (data === 'admin_pools') return showPoolStatus(telegramId);
    if (data === 'admin_draw') return showDrawControls(telegramId);
    if (data === 'admin_export') return adminExport(telegramId);
    if (data === 'admin_help') return showAdminHelp(telegramId);
    if (data === 'admin_forceclear') return beginForceClear(telegramId);
    if (data === 'admin_sales_open') { try { db.setSetting('sales_open', 'true', telegramId); } catch (error) { await bot.sendMessage(telegramId, error.message); } return showDrawControls(telegramId); }
    if (data === 'admin_sales_close') { db.setSetting('sales_open', 'false', telegramId); return showDrawControls(telegramId); }
    if (data === 'admin_draw_now') return adminDraw(telegramId);
    if (data.startsWith('admin_redraw:')) {
      const [, pool, number] = data.split(':');
      return adminRedraw(telegramId, Number(pool), Number(number));
    }
    if (data === 'admin_publish') return adminPublish(telegramId);

    if (data.startsWith('admin_seller_ok:') || data.startsWith('admin_seller_no:')) {
      const sellerId = Number(data.split(':')[1]);
      const status = data.startsWith('admin_seller_ok:') ? 'approved' : 'rejected';
      const seller = db.setSellerStatus(sellerId, status, telegramId);
      if (seller) {
        await bot.sendMessage(telegramId, `${status === 'approved' ? '✅ Approved' : '❌ Rejected'} seller ${seller.display_name}.`);
        await safeSend(seller.telegram_id,
          status === 'approved'
            ? `✅ Your FinoteBirhan Ticket Seller access is approved. Open /start to sell tickets.`
            : 'Your FinoteBirhan seller registration was not approved.'
        );
      }
      return;
    }

    if (data.startsWith('admin_pay_askref:')) {
      const purchaseId = data.split(':')[1];
      const purchase = db.getPurchase(purchaseId);
      if (!purchase) return;
      db.setUserState(purchase.buyer_telegram_id, 'awaiting_payment', { purchaseId });
      await safeSend(purchase.buyer_telegram_id,
        `🔗 Please send the transaction link or transaction/reference number for your ${purchase.amount_etb} ETB payment.\n\nDo not send another screenshot. Once you send the link/reference, Verify.et will check it automatically.`
      );
      await bot.sendMessage(telegramId, `Requested a transaction link/reference from ${purchase.buyer_name}.`);
      return;
    }

    if (data.startsWith('admin_pay_ok:') || data.startsWith('admin_pay_no:')) {
      const purchaseId = data.split(':')[1];
      const purchase = db.getPurchase(purchaseId);
      if (!purchase) return bot.sendMessage(telegramId, 'Recovery item no longer exists. Refresh Recovery.');
      if (data.startsWith('admin_pay_ok:')) {
        try {
          const paid = purchase.status === 'expired'
            ? db.recoverExpiredPurchase(purchaseId, telegramId, { note: 'Recovered and approved manually by admin after outage.' })
            : db.confirmPurchase(purchaseId, telegramId, { note: 'Approved manually by admin.' });
          await bot.sendMessage(telegramId, purchase.status === 'expired' ? '✅ Expired payment recovered and ticket issued.' : '✅ Payment approved and ticket issued.');
          const buyerChat = paid.linked_telegram_id || (paid.source === 'direct' ? paid.buyer_telegram_id : null);
          if (buyerChat) {
            await safeSend(buyerChat, '✅ Your payment was approved. Your digital ticket is ready.');
            await sendIssuedTickets(buyerChat, purchaseId);
          }
          if (paid.source === 'seller' && paid.seller?.telegram_id && paid.seller.telegram_id !== buyerChat) {
            await safeSend(paid.seller.telegram_id, `✅ Admin approved the pending sale for ${paid.buyer_name}.`);
            await sendIssuedTickets(paid.seller.telegram_id, purchaseId);
          }
        } catch (error) {
          await bot.sendMessage(telegramId, `⚠️ ${error.message}`);
        }
      } else {
        try {
          db.resolveRecoveryPurchaseAsUnpaid(purchaseId, telegramId, 'Rejected/resolved as unpaid by administrator.');
          await bot.sendMessage(telegramId, '❌ Recovery item resolved as unpaid and any reservation released.');
          const buyerChat = purchase.linked_telegram_id || (purchase.source === 'direct' ? purchase.buyer_telegram_id : null);
          if (buyerChat) await safeSend(buyerChat, '❌ Your payment could not be confirmed. The reserved number has been released.');
          if (purchase.source === 'seller' && purchase.seller?.telegram_id) {
            await safeSend(purchase.seller.telegram_id, `❌ Admin resolved the pending sale for ${purchase.buyer_name} as unpaid.`);
          }
        } catch (error) {
          await bot.sendMessage(telegramId, `⚠️ ${error.message}`);
        }
      }
      return;
    }
  }
}

async function showRevenueReconciliation(telegramId) {
  if (!db.isAdmin(telegramId)) return;
  const rows = db.unreconciledPaidPurchases(12);
  if (!rows.length) return bot.sendMessage(telegramId, '✅ No paid purchases awaiting receipt reconciliation.');
  await bot.sendMessage(telegramId, `💰 Receipt reconciliation · ${rows.length} oldest pending\nOnly confirm after checking the actual bank/transfer statement.`);
  for (const purchase of rows) {
    await bot.sendMessage(telegramId,
      `Purchase: ${purchase.id}\nBuyer: ${purchase.buyer_name || '-'}\nAmount: ${purchase.amount_etb} ETB\nNumbers: ${purchase.numbers || '-'}\nSource: ${purchase.source || '-'}`,
      { reply_markup: inlineKeyboard([[
        { text: '✅ Received', callback_data: `admin_receipt_yes:${purchase.id}` },
        { text: '🚫 Not received', callback_data: `admin_receipt_no:${purchase.id}` }
      ]]) }
    );
  }
}

async function showPendingPayments(telegramId) {
  if (!db.isAdmin(telegramId)) return;
  const rows = db.recoveryQueue(20);
  if (!rows.length) return bot.sendMessage(telegramId, '✅ Recovery queue is empty.');
  await bot.sendMessage(telegramId, `🚨 Recovery queue · ${rows.length} items\nReview proof and ticket ownership before approving any payment.`);
  for (const purchase of rows) {
    await bot.sendMessage(telegramId,
      `Purchase: ${purchase.id}\nStatus: ${purchase.status}\nBuyer: ${purchase.buyer_name || '-'}\nAmount: ${purchase.amount_etb} ETB`,
      { reply_markup: inlineKeyboard([[{ text: '🔎 Inspect', callback_data: `admin_recovery_inspect:${purchase.id}` }]]) }
    );
  }
}

async function showRecoveryInspection(telegramId, purchaseId) {
  if (!db.isAdmin(telegramId)) return;
  const assessment = db.assessRecoveryPurchase(purchaseId);
  if (!assessment) return bot.sendMessage(telegramId, 'Recovery purchase not found.');
  const { purchase, intact, availableForRestore, conflicts, hasEvidence } = assessment;
  const canApprove = intact || availableForRestore;
  const lines = [
    '🔎 Recovery inspection', `Purchase: ${purchase.id}`,
    `Status: ${purchase.status}`, `Buyer: ${purchase.buyer_name || '-'}`,
    `Amount: ${purchase.amount_etb} ETB`,
    `Evidence on file: ${hasEvidence ? 'YES' : 'NO'}`,
    `Number ownership intact: ${intact ? 'YES' : 'NO'}`,
    `Available to restore: ${availableForRestore ? 'YES' : 'NO'}`,
    ...(conflicts.length ? ['Conflicts: ' + conflicts.join('; ')] : []),
    'Approve only after independent payment verification.'
  ];
  const buttons = [];
  if (canApprove) buttons.push({ text: '✅ Approve verified payment', callback_data: `admin_pay_ok:${purchase.id}` });
  buttons.push({ text: '🚫 Resolve unpaid', callback_data: `admin_pay_no:${purchase.id}` });
  await bot.sendMessage(telegramId, lines.join('\n'), {
    reply_markup: inlineKeyboard([buttons, [{ text: '↩️ Recovery', callback_data: 'admin_payments' }]])
  });
}

async function showAdminDashboard(telegramId) {
  const am = langOf(telegramId) !== 'en';
  if (!db.isAdmin(telegramId)) return bot.sendMessage(telegramId, am ? 'የአስተዳዳሪ ፈቃድ ያስፈልጋል።' : 'Admin access required.');
  const s = db.dashboardStats();
  const recovery = db.recoveryStats();
  const salesBreakdown = formatPackageBreakdown(s.paidPackages, am);
  const classifiedValue = Number(s.confirmedRevenue || 0) + Number(s.unreconciledRevenue || 0) + Number(s.notReceivedRevenue || 0);
  const classifiedCount = Number(s.confirmedReceiptCount || 0) + Number(s.unreconciledCount || 0) + Number(s.notReceivedCount || 0);
  const accountingOk = classifiedValue === Number(s.salesValue || 0) && classifiedCount === Number(s.paidCount || 0);
  const reservedNumbers = s.pools.reduce((sum, row) => sum + Number(row.reserved || 0), 0);
  const availableNumbers = s.pools.reduce((sum, row) => sum + Number(row.available || 0), 0);
  const statusLine = accountingOk ? (am ? '✅ የሂሳብ ማመሳሰያ: ትክክል' : '✅ Accounting check: BALANCED') : (am ? '🚨 የሂሳብ ማመሳሰያ: ልዩነት አለ' : '🚨 Accounting check: MISMATCH');

  const text = am
    ? `🛠 ፍኖተ ብርሃን አስተዳዳሪ · v${BOT_BUILD}\n\n💰 ገንዘብ\n✅ የተረጋገጠ የገባ: ${s.confirmedRevenue} ብር (${s.confirmedReceiptCount})\n🕓 ማረጋገጥ የሚፈልግ: ${s.unreconciledRevenue} ብር (${s.unreconciledCount})\n🚫 አልገባም የተባለ: ${s.notReceivedRevenue} ብር (${s.notReceivedCount})\n\n🎟 ትኬት ሽያጭ\nየተሸጡ ግዢዎች: ${s.paidCount} · ${s.salesValue} ብር\nበቦት: ${s.directCount} · ${s.directRevenue} ብር\nበሻጭ: ${s.sellerCount} · ${s.sellerRevenue} ብር\n${salesBreakdown}\n\n👥 ${s.users} ደንበኞች · ${s.sellers} ሻጮች\n⏳ ${reservedNumbers} ቁጥሮች ተይዘዋል · ${availableNumbers} ነፃ\n🚨 Recovery: ${recovery.attention}\n${statusLine}`
    : `🛠 FinoteBirhan Admin · v${BOT_BUILD}\n\n💰 MONEY\n✅ Confirmed received: ${s.confirmedRevenue} ETB (${s.confirmedReceiptCount})\n🕓 Needs verification: ${s.unreconciledRevenue} ETB (${s.unreconciledCount})\n🚫 Marked not received: ${s.notReceivedRevenue} ETB (${s.notReceivedCount})\n\n🎟 TICKET SALES\nSold purchases: ${s.paidCount} · ${s.salesValue} ETB\nDirect bot: ${s.directCount} · ${s.directRevenue} ETB\nSeller-entered: ${s.sellerCount} · ${s.sellerRevenue} ETB\n${salesBreakdown}\n\n👥 ${s.users} customers · ${s.sellers} sellers\n⏳ ${reservedNumbers} numbers reserved · ${availableNumbers} available\n🚨 Recovery: ${recovery.attention}\n${statusLine}`;

  await bot.sendMessage(telegramId, text, {
    reply_markup: inlineKeyboard([
      [{ text: am ? '💰 ገቢ አረጋግጥ' : '💰 Reconcile', callback_data: 'admin_revenue_reconcile' }, { text: '🚨 Recovery', callback_data: 'admin_payments' }],
      [{ text: am ? '🎟 ትኬቶች' : '🎟 Tickets', callback_data: 'admin_pools' }, { text: am ? '🤝 ሻጮች' : '🤝 Sellers', callback_data: 'admin_sellers' }],
      [{ text: am ? '💳 አካውንቶች' : '💳 Accounts', callback_data: 'admin_payment_accounts' }, { text: am ? '🏆 ዕጣ' : '🏆 Draw', callback_data: 'admin_draw' }],
      [{ text: am ? '📤 ላክ' : '📤 Export', callback_data: 'admin_export' }, { text: am ? '⚙️ ተጨማሪ' : '⚙️ More', callback_data: 'admin_help' }]
    ])
  });
}

async function showPoolStatus(telegramId) {
  const s = db.dashboardStats();
  const lines = s.pools.map((p) => `🎟 ${p.pool} ETB\nSold: ${p.sold}\nReserved: ${p.reserved}\nAvailable: ${p.available}`).join('\n\n');
  await bot.sendMessage(telegramId, lines);
}

function publicDrawNumber(w) {
  const details = [w.winner_name ? firstName(w.winner_name) : '', w.winner_phone ? maskPhone(w.winner_phone) : ''].filter(Boolean);
  return ['#' + formatNumber(w.ticket_number), ...details].join(' · ');
}

function adminDrawNumber(w) {
  return [`${w.pool} ETB · #${formatNumber(w.ticket_number)}`,w.winner_name,w.winner_phone,w.ticket_id].filter(Boolean).join(' · ');
}

function redrawButtons(winners) {
  return winners.filter(w=>w.is_number_attempt && !w.published_at && !w.ticket_id)
    .map(w=>[{text:`🎲 Redraw ${w.pool} ETB (#${formatNumber(w.ticket_number)})`,callback_data:`admin_redraw:${w.pool}:${w.ticket_number}`}]);
}

async function showDrawControls(telegramId) {
  const salesOpen = db.salesOpen();
  const winners = db.getWinners({ publishedOnly: false });
  const drawAt = db.getSetting('draw_at');
  const published = db.getSetting('winners_published') === 'true';
  const rows = [];
  if (!winners.length) {
    rows.push([{text:salesOpen?'🔒 Close sales':'🔓 Open sales',callback_data:salesOpen?'admin_sales_close':'admin_sales_open'}]);
    if (!salesOpen) rows.push([{text:'🎲 Draw numbers',callback_data:'admin_draw_now'}]);
  } else if (!published) {
    rows.push(...redrawButtons(winners));
    rows.push([{text:'📣 Publish results',callback_data:'admin_publish'}]);
  }
  rows.push([{text:'⬅️ Dashboard',callback_data:'admin_dashboard'}]);
  await bot.sendMessage(telegramId,
    `🏆 Draw Control\n\nSales: ${salesOpen?'OPEN':'CLOSED'}\nDraw date: ${drawAt?formatDrawDate(drawAt):'Not set'}\nPublished: ${published?'YES':'NO'}\n\n${winners.length?winners.map(adminDrawNumber).join('\n'):'Each prize category draws from all numbers 001–200.'}\n\n${!published && winners.length?'Check physical ticket holders before redrawing an unregistered number or publishing.':''}`,
    {reply_markup:inlineKeyboard(rows)});
}

async function showAdminHelp(telegramId) {
  await bot.sendMessage(telegramId,
    `Admin commands\n\n` +
    `/paymentaccounts  — list/manage transfer accounts\n` +
    `/addpayment provider|account holder|account number  — add without replacing existing accounts\n` +
    `/setpayment provider|account holder|account number  — update only the default account\n` +
    `Example: /addpayment telebirr|FinoteBirhan Sunday School|0912345678\n\n` +
    `/setdraw YYYY-MM-DD HH:MM\n` +
    `Time is treated as Ethiopia time (+03:00).\n\n` +
    `/sales open or /sales closed\n` +
    `/broadcast message\n` +
    `/export\n/draw\n/redraw 200|100|50 — draw another number if the current number has no registered holder\n/publish\n/addadmin TELEGRAM_ID\n` +
    `/addseller TELEGRAM_ID  — activate Ticket Seller role\n/sellerlist\n/suspendseller SELLER_ID\n/approveseller SELLER_ID\n` +
    `/ticket POOL NUMBER\n/customer NAME_OR_PHONE\n/audit [COUNT]\n/forceclear  — destructive reset with confirmation code`
  );
}

async function beginForceClear(adminId) {
  if (!db.isAdmin(adminId)) return bot.sendMessage(adminId, 'Admin access required.');
  const code = shortCode(6);
  const expiresAt = Date.now() + 5 * 60_000;
  db.setUserState(adminId, 'admin_force_clear_confirm', { code, expiresAt });
  const am = langOf(adminId) !== 'en';
  await bot.sendMessage(adminId, am
    ? `⚠️ የዳታ ሙሉ ማጥፋት\n\nይህ የሚያጠፋው:\n• ሁሉንም ደንበኞች (አስተዳዳሪዎች ይቀራሉ)\n• ሻጮችን\n• ግዢዎችን እና ክፍያ ታሪክን\n• የተሰጡ ትኬቶችን\n• ዕጣ ውጤቶችን/አሸናፊዎችን\n• ሴሽኖችን እና audit log\n\n001–200 ቁጥሮች በሶስቱም ዕጣዎች እንደገና ነፃ ይሆናሉ።\nየክፍያ አካውንት እና prize settings አይጠፉም።\n\nለማረጋገጥ በ5 ደቂቃ ውስጥ ይህን ይላኩ:\n/forceclear ${code}`
    : `⚠️ FORCE CLEAR ALL OPERATIONAL DATA\n\nThis deletes:\n• all customers except administrators\n• all Ticket Sellers\n• purchases and payment history\n• issued tickets\n• draw runs and winners\n• sessions and audit history\n\nAll 001–200 numbers in all three pools become available again. Payment account and prize configuration are preserved.\n\nTo confirm, send this within 5 minutes:\n/forceclear ${code}`);
}

async function adminForceClearCommand(adminId, args) {
  if (!db.isAdmin(adminId)) return bot.sendMessage(adminId, 'Admin access required.');
  const state = db.getUserState(adminId);
  const code = String(args || '').trim().toUpperCase();
  if (!code) return beginForceClear(adminId);
  if (!state || state.state !== 'admin_force_clear_confirm') {
    return bot.sendMessage(adminId, 'No active force-clear confirmation. Send /forceclear to start.');
  }
  const expected = String(state.data?.code || '').toUpperCase();
  const expiresAt = Number(state.data?.expiresAt || 0);
  if (!expected || code !== expected) {
    return bot.sendMessage(adminId, '❌ Confirmation code is incorrect. Nothing was deleted. Send /forceclear for a new code.');
  }
  if (!expiresAt || Date.now() > expiresAt) {
    db.clearUserState(adminId);
    return bot.sendMessage(adminId, '⌛ Confirmation expired. Nothing was deleted. Send /forceclear again.');
  }

  const before = db.forceClearOperationalData(adminId);
  await bot.sendMessage(adminId,
    `✅ FORCE CLEAR COMPLETE\n\nDeleted operational records:\nCustomers: ${before.users}\nSellers: ${before.sellers}\nPurchases: ${before.purchases}\nIssued tickets: ${before.tickets}\nWinners: ${before.winners}\n\nAll 600 ticket-number positions are available again. Admin access, payment settings and prize settings were preserved.`);
  return showAdminDashboard(adminId);
}

async function adminSetPayment(adminId, args) {
  const [provider, accountName, accountNumber] = args.split('|').map((x) => x?.trim());
  if (!provider || !accountName || !accountNumber) {
    return bot.sendMessage(adminId, 'Usage: /setpayment provider|account holder|account number');
  }
  const updated = db.updateDefaultPaymentAccount({ provider, accountName, accountNumber }, adminId);
  await bot.sendMessage(adminId, `✅ Default transfer account updated. Other accounts were kept.\n\n#${updated.id} ${updated.provider}\n${updated.account_name}\n${updated.account_number}`);
}

async function adminAddPayment(adminId, args) {
  const [provider, accountName, accountNumber] = args.split('|').map((x) => x?.trim());
  if (!provider || !accountName || !accountNumber) {
    return bot.sendMessage(adminId, 'Usage: /addpayment provider|account holder|account number');
  }
  try {
    const added = db.addPaymentAccount({ provider, accountName, accountNumber }, adminId);
    await bot.sendMessage(adminId, `✅ Transfer account added without replacing existing accounts.\n\n#${added.id} ${added.provider}\n${added.account_name}\n${added.account_number}${added.is_default ? '\n★ Default' : ''}`);
  } catch (error) {
    await bot.sendMessage(adminId, `⚠️ ${error.message}`);
  }
}

async function adminSetDraw(adminId, args) {
  const match = args.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})$/);
  if (!match) return bot.sendMessage(adminId, 'Usage: /setdraw YYYY-MM-DD HH:MM');
  const [, y, m, d, hh, mm] = match;
  const iso = `${y}-${m}-${d}T${String(hh).padStart(2,'0')}:${mm}:00+03:00`;
  if (Number.isNaN(new Date(iso).getTime())) return bot.sendMessage(adminId, 'Invalid date/time.');
  db.setSetting('draw_at', iso, adminId);
  await bot.sendMessage(adminId, `✅ Draw date set to ${formatDrawDate(iso)}.`);
}

async function adminSetPrize(adminId, args) {
  const [poolRaw, amRaw, enRaw] = String(args || '').split('|').map((x) => x?.trim());
  const pool = Number(poolRaw);
  if (![50,100,200].includes(pool) || !amRaw || !enRaw) {
    return bot.sendMessage(adminId, 'Usage: /setprize 100|የአማርኛ ሽልማት|English prize');
  }
  db.setSetting(`prize_${pool}_am`, amRaw.slice(0, 80), adminId);
  db.setSetting(`prize_${pool}_en`, enRaw.slice(0, 80), adminId);
  await bot.sendMessage(adminId, `✅ ${pool} ብር prize updated.
AM: ${amRaw}
EN: ${enRaw}`);
}

async function adminSetSales(adminId, args) {
  const value = args.toLowerCase();
  if (!['open','closed','close'].includes(value)) return bot.sendMessage(adminId, 'Usage: /sales open or /sales closed');
  try { db.setSetting('sales_open', value === 'open' ? 'true' : 'false', adminId); }
  catch (error) { return bot.sendMessage(adminId, `⚠️ ${error.message}`); }
  await bot.sendMessage(adminId, `Sales are now ${value === 'open' ? 'OPEN' : 'CLOSED'}.`);
}

async function adminBroadcast(adminId, message) {
  if (!message) return bot.sendMessage(adminId, 'Usage: /broadcast your message');
  const ids = db.listUsersForBroadcast();
  let ok = 0, failed = 0;
  for (const id of ids) {
    try { await bot.sendMessage(id, `📣 FinoteBirhan\n\n${message}`); ok += 1; }
    catch { failed += 1; }
    await sleep(35);
  }
  await bot.sendMessage(adminId, `Broadcast complete. Sent: ${ok}. Failed: ${failed}.`);
}

async function adminExport(adminId) {
  const rows = db.exportPurchases();
  const headers = ['id','buyer_name','buyer_phone','package_type','amount_etb','numbers','source','seller_name','seller_code','status','payment_target','payment_account_id','payment_provider','payment_account_name','payment_account_number','payment_reference','created_at','paid_at'];
  const csv = [headers.join(',')].concat(rows.map((row) => headers.map((h) => csvEscape(row[h])).join(','))).join('\n');
  await bot.sendDocument(adminId, Buffer.from(csv, 'utf8'), `finotebirhan-sales-${new Date().toISOString().slice(0,10)}.csv`, 'FinoteBirhan ticket sales export');
}

async function adminDraw(adminId) {
  try {
    const result = db.drawWinners(adminId);
    const message = `🎲 Numbers drawn — NOT published.\n\n${result.winners.map(adminDrawNumber).join('\n')}\n\nAudit hash:\n${result.snapshotHash}\n\nCheck physical holders before redrawing or publishing.`;
    for (const id of db.listAdmins()) await safeSend(id,message);
    await showDrawControls(adminId);
  } catch(error) { await bot.sendMessage(adminId,`⚠️ ${error.message}`); }
}

async function adminRedraw(adminId,pool,expectedNumber=null) {
  try {
    const result=db.redrawNumber(adminId,pool,expectedNumber);
    for(const id of db.listAdmins()) await safeSend(id,`🎲 New number — NOT published.\n\n${adminDrawNumber(result)}`);
    await showDrawControls(adminId);
  } catch(error) { await bot.sendMessage(adminId,`⚠️ ${error.message}`); }
}

async function notifyPublishedTicketHolders(winners) {
    for (const winner of winners) {
      const linkedBuyerId = winner.linked_telegram_id ?? winner.purchase_linked_telegram_id ?? null;
      if (winner.seller_id) {
        const seller = db.getSellerById(winner.seller_id);
        if (seller) {
          await safeSend(seller.telegram_id,
            `🏆 ONE OF YOUR BUYERS WON!

` +
            `Buyer: ${winner.winner_name}
Phone: ${winner.winner_phone}
` +
            `Winning ticket: #${formatNumber(winner.ticket_number)}
Draw: ${winner.pool} ETB

` +
            `Please contact the buyer. If they have registered in the bot, they will also receive the winner alert automatically.`
          );
        }
      }
      if (linkedBuyerId) {
        await sendPersonalWinnerMessage(linkedBuyerId, {
          pool: winner.pool,
          ticket_number: winner.ticket_number,
          winner_name: winner.winner_name,
          winner_phone: winner.winner_phone
        });
      } else if (!winner.seller_id && winner.owner_telegram_id) {
        await sendPersonalWinnerMessage(winner.owner_telegram_id, {
          pool: winner.pool,
          ticket_number: winner.ticket_number,
          winner_name: winner.winner_name,
          winner_phone: winner.winner_phone
        });
      }
    }
}

async function sendPersonalWinnerMessage(chatId, winner) {
  const am = langOf(chatId) !== 'en';
  const prize = prizeSetting(winner.pool, am ? 'am' : 'en');
  await safeSend(chatId, am
    ? `🎉🏆 እንኳን ደስ አለዎት! አሸንፈዋል! 🏆🎉

የፍኖተ ብርሃን ትኬትዎ አሸናፊ ሆኗል።

🎟 አሸናፊ ቁጥር: #${formatNumber(winner.ticket_number)}
🏆 ሽልማት: ${prize}
💳 የትኬት ዋጋ: ${winner.pool} ብር
👤 ${winner.winner_name || ''}

ዲጂታል ትኬትዎን ያስቀምጡ። ፍኖተ ብርሃን ስለ ሽልማት መቀበያው ያነጋግርዎታል።`
    : `🎉🏆 YOU WON! 🏆🎉

Your FinoteBirhan ticket is the winner.

🎟 Winning number: #${formatNumber(winner.ticket_number)}
🏆 Prize: ${prize}
💳 Ticket: ${winner.pool} ETB
👤 ${winner.winner_name || ''}

Keep your digital ticket. FinoteBirhan will contact you with prize collection details.`
  );
}

async function adminPublish(adminId) {
  let publicWinners;
  try { publicWinners = db.publishWinners(adminId); }
  catch (error) { return bot.sendMessage(adminId, `⚠️ ${error.message}`); }
  await notifyPublishedTicketHolders(publicWinners);
  let sent = 0;
  for (const id of db.listUsersForBroadcast()) {
    const am = langOf(id) !== 'en';
    const text = am
      ? `🏆 የፍኖተ ብርሃን አሸናፊዎች

${publicWinners.map((w) => `${w.pool} ብር — ${prizeSetting(w.pool,'am')} — ${publicDrawNumber(w)}`).join('\n')}

እንኳን ደስ አላችሁ!`
      : `🏆 FinoteBirhan Winners

${publicWinners.map((w) => `${w.pool} ETB — ${prizeSetting(w.pool,'en')} — ${publicDrawNumber(w)}`).join('\n')}

Congratulations to the winners.`;
    try { await bot.sendMessage(id, text); sent += 1; } catch {}
    await sleep(35);
  }
  await bot.sendMessage(adminId, `✅ Winners published to ${sent} users.`);
}

async function notifyAdmins(text, replyMarkup = null) {
  for (const id of db.listAdmins()) await safeSend(id, text, replyMarkup ? { reply_markup: replyMarkup } : {});
}

async function safeSend(chatId, text, extra = {}) {
  try { return await bot.sendMessage(chatId, text, extra); } catch (error) { console.error('[send]', chatId, error.message); return null; }
}

function packageLabel(value) {
  if (value === 'bundle') return 'Bundle — one number in each of the 3 draws';
  return `${value} ETB Ticket`;
}

function firstName(full) {
  return String(full || '').trim().split(/\s+/)[0] || 'Winner';
}

function formatDrawDate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Addis_Ababa', year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).format(d);
}



async function adminAddSeller(adminId, args) {
  const sellerTelegramId = Number(String(args || '').trim());
  if (!Number.isSafeInteger(sellerTelegramId) || sellerTelegramId <= 0) {
    await bot.sendMessage(adminId, 'Usage: /addseller TELEGRAM_ID');
    return;
  }
  const result = db.activateSellerRole(sellerTelegramId, adminId);
  if (result.seller) {
    await bot.sendMessage(adminId, `✅ Ticket Seller activated

#${result.seller.id} ${result.seller.display_name}
Telegram: ${result.seller.telegram_id}
Phone: ${result.seller.phone}`);
    await safeSend(sellerTelegramId, '✅ You are now a FinoteBirhan Ticket Seller. Open /start to use 🧾 Sell Tickets.');
  } else {
    await bot.sendMessage(adminId, `✅ Telegram ${sellerTelegramId} added. Seller access will activate automatically after they register their normal full name and phone in the bot.`);
    await safeSend(sellerTelegramId, '✅ You were added as a FinoteBirhan Ticket Seller. Open /start and complete your normal registration.');
  }
}

async function adminSellerList(adminId) {
  const rows = db.approvedSellerStats();
  if (!rows.length) return bot.sendMessage(adminId, 'No active Ticket Sellers.');
  const text = rows.map((s) => `#${s.id} ${s.display_name} · ${s.customers} customers · ${s.paid_count} sales · ${s.tickets_issued} tickets · ${s.revenue} ETB`).join('\n');
  await bot.sendMessage(adminId, `Ticket Sellers\n\n${text}`);
}

async function adminTicketLookup(adminId, args) {
  const [poolRaw, numberRaw] = args.split(/\s+/);
  const pool = Number(poolRaw), number = Number(numberRaw);
  if (![50,100,200].includes(pool) || !Number.isInteger(number) || number < 1 || number > 200) {
    return bot.sendMessage(adminId, 'Usage: /ticket 200 74');
  }
  const row = db.getTicketNumberDetails(pool, number);
  if (!row) return bot.sendMessage(adminId, 'Ticket number not found.');
  await bot.sendMessage(adminId,
    `Ticket ${pool} ETB #${formatNumber(number)}\nStatus: ${row.status}\n` +
    `${row.buyer_name ? `Buyer: ${row.buyer_name}\nPhone: ${row.buyer_phone}\n` : ''}` +
    `${row.purchase_id ? `Purchase: ${row.purchase_id}\nPurchase status: ${row.purchase_status}\nAmount: ${row.amount_etb} ETB\nSource: ${row.source}\nSeller: ${row.seller_name || '-'}\nReference: ${row.payment_reference || '-'}\n` : ''}` +
    `${row.reserved_until ? `Reserved until: ${row.reserved_until}` : ''}`
  );
}

async function adminCustomerLookup(adminId, args) {
  if (!args) return bot.sendMessage(adminId, 'Usage: /customer name, phone, or Telegram ID');
  const users = db.searchUsers(args);
  if (!users.length) return bot.sendMessage(adminId, 'No customer found.');
  for (const user of users.slice(0, 10)) {
    const tickets = db.ticketsForUser(user.telegram_id);
    await bot.sendMessage(adminId, `${user.full_name || '-'}\nTelegram ID: ${user.telegram_id}\nPhone: ${user.phone || '-'}\nPaid tickets: ${tickets.length}`);
  }
}

async function adminAudit(adminId, args) {
  const parsed = Number(args || 20);
  const limit = Number.isInteger(parsed) ? Math.min(50, Math.max(1, parsed)) : 20;
  const rows = db.listAudit(limit);
  if (!rows.length) return bot.sendMessage(adminId, 'Audit log is empty.');
  const text = rows.map((r) => `#${r.id} ${r.created_at}\n${r.action} · actor ${r.actor_telegram_id || '-'} · ${r.target_type || '-'} ${r.target_id || ''}`).join('\n\n');
  await bot.sendMessage(adminId, `Audit log\n\n${text}`);
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

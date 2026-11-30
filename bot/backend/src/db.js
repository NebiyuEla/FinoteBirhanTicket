import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
let DatabaseCtor;
try {
  const { DatabaseSync } = await import('node:sqlite');
  DatabaseCtor = DatabaseSync;
} catch (error) {
  if (error?.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
  const module = await import('better-sqlite3');
  DatabaseCtor = module.default;
}
import { addMinutesIso, amountForPackage, formatNumber, normalizeNameForCompare, normalizePhone, nowIso, packagePools, randomToken, sha256, shortCode } from './utils.js';

export class TicketDatabase {
  constructor(dbPath, { reservationMinutes = 60, manualReviewMinutes = 60 } = {}) {
    this.dbPath = dbPath;
    this.reservationMinutes = reservationMinutes;
    this.manualReviewMinutes = manualReviewMinutes;
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new DatabaseCtor(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.migrate();
    this.seedNumbers();
  }

  close() { this.db.close(); }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        telegram_id INTEGER PRIMARY KEY,
        full_name TEXT,
        phone TEXT,
        registration_state TEXT NOT NULL DEFAULT 'new',
        active_seller_id INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admins (
        telegram_id INTEGER PRIMARY KEY,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sellers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id INTEGER NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        payment_provider TEXT NOT NULL,
        account_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        seller_code TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','suspended')),
        created_at TEXT NOT NULL,
        approved_at TEXT,
        approved_by INTEGER,
        FOREIGN KEY(telegram_id) REFERENCES users(telegram_id)
      );

      CREATE TABLE IF NOT EXISTS payment_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        account_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
        is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by INTEGER,
        updated_by INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS payment_accounts_one_default
      ON payment_accounts(is_default) WHERE is_default=1;

      CREATE UNIQUE INDEX IF NOT EXISTS payment_accounts_provider_number_unique
      ON payment_accounts(lower(provider),account_number);

      CREATE TABLE IF NOT EXISTS seller_invites (
        telegram_id INTEGER PRIMARY KEY,
        invited_by INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(telegram_id) REFERENCES users(telegram_id)
      );

      CREATE TABLE IF NOT EXISTS ticket_numbers (
        pool INTEGER NOT NULL CHECK(pool IN (50,100,200)),
        number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 200),
        status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','reserved','sold')),
        purchase_id TEXT,
        reserved_until TEXT,
        buyer_telegram_id INTEGER,
        seller_id INTEGER,
        sold_at TEXT,
        PRIMARY KEY(pool, number)
      );

      CREATE TABLE IF NOT EXISTS purchases (
        id TEXT PRIMARY KEY,
        buyer_telegram_id INTEGER NOT NULL,
        buyer_name TEXT NOT NULL,
        buyer_phone TEXT NOT NULL,
        package_type TEXT NOT NULL CHECK(package_type IN ('bundle','200','100','50')),
        amount_etb INTEGER NOT NULL,
        seller_id INTEGER,
        source TEXT NOT NULL CHECK(source IN ('direct','seller')),
        status TEXT NOT NULL CHECK(status IN ('reserved','awaiting_proof','verification_pending','seller_review','manual_review','paid','rejected','expired','cancelled')),
        payment_provider TEXT,
        payment_reference TEXT,
        payment_file_id TEXT,
        verify_request_id TEXT,
        verification_payload TEXT,
        reserved_until TEXT NOT NULL,
        created_at TEXT NOT NULL,
        submitted_at TEXT,
        paid_at TEXT,
        reviewed_by INTEGER,
        note TEXT,
        FOREIGN KEY(buyer_telegram_id) REFERENCES users(telegram_id),
        FOREIGN KEY(seller_id) REFERENCES sellers(id)
      );

      CREATE TABLE IF NOT EXISTS purchase_numbers (
        purchase_id TEXT NOT NULL,
        pool INTEGER NOT NULL,
        number INTEGER NOT NULL,
        PRIMARY KEY(purchase_id, pool),
        UNIQUE(pool, number, purchase_id),
        FOREIGN KEY(purchase_id) REFERENCES purchases(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS purchases_unique_reference
      ON purchases(payment_reference) WHERE payment_reference IS NOT NULL AND payment_reference <> '';

      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        purchase_id TEXT NOT NULL,
        pool INTEGER NOT NULL,
        number INTEGER NOT NULL,
        owner_telegram_id INTEGER NOT NULL,
        owner_name TEXT NOT NULL,
        owner_phone TEXT NOT NULL,
        seller_id INTEGER,
        issued_at TEXT NOT NULL,
        UNIQUE(pool, number),
        FOREIGN KEY(purchase_id) REFERENCES purchases(id)
      );

      CREATE TABLE IF NOT EXISTS web_sessions (
        token TEXT PRIMARY KEY,
        telegram_id INTEGER NOT NULL,
        seller_id INTEGER,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_state (
        telegram_id INTEGER PRIMARY KEY,
        state TEXT NOT NULL,
        data_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by INTEGER
      );

      CREATE TABLE IF NOT EXISTS draw_runs (
        id TEXT PRIMARY KEY,
        created_by INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        published_at TEXT
      );

      CREATE TABLE IF NOT EXISTS draw_number_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draw_id TEXT NOT NULL REFERENCES draw_runs(id),
        pool INTEGER NOT NULL CHECK(pool IN (50,100,200)),
        number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 200),
        created_by INTEGER NOT NULL,
        drawn_at TEXT NOT NULL,
        superseded_at TEXT,
        published_at TEXT,
        UNIQUE(draw_id,pool,number)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS draw_active_number
        ON draw_number_attempts(pool) WHERE superseded_at IS NULL;

      CREATE TABLE IF NOT EXISTS winners (
        pool INTEGER PRIMARY KEY,
        draw_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        purchase_id TEXT NOT NULL,
        winner_telegram_id INTEGER NOT NULL,
        winner_name TEXT NOT NULL,
        winner_phone TEXT NOT NULL,
        ticket_number INTEGER NOT NULL,
        candidate_count INTEGER NOT NULL,
        drawn_at TEXT NOT NULL,
        published_at TEXT,
        FOREIGN KEY(draw_id) REFERENCES draw_runs(id),
        FOREIGN KEY(ticket_id) REFERENCES tickets(id)
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_telegram_id INTEGER,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
    `);

    this.ensureColumn('users', 'language', "TEXT NOT NULL DEFAULT 'am'");
    const addedPurchaseLink = this.ensureColumn('purchases', 'linked_telegram_id', 'INTEGER');
    this.ensureColumn('purchases', 'payment_target', "TEXT NOT NULL DEFAULT 'finote'");
    this.ensureColumn('purchases', 'payment_account_id', 'INTEGER');
    this.ensureColumn('purchases', 'payment_account_name', 'TEXT');
    this.ensureColumn('purchases', 'payment_account_number', 'TEXT');
    this.ensureColumn('purchases', 'receipt_status', "TEXT NOT NULL DEFAULT 'unreconciled'");
    this.ensureColumn('purchases', 'receipt_verified_at', 'TEXT');
    this.ensureColumn('purchases', 'receipt_verified_by', 'INTEGER');
    this.ensureColumn('purchases', 'receipt_verification_method', 'TEXT');
    this.db.exec(`UPDATE purchases SET receipt_status='unreconciled' WHERE receipt_status IS NULL OR receipt_status NOT IN ('confirmed','not_received','unreconciled')`);
    // Canonicalize historical purchase amounts from the package type. Revenue must
    // never be reconstructed by summing sold draw/pool face values because a
    // 300 ETB bundle issues 200 + 100 + 50 draw numbers (350 nominal).
    this.db.exec(`UPDATE purchases SET amount_etb = CASE package_type
      WHEN 'bundle' THEN 300 WHEN '200' THEN 200 WHEN '100' THEN 100 WHEN '50' THEN 50
      ELSE amount_etb END`);
    this.db.exec(`UPDATE purchases SET payment_target='finote', payment_provider=NULL, payment_account_name=NULL, payment_account_number=NULL
      WHERE source='seller' AND status IN ('reserved','awaiting_proof','verification_pending','seller_review','manual_review')`);
    const addedTicketLink = this.ensureColumn('tickets', 'linked_telegram_id', 'INTEGER');
    // V4 and earlier seller purchases belonged to the buyer Telegram account.
    // Backfill only on the one-time schema upgrade so existing tickets stay attached.
    if (addedPurchaseLink) this.db.exec(`UPDATE purchases SET linked_telegram_id=buyer_telegram_id WHERE linked_telegram_id IS NULL`);
    if (addedTicketLink) this.db.exec(`UPDATE tickets SET linked_telegram_id=owner_telegram_id WHERE linked_telegram_id IS NULL`);

    const defaults = [
      ['sales_open', 'true'],
      ['payment_provider', ''],
      ['payment_account_name', ''],
      ['payment_account_number', ''],
      ['draw_at', ''],
      ['winners_published', 'false'],
      ['prize_200_am', 'የቅድስት ማርያም ምስለ ሰዕል'],
      ['prize_200_en', 'St Mary icon'],
      ['prize_100_am', 'በእንጨት የተደጎሰ መጽሐፍ ቅዱስ'],
      ['prize_100_en', 'Handcrafted Wooden Bible'],
      ['prize_50_am', 'ነጠላ፣ በኢፖክሲ የተሰራ 4:3 የቅድስት ማርያም ምስለ ሰዕል እና የዝማሬ ኄራን ቁልፍ መያዣ'],
      ['prize_50_en', 'Netela, 4:3 epoxy St Mary icon and Zemare Heran keychain']
    ];
    const insert = this.db.prepare('INSERT OR IGNORE INTO settings(key,value,updated_at) VALUES(?,?,?)');
    const now = nowIso();
    for (const [key, value] of defaults) insert.run(key, value, now);

    // Upgrade only legacy default prize labels; preserve any admin-customized values.
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_200_am' AND value='ዋና ሽልማት'`).run('የቅድስት ማርያም ምስለ ሰዕል', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_200_en' AND value='Grand Prize'`).run('St Mary icon', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_100_en' AND value='Wooden Bible'`).run('Handcrafted Wooden Bible', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_100_am' AND value IN ('የእንጨት መጽሐፍ ቅዱስ','በእንጨት የተሰራ መጽሐፍ ቅዱስ')`).run('በእንጨት የተደጎሰ መጽሐፍ ቅዱስ', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_50_am' AND value='የSt Mary ምስል + ቁልፍ ማንጠልጠያ'`).run('ነጠላ፣ በኢፖክሲ የተሰራ 4:3 የቅድስት ማርያም ምስለ ሰዕል እና የዝማሬ ኄራን ቁልፍ መያዣ', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_50_en' AND value='St Mary icon + keychain'`).run('Netela, 4:3 epoxy St Mary icon and Zemare Heran keychain', now);
    // V10 Amharic terminology migration: use ቅድስት ማርያም while preserving English 'St Mary'.
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_200_am' AND value='የSt Mary ምስለ ሰዕል'`).run('የቅድስት ማርያም ምስለ ሰዕል', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_50_am' AND value='ነጠላ፣ በኢፖክሲ የተሰራ 4:3 የSt Mary ምስለ ሰዕል እና የዝማሬ ኄራን ቁልፍ መያዣ'`).run('ነጠላ፣ በኢፖክሲ የተሰራ 4:3 የቅድስት ማርያም ምስለ ሰዕል እና የዝማሬ ኄራን ቁልፍ መያዣ', now);
    // V9 St Mary wording migration: only migrate exact previous defaults, preserving admin custom values.
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_200_am' AND value='የእምቤታችን ምስለ ሰዕል'`).run('የቅድስት ማርያም ምስለ ሰዕል', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_200_en' AND value='Icon of Our Lady'`).run('St Mary icon', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_50_am' AND value='ነጠላ፣ በኢፖክሲ የተሰራ 4:3 የእመቤታችን ምስለ ሰዕል እና የዝማሬ ኄራን ቁልፍ መያዣ'`).run('ነጠላ፣ በኢፖክሲ የተሰራ 4:3 የቅድስት ማርያም ምስለ ሰዕል እና የዝማሬ ኄራን ቁልፍ መያዣ', now);
    this.db.prepare(`UPDATE settings SET value=?,updated_at=? WHERE key='prize_50_en' AND value='Netela, 4:3 epoxy icon of Our Lady and Zemare Heran keychain'`).run('Netela, 4:3 epoxy St Mary icon and Zemare Heran keychain', now);

    // Preserve the pre-V12 single FinoteBirhan payment destination as the
    // first/default account. This is additive: the legacy settings stay in
    // place for compatibility and no configured account is overwritten.
    this.ensureLegacyPaymentAccount(null);
  }

  ensureColumn(table, column, definition) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (columns.some((row) => row.name === column)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }

  seedNumbers() {
    const count = this.db.prepare('SELECT COUNT(*) AS c FROM ticket_numbers').get().c;
    if (count === 600) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare('INSERT OR IGNORE INTO ticket_numbers(pool,number,status) VALUES(?,?,\'available\')');
      for (const pool of [200, 100, 50]) for (let n = 1; n <= 200; n += 1) stmt.run(pool, n);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  log(actorTelegramId, action, targetType = null, targetId = null, metadata = {}) {
    this.db.prepare(`INSERT INTO audit_logs(actor_telegram_id,action,target_type,target_id,metadata_json,created_at)
      VALUES(?,?,?,?,?,?)`).run(actorTelegramId ?? null, action, targetType, targetId, JSON.stringify(metadata), nowIso());
  }

  getUser(telegramId) {
    return this.db.prepare('SELECT * FROM users WHERE telegram_id=?').get(telegramId) ?? null;
  }

  ensureUser(telegramId) {
    const now = nowIso();
    this.db.prepare(`INSERT OR IGNORE INTO users(telegram_id,created_at,updated_at) VALUES(?,?,?)`).run(telegramId, now, now);
    return this.getUser(telegramId);
  }

  getUserLanguage(telegramId) {
    const user = this.getUser(telegramId);
    return user?.language === 'en' ? 'en' : 'am';
  }

  setUserLanguage(telegramId, language) {
    this.ensureUser(telegramId);
    const value = language === 'en' ? 'en' : 'am';
    this.db.prepare('UPDATE users SET language=?, updated_at=? WHERE telegram_id=?').run(value, nowIso(), telegramId);
    return value;
  }

  setUserName(telegramId, fullName) {
    this.ensureUser(telegramId);
    this.db.prepare(`UPDATE users SET full_name=?, registration_state='awaiting_phone', updated_at=? WHERE telegram_id=?`).run(fullName, nowIso(), telegramId);
  }

  setUserPhone(telegramId, phone) {
    this.ensureUser(telegramId);
    this.db.prepare(`UPDATE users SET phone=?, registration_state='complete', updated_at=? WHERE telegram_id=?`).run(phone, nowIso(), telegramId);
  }

  setActiveSeller(telegramId, sellerId) {
    this.ensureUser(telegramId);
    this.db.prepare('UPDATE users SET active_seller_id=?, updated_at=? WHERE telegram_id=?').run(sellerId, nowIso(), telegramId);
  }

  clearActiveSeller(telegramId) {
    this.db.prepare('UPDATE users SET active_seller_id=NULL, updated_at=? WHERE telegram_id=?').run(nowIso(), telegramId);
  }

  isAdmin(telegramId) {
    return Boolean(this.db.prepare('SELECT 1 FROM admins WHERE telegram_id=?').get(telegramId));
  }

  adminCount() {
    return this.db.prepare('SELECT COUNT(*) AS c FROM admins').get().c;
  }

  listAdmins() {
    return this.db.prepare('SELECT telegram_id FROM admins ORDER BY created_at').all().map((r) => r.telegram_id);
  }

  addAdmin(telegramId) {
    this.ensureUser(telegramId);
    this.db.prepare('INSERT OR IGNORE INTO admins(telegram_id,created_at) VALUES(?,?)').run(telegramId, nowIso());
    this.log(telegramId, 'admin.claimed', 'admin', String(telegramId));
  }

  inviteSeller(telegramId, adminId) {
    this.ensureUser(telegramId);
    const existing = this.getSellerByTelegram(telegramId);
    if (existing?.status === 'approved') return { alreadyApproved: true, seller: existing };
    this.db.prepare(`INSERT INTO seller_invites(telegram_id,invited_by,created_at) VALUES(?,?,?)
      ON CONFLICT(telegram_id) DO UPDATE SET invited_by=excluded.invited_by,created_at=excluded.created_at`)
      .run(telegramId, adminId, nowIso());
    this.log(adminId, 'seller.invited', 'seller_invite', String(telegramId));
    return { alreadyApproved: false, invite: this.getSellerInvite(telegramId) };
  }

  activateSellerRole(telegramId, adminId) {
    this.ensureUser(telegramId);
    const user = this.getUser(telegramId);
    if (!user || user.registration_state !== 'complete' || !user.full_name || !user.phone) {
      return this.inviteSeller(telegramId, adminId);
    }
    let seller = this.getSellerByTelegram(telegramId);
    if (!seller) {
      let sellerCode;
      do { sellerCode = shortCode(7); } while (this.db.prepare('SELECT 1 FROM sellers WHERE seller_code=?').get(sellerCode));
      this.db.prepare(`INSERT INTO sellers(telegram_id,display_name,phone,payment_provider,account_name,account_number,seller_code,status,created_at,approved_at,approved_by)
        VALUES(?,?,?,?,?,?,?,'approved',?,?,?)`)
        .run(telegramId, user.full_name, user.phone, '', '', '', sellerCode, nowIso(), nowIso(), adminId);
    } else {
      this.db.prepare(`UPDATE sellers SET display_name=?,phone=?,status='approved',approved_at=?,approved_by=? WHERE telegram_id=?`)
        .run(user.full_name, user.phone, nowIso(), adminId, telegramId);
    }
    this.clearSellerInvite(telegramId);
    seller = this.getSellerByTelegram(telegramId);
    this.log(adminId, 'seller.activated', 'seller', String(seller.id), { telegramId });
    return { alreadyApproved: false, seller, activated: true };
  }

  activateSellerIfInvited(telegramId) {
    const invite = this.getSellerInvite(telegramId);
    if (!invite) return null;
    const result = this.activateSellerRole(telegramId, invite.invited_by);
    return result?.seller ?? null;
  }

  getSellerInvite(telegramId) {
    return this.db.prepare('SELECT * FROM seller_invites WHERE telegram_id=?').get(telegramId) ?? null;
  }

  isSellerInvited(telegramId) {
    return Boolean(this.getSellerInvite(telegramId));
  }

  clearSellerInvite(telegramId) {
    this.db.prepare('DELETE FROM seller_invites WHERE telegram_id=?').run(telegramId);
  }

  listSellerInvites(limit = 100) {
    return this.db.prepare(`SELECT i.*,u.full_name,u.phone FROM seller_invites i LEFT JOIN users u ON u.telegram_id=i.telegram_id ORDER BY i.created_at DESC LIMIT ?`).all(limit);
  }

  getSellerByTelegram(telegramId) {
    return this.db.prepare('SELECT * FROM sellers WHERE telegram_id=?').get(telegramId) ?? null;
  }

  getSellerByCode(code) {
    return this.db.prepare(`SELECT * FROM sellers WHERE seller_code=? AND status='approved'`).get(String(code || '').toUpperCase()) ?? null;
  }

  getSellerById(id) {
    return this.db.prepare('SELECT * FROM sellers WHERE id=?').get(id) ?? null;
  }

  createSeller({ telegramId, displayName, phone, paymentProvider, accountName, accountNumber }) {
    const existing = this.getSellerByTelegram(telegramId);
    if (existing && ['pending', 'approved', 'suspended'].includes(existing.status)) return existing;
    let sellerCode;
    do { sellerCode = shortCode(7); } while (this.db.prepare('SELECT 1 FROM sellers WHERE seller_code=?').get(sellerCode));
    if (existing) {
      this.db.prepare(`UPDATE sellers SET display_name=?,phone=?,payment_provider=?,account_name=?,account_number=?,seller_code=?,status='pending',created_at=?,approved_at=NULL,approved_by=NULL WHERE telegram_id=?`)
        .run(displayName, phone, paymentProvider, accountName, accountNumber, sellerCode, nowIso(), telegramId);
    } else {
      this.db.prepare(`INSERT INTO sellers(telegram_id,display_name,phone,payment_provider,account_name,account_number,seller_code,status,created_at)
        VALUES(?,?,?,?,?,?,?,'pending',?)`).run(telegramId, displayName, phone, paymentProvider, accountName, accountNumber, sellerCode, nowIso());
    }
    const seller = this.getSellerByTelegram(telegramId);
    this.log(telegramId, 'seller.registered', 'seller', String(seller.id));
    return seller;
  }

  listPendingSellers(limit = 20) {
    return this.db.prepare(`SELECT * FROM sellers WHERE status='pending' ORDER BY created_at ASC LIMIT ?`).all(limit);
  }

  setSellerStatus(sellerId, status, adminId) {
    if (!['approved', 'rejected', 'suspended'].includes(status)) throw new Error('Invalid seller status');
    const now = nowIso();
    const approvedAt = status === 'approved' ? now : null;
    this.db.prepare('UPDATE sellers SET status=?,approved_at=?,approved_by=? WHERE id=?').run(status, approvedAt, adminId, sellerId);
    this.log(adminId, `seller.${status}`, 'seller', String(sellerId));
    return this.db.prepare('SELECT * FROM sellers WHERE id=?').get(sellerId) ?? null;
  }

  getApprovedSellers(limit = 100) {
    return this.db.prepare(`SELECT * FROM sellers WHERE status='approved' ORDER BY display_name LIMIT ?`).all(limit);
  }

  updateSellerAccount(telegramId, { paymentProvider, accountName, accountNumber }) {
    this.db.prepare(`UPDATE sellers SET payment_provider=?,account_name=?,account_number=? WHERE telegram_id=? AND status='approved'`)
      .run(paymentProvider, accountName, accountNumber, telegramId);
    this.log(telegramId, 'seller.account_updated', 'seller', String(telegramId));
    return this.getSellerByTelegram(telegramId);
  }

  sellerHasPaymentAccount(sellerId) {
    const seller = this.getSellerById(sellerId);
    return Boolean(seller?.payment_provider && seller?.account_name && seller?.account_number);
  }

  repairCorruptedSellerAccounts() {
    const normalize = (value) => String(value || '')
      .replace(/[\uFE0E\uFE0F]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const navigationLabels = new Set([
      '🎫 የእኔ ትኬቶች', '🎫 My Tickets',
      '🏆 ውጤት', '🏆 Results',
      '📈 የሽያጭ ሪፖርት', '📈 Seller Stats',
      '💳 የሻጭ አካውንት', '💳 Seller Account',
      '🌐 ቋንቋ', '🌐 Language',
      '🛠 አስተዳዳሪ', '🛠 Admin',
      '🎟 ትኬት ይግዙ', '🎟 Buy Ticket'
    ].map(normalize));
    const rows = this.db.prepare(`SELECT id,payment_provider,account_name,account_number FROM sellers
      WHERE COALESCE(payment_provider,'')<>'' OR COALESCE(account_name,'')<>'' OR COALESCE(account_number,'')<>''`).all();
    let repaired = 0;
    for (const row of rows) {
      const values = [row.payment_provider, row.account_name, row.account_number].map(normalize);
      // Only clear accounts where every stored field is obviously a navigation
      // button label. This targets the historical wizard bug without touching
      // any legitimate seller account data.
      if (!values.every((value) => navigationLabels.has(value))) continue;
      this.db.prepare(`UPDATE sellers SET payment_provider='',account_name='',account_number='' WHERE id=?`).run(row.id);
      this.log(null, 'seller.account_auto_repaired', 'seller', String(row.id), { reason: 'menu_labels_saved_as_account_fields' });
      repaired += 1;
    }
    return repaired;
  }

  ensureLegacyPaymentAccount(adminId = null) {
    const existing = this.db.prepare('SELECT COUNT(*) AS c FROM payment_accounts').get().c;
    if (existing > 0) return this.getDefaultPaymentAccount();
    const provider = String(this.getSetting('payment_provider') || '').trim();
    const accountName = String(this.getSetting('payment_account_name') || '').trim();
    const accountNumber = String(this.getSetting('payment_account_number') || '').trim();
    if (!provider || !accountName || !accountNumber) return null;
    const now = nowIso();
    this.db.prepare(`INSERT INTO payment_accounts(provider,account_name,account_number,is_active,is_default,created_at,updated_at,created_by,updated_by)
      VALUES(?,?,?,1,1,?,?,?,?)`).run(provider, accountName, accountNumber, now, now, adminId, adminId);
    return this.getDefaultPaymentAccount();
  }

  listPaymentAccounts({ activeOnly = false } = {}) {
    return this.db.prepare(`SELECT * FROM payment_accounts ${activeOnly ? 'WHERE is_active=1' : ''} ORDER BY is_default DESC,is_active DESC,id ASC`).all();
  }

  getPaymentAccount(id) {
    return this.db.prepare('SELECT * FROM payment_accounts WHERE id=?').get(Number(id)) ?? null;
  }

  getDefaultPaymentAccount() {
    return this.db.prepare(`SELECT * FROM payment_accounts WHERE is_active=1 ORDER BY is_default DESC,id ASC LIMIT 1`).get() ?? null;
  }

  validatePaymentAccountFields({ provider, accountName, accountNumber }) {
    const clean = {
      provider: String(provider || '').trim(),
      accountName: String(accountName || '').trim(),
      accountNumber: String(accountNumber || '').trim()
    };
    if (clean.provider.length < 2 || clean.provider.length > 30) throw new Error('Payment provider must be 2–30 characters.');
    if (clean.accountName.length < 2 || clean.accountName.length > 80) throw new Error('Account holder name must be 2–80 characters.');
    if (clean.accountNumber.length < 4 || clean.accountNumber.length > 50) throw new Error('Account number must be 4–50 characters.');
    return clean;
  }

  addPaymentAccount(fields, adminId, { makeDefault = false } = {}) {
    const clean = this.validatePaymentAccountFields(fields);
    const duplicate = this.db.prepare(`SELECT id FROM payment_accounts WHERE lower(provider)=lower(?) AND account_number=?`).get(clean.provider, clean.accountNumber);
    if (duplicate) throw new Error('That transfer account already exists.');
    const hasActive = Boolean(this.db.prepare('SELECT 1 FROM payment_accounts WHERE is_active=1 LIMIT 1').get());
    const shouldDefault = Boolean(makeDefault || !hasActive);
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (shouldDefault) this.db.prepare('UPDATE payment_accounts SET is_default=0,updated_at=?,updated_by=?').run(now, adminId ?? null);
      const result = this.db.prepare(`INSERT INTO payment_accounts(provider,account_name,account_number,is_active,is_default,created_at,updated_at,created_by,updated_by)
        VALUES(?,?,?,1,?,?,?,?,?)`).run(clean.provider, clean.accountName, clean.accountNumber, shouldDefault ? 1 : 0, now, now, adminId ?? null, adminId ?? null);
      const account = this.getPaymentAccount(Number(result.lastInsertRowid));
      if (shouldDefault) this.syncLegacyPaymentSettings(account, adminId);
      this.db.exec('COMMIT');
      this.log(adminId, 'payment_account.added', 'payment_account', String(account.id), { provider: account.provider, isDefault: Boolean(account.is_default) });
      return account;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updatePaymentAccount(id, fields, adminId) {
    const account = this.getPaymentAccount(id);
    if (!account) throw new Error('Transfer account not found.');
    const clean = this.validatePaymentAccountFields(fields);
    const duplicate = this.db.prepare(`SELECT id FROM payment_accounts WHERE lower(provider)=lower(?) AND account_number=? AND id<>?`).get(clean.provider, clean.accountNumber, account.id);
    if (duplicate) throw new Error('That transfer account already exists.');
    this.db.prepare(`UPDATE payment_accounts SET provider=?,account_name=?,account_number=?,updated_at=?,updated_by=? WHERE id=?`)
      .run(clean.provider, clean.accountName, clean.accountNumber, nowIso(), adminId ?? null, account.id);
    const updated = this.getPaymentAccount(account.id);
    if (updated.is_default) this.syncLegacyPaymentSettings(updated, adminId);
    this.log(adminId, 'payment_account.updated', 'payment_account', String(account.id), { provider: updated.provider });
    return updated;
  }

  setDefaultPaymentAccount(id, adminId) {
    const account = this.getPaymentAccount(id);
    if (!account) throw new Error('Transfer account not found.');
    if (!account.is_active) throw new Error('Enable this account before making it the default.');
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE payment_accounts SET is_default=0,updated_at=?,updated_by=? WHERE is_default=1').run(now, adminId ?? null);
      this.db.prepare('UPDATE payment_accounts SET is_default=1,updated_at=?,updated_by=? WHERE id=?').run(now, adminId ?? null, account.id);
      const updated = this.getPaymentAccount(account.id);
      this.syncLegacyPaymentSettings(updated, adminId);
      this.db.exec('COMMIT');
      this.log(adminId, 'payment_account.default_changed', 'payment_account', String(account.id));
      return updated;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  setPaymentAccountActive(id, active, adminId) {
    const account = this.getPaymentAccount(id);
    if (!account) throw new Error('Transfer account not found.');
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE payment_accounts SET is_active=?,is_default=CASE WHEN ?=0 THEN 0 ELSE is_default END,updated_at=?,updated_by=? WHERE id=?')
        .run(active ? 1 : 0, active ? 1 : 0, now, adminId ?? null, account.id);
      let defaultAccount = this.getDefaultPaymentAccount();
      if (defaultAccount && !defaultAccount.is_default) {
        this.db.prepare('UPDATE payment_accounts SET is_default=1,updated_at=?,updated_by=? WHERE id=?').run(now, adminId ?? null, defaultAccount.id);
        defaultAccount = this.getPaymentAccount(defaultAccount.id);
      }
      this.syncLegacyPaymentSettings(defaultAccount, adminId);
      this.db.exec('COMMIT');
      const updated = this.getPaymentAccount(account.id);
      this.log(adminId, active ? 'payment_account.enabled' : 'payment_account.disabled', 'payment_account', String(account.id));
      return updated;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  deletePaymentAccount(id, adminId) {
    const account = this.getPaymentAccount(id);
    if (!account) throw new Error('Transfer account not found.');
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM payment_accounts WHERE id=?').run(account.id);
      let defaultAccount = this.getDefaultPaymentAccount();
      if (defaultAccount && !defaultAccount.is_default) {
        this.db.prepare('UPDATE payment_accounts SET is_default=1,updated_at=?,updated_by=? WHERE id=?').run(now, adminId ?? null, defaultAccount.id);
        defaultAccount = this.getPaymentAccount(defaultAccount.id);
      }
      if (account.is_default || !defaultAccount) this.syncLegacyPaymentSettings(defaultAccount, adminId);
      this.db.exec('COMMIT');
      this.log(adminId, 'payment_account.deleted', 'payment_account', String(account.id), { provider: account.provider });
      return account;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateDefaultPaymentAccount(fields, adminId) {
    const current = this.getDefaultPaymentAccount();
    if (!current) return this.addPaymentAccount(fields, adminId, { makeDefault: true });
    return this.updatePaymentAccount(current.id, fields, adminId);
  }

  syncLegacyPaymentSettings(account, adminId = null) {
    const now = nowIso();
    const values = account
      ? [['payment_provider', account.provider], ['payment_account_name', account.account_name], ['payment_account_number', account.account_number]]
      : [['payment_provider', ''], ['payment_account_name', ''], ['payment_account_number', '']];
    const stmt = this.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by) VALUES(?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by`);
    for (const [key, value] of values) stmt.run(key, value, now, adminId ?? null);
  }

  assignPaymentAccountToPurchase(purchaseId, accountId, actorId = null) {
    this.releaseExpiredReservations();
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) throw new Error('Purchase not found.');
    if (!['awaiting_proof', 'seller_review'].includes(purchase.status)) throw new Error('This purchase can no longer change payment account.');
    if (purchase.payment_target !== 'finote') throw new Error('This purchase uses the seller payment account.');
    const account = this.getPaymentAccount(accountId);
    if (!account || !account.is_active) throw new Error('That transfer account is not available.');
    this.db.prepare(`UPDATE purchases SET payment_account_id=?,payment_provider=?,payment_account_name=?,payment_account_number=? WHERE id=?`)
      .run(account.id, account.provider, account.account_name, account.account_number, purchase.id);
    this.log(actorId, 'purchase.payment_account_selected', 'purchase', purchase.id, { paymentAccountId: account.id, provider: account.provider });
    return this.getPurchase(purchase.id);
  }

  getSetting(key) {
    return this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? '';
  }

  setSetting(key, value, adminId) {
    if (key === 'sales_open' && String(value) === 'true' &&
        this.db.prepare('SELECT 1 FROM draw_runs LIMIT 1').get()) {
      throw new Error('Sales cannot reopen after a draw has started.');
    }
    this.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by) VALUES(?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
      .run(key, String(value), nowIso(), adminId ?? null);
    this.log(adminId, 'setting.updated', 'setting', key, { value: key.includes('account_number') ? '***' : String(value) });
    if (['payment_provider', 'payment_account_name', 'payment_account_number'].includes(key)) this.ensureLegacyPaymentAccount(adminId);
  }

  salesOpen() { return this.getSetting('sales_open') === 'true'; }

  reconcileReservationLocksInCurrentTransaction(now = nowIso()) {
    // A paid purchase must never remain as a temporary reservation.
    this.db.prepare(`UPDATE ticket_numbers
      SET status='sold', reserved_until=NULL,
          sold_at=COALESCE(sold_at,(SELECT paid_at FROM purchases p WHERE p.id=ticket_numbers.purchase_id))
      WHERE status='reserved' AND purchase_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM purchases p WHERE p.id=ticket_numbers.purchase_id AND p.status='paid')`).run();

    // Release orphaned locks and locks belonging to terminal unpaid purchases.
    this.db.prepare(`UPDATE ticket_numbers
      SET status='available',purchase_id=NULL,reserved_until=NULL,buyer_telegram_id=NULL,seller_id=NULL,sold_at=NULL
      WHERE status='reserved' AND (
        purchase_id IS NULL OR
        NOT EXISTS (SELECT 1 FROM purchases p WHERE p.id=ticket_numbers.purchase_id) OR
        EXISTS (SELECT 1 FROM purchases p WHERE p.id=ticket_numbers.purchase_id AND p.status IN ('expired','rejected','cancelled'))
      )`).run();

    // Payment evidence or a seller's "Buyer paid" claim protects the number until an admin resolves it.
    const expired = this.db.prepare(`SELECT id FROM purchases
      WHERE status IN ('reserved','awaiting_proof','verification_pending','seller_review','manual_review')
        AND submitted_at IS NULL
        AND reserved_until < ?`).all(now);
    for (const row of expired) {
      this.db.prepare(`UPDATE ticket_numbers SET status='available',purchase_id=NULL,reserved_until=NULL,buyer_telegram_id=NULL,seller_id=NULL,sold_at=NULL WHERE purchase_id=? AND status='reserved'`).run(row.id);
      this.db.prepare(`UPDATE purchases SET status='expired', note=TRIM(COALESCE(note,'') || ' [auto-expired unpaid reservation]') WHERE id=?`).run(row.id);
    }
    return expired.length;
  }

  releaseExpiredReservations() {
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const released = this.reconcileReservationLocksInCurrentTransaction(now);
      this.db.exec('COMMIT');
      return released;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  availability() {
    this.releaseExpiredReservations();
    const out = { 200: [], 100: [], 50: [] };
    const rows = this.db.prepare(`SELECT pool,number FROM ticket_numbers WHERE status<>'available' ORDER BY pool,number`).all();
    for (const row of rows) out[row.pool].push(row.number);
    return out;
  }

  createWebSession(telegramId, sellerId = null, ttlMinutes = 60) {
    const token = randomToken(18);
    const now = nowIso();
    this.db.prepare('INSERT INTO web_sessions(token,telegram_id,seller_id,expires_at,created_at) VALUES(?,?,?,?,?)')
      .run(token, telegramId, sellerId, addMinutesIso(ttlMinutes), now);
    return token;
  }

  getUsableWebSession(token, telegramId) {
    const row = this.db.prepare('SELECT * FROM web_sessions WHERE token=?').get(token);
    if (!row || row.telegram_id !== telegramId || row.used_at || row.expires_at < nowIso()) return null;
    return row;
  }

  consumeWebSession(token, telegramId) {
    const row = this.getUsableWebSession(token, telegramId);
    if (!row) return null;
    this.db.prepare('UPDATE web_sessions SET used_at=? WHERE token=? AND used_at IS NULL').run(nowIso(), token);
    return row;
  }

  reservePurchase({ telegramId, packageType, selectedNumbers, sellerId = null }) {
    if (!this.salesOpen()) throw new Error('Sales are currently closed.');
    const pools = packagePools(packageType);
    const amount = amountForPackage(packageType);
    if (!pools.length || !amount) throw new Error('Invalid ticket package.');
    const user = this.getUser(telegramId);
    if (!user || user.registration_state !== 'complete' || !user.full_name || !user.phone) throw new Error('Complete registration first.');
    const normalized = {};
    for (const pool of pools) {
      const n = Number(selectedNumbers?.[String(pool)] ?? selectedNumbers?.[pool]);
      if (!Number.isInteger(n) || n < 1 || n > 200) throw new Error(`Choose a valid ${pool} ETB number.`);
      normalized[pool] = n;
    }
    const seller = sellerId ? this.db.prepare(`SELECT * FROM sellers WHERE id=? AND status='approved'`).get(sellerId) : null;
    if (sellerId && !seller) throw new Error('This seller is not available.');

    const id = cryptoRandomId();
    const now = nowIso();
    const reservedUntil = addMinutesIso(this.reservationMinutes);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.releaseExpiredReservationsInCurrentTransaction(now);
      for (const pool of pools) {
        const row = this.db.prepare('SELECT status FROM ticket_numbers WHERE pool=? AND number=?').get(pool, normalized[pool]);
        if (!row || row.status !== 'available') throw new Error(`#${formatNumber(normalized[pool])} in the ${pool} ETB draw was just taken.`);
      }
      this.db.prepare(`INSERT INTO purchases(id,buyer_telegram_id,buyer_name,buyer_phone,package_type,amount_etb,seller_id,source,status,reserved_until,created_at,linked_telegram_id,payment_target)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          id, telegramId, user.full_name, user.phone, packageType, amount, null,
          'direct', 'awaiting_proof', reservedUntil, now, telegramId, 'finote'
        );
      for (const pool of pools) {
        const n = normalized[pool];
        this.db.prepare('INSERT INTO purchase_numbers(purchase_id,pool,number) VALUES(?,?,?)').run(id, pool, n);
        this.db.prepare(`UPDATE ticket_numbers SET status='reserved',purchase_id=?,reserved_until=?,buyer_telegram_id=?,seller_id=? WHERE pool=? AND number=?`)
          .run(id, reservedUntil, telegramId, null, pool, n);
      }
      this.db.exec('COMMIT');
      this.log(telegramId, 'purchase.reserved', 'purchase', id, { packageType, selectedNumbers: normalized, sellerId: null });
      return this.getPurchase(id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  reserveSellerSale({ sellerTelegramId, buyerName, buyerPhone, packageType, selectedNumbers, paymentTarget = 'finote' }) {
    if (!this.salesOpen()) throw new Error('Sales are currently closed.');
    const seller = this.db.prepare(`SELECT * FROM sellers WHERE telegram_id=? AND status='approved'`).get(sellerTelegramId);
    if (!seller) throw new Error('Ticket seller access is not active.');
    const cleanName = String(buyerName || '').trim().replace(/\s+/g, ' ');
    const cleanPhone = normalizePhone(buyerPhone);
    if (cleanName.length < 3 || cleanName.length > 80) throw new Error('Enter the buyer full name.');
    if (!cleanPhone) throw new Error('Enter a valid Ethiopian buyer phone number.');
    // Every seller sale belongs to FinoteBirhan. If a buyer pays cash, the seller
    // still settles that cash to FinoteBirhan; seller confirmation must not
    // falsely mark bank settlement as independently verified.
    const normalizedPaymentTarget = 'finote';

    const pools = packagePools(packageType);
    const amount = amountForPackage(packageType);
    if (!pools.length || !amount) throw new Error('Invalid ticket package.');
    const normalized = {};
    for (const pool of pools) {
      const n = Number(selectedNumbers?.[String(pool)] ?? selectedNumbers?.[pool]);
      if (!Number.isInteger(n) || n < 1 || n > 200) throw new Error(`Choose a valid ${pool} ETB number.`);
      normalized[pool] = n;
    }

    const matched = this.findRegisteredBuyer(cleanName, cleanPhone);
    const id = cryptoRandomId();
    const now = nowIso();
    const reservedUntil = addMinutesIso(this.manualReviewMinutes);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.releaseExpiredReservationsInCurrentTransaction(now);
      for (const pool of pools) {
        const row = this.db.prepare('SELECT status FROM ticket_numbers WHERE pool=? AND number=?').get(pool, normalized[pool]);
        if (!row || row.status !== 'available') throw new Error(`#${formatNumber(normalized[pool])} in the ${pool} ETB draw was just taken.`);
      }
      const provider = null;
      const accountName = null;
      const accountNumber = null;
      this.db.prepare(`INSERT INTO purchases(id,buyer_telegram_id,buyer_name,buyer_phone,package_type,amount_etb,seller_id,source,status,payment_provider,payment_account_name,payment_account_number,reserved_until,created_at,linked_telegram_id,payment_target)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          id, sellerTelegramId, cleanName, cleanPhone, packageType, amount, seller.id, 'seller', 'seller_review', provider || null, accountName || null, accountNumber || null, reservedUntil, now, matched?.telegram_id ?? null, normalizedPaymentTarget
        );
      for (const pool of pools) {
        const n = normalized[pool];
        this.db.prepare('INSERT INTO purchase_numbers(purchase_id,pool,number) VALUES(?,?,?)').run(id, pool, n);
        this.db.prepare(`UPDATE ticket_numbers SET status='reserved',purchase_id=?,reserved_until=?,buyer_telegram_id=?,seller_id=? WHERE pool=? AND number=?`)
          .run(id, reservedUntil, matched?.telegram_id ?? sellerTelegramId, seller.id, pool, n);
      }
      this.db.exec('COMMIT');
      this.log(sellerTelegramId, 'seller_sale.reserved', 'purchase', id, { buyerName: cleanName, buyerPhone: cleanPhone, packageType, selectedNumbers: normalized, requestedPaymentTarget: paymentTarget, paymentTarget: normalizedPaymentTarget });
      return this.getPurchase(id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  markSellerPaymentClaimed(purchaseId, sellerTelegramId) {
    const seller = this.db.prepare(`SELECT * FROM sellers WHERE telegram_id=? AND status='approved'`).get(sellerTelegramId);
    const purchase = this.getPurchase(purchaseId);
    if (!seller || !purchase || purchase.seller_id !== seller.id || purchase.source !== 'seller') throw new Error('Seller sale not found.');
    if (purchase.status === 'paid') return purchase;
    if (!['seller_review','awaiting_proof','manual_review'].includes(purchase.status)) throw new Error(`Sale cannot be submitted from status ${purchase.status}.`);
    const now = nowIso();
    const protectedUntil = addMinutesIso(this.manualReviewMinutes);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const locks = this.db.prepare(`SELECT status,purchase_id FROM ticket_numbers WHERE purchase_id=?`).all(purchaseId);
      if (locks.length !== purchase.numbers.length || locks.some((row) => row.status !== 'reserved' || row.purchase_id !== purchaseId)) {
        throw new Error('Reservation is no longer intact. Ask an administrator to inspect Recovery.');
      }
      this.db.prepare(`UPDATE purchases SET status='manual_review',submitted_at=COALESCE(submitted_at,?),reserved_until=?,note=TRIM(COALESCE(note,'') || ' [seller reported buyer paid]') WHERE id=?`)
        .run(now, protectedUntil, purchaseId);
      this.db.prepare(`UPDATE ticket_numbers SET reserved_until=? WHERE purchase_id=? AND status='reserved'`).run(protectedUntil, purchaseId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.log(sellerTelegramId, 'seller_sale.payment_claimed', 'purchase', purchaseId, {});
    return this.getPurchase(purchaseId);
  }

  findRegisteredBuyer(buyerName, buyerPhone) {
    const phone = normalizePhone(buyerPhone);
    if (phone) {
      const byPhone = this.db.prepare(`SELECT * FROM users WHERE registration_state='complete' AND phone=? ORDER BY updated_at DESC LIMIT 1`).get(phone);
      if (byPhone) return byPhone;
    }
    const target = normalizeNameForCompare(buyerName);
    if (!target) return null;
    const rows = this.db.prepare(`SELECT * FROM users WHERE registration_state='complete' AND full_name IS NOT NULL ORDER BY updated_at DESC`).all();
    return rows.find((row) => normalizeNameForCompare(row.full_name) === target) ?? null;
  }

  releaseExpiredReservationsInCurrentTransaction(now) {
    return this.reconcileReservationLocksInCurrentTransaction(now);
  }

  getPurchase(id) {
    const purchase = this.db.prepare('SELECT * FROM purchases WHERE id=?').get(id);
    if (!purchase) return null;
    purchase.numbers = this.db.prepare('SELECT pool,number FROM purchase_numbers WHERE purchase_id=? ORDER BY pool DESC').all(id);
    if (purchase.seller_id) purchase.seller = this.db.prepare('SELECT * FROM sellers WHERE id=?').get(purchase.seller_id) ?? null;
    return purchase;
  }

  getOpenPurchaseForUser(telegramId) {
    this.releaseExpiredReservations();
    const row = this.db.prepare(`SELECT id FROM purchases WHERE buyer_telegram_id=? AND status IN ('awaiting_proof','verification_pending','seller_review','manual_review') ORDER BY created_at DESC LIMIT 1`).get(telegramId);
    return row ? this.getPurchase(row.id) : null;
  }

  submitPaymentProof(purchaseId, { provider = null, reference = null, fileId = null } = {}) {
    const purchase = this.getPurchase(purchaseId);
    if (!purchase || !['awaiting_proof', 'manual_review'].includes(purchase.status)) throw new Error('This reservation is not awaiting payment proof.');
    const nextStatus = purchase.source === 'seller' ? 'seller_review' : 'verification_pending';
    const extended = addMinutesIso(this.manualReviewMinutes);
    try {
      this.db.prepare(`UPDATE purchases SET status=?,payment_provider=COALESCE(?,payment_provider),payment_reference=COALESCE(?,payment_reference),payment_file_id=COALESCE(?,payment_file_id),submitted_at=?,reserved_until=? WHERE id=?`)
        .run(nextStatus, provider, reference, fileId, nowIso(), extended, purchaseId);
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw new Error('That transaction reference has already been used.');
      throw error;
    }
    this.db.prepare('UPDATE ticket_numbers SET reserved_until=? WHERE purchase_id=? AND status=\'reserved\'').run(extended, purchaseId);
    this.log(purchase.buyer_telegram_id, 'payment.submitted', 'purchase', purchaseId, { hasReference: Boolean(reference), hasFile: Boolean(fileId), source: purchase.source });
    return this.getPurchase(purchaseId);
  }

  setVerificationPending(purchaseId, requestId, payload) {
    const extended = addMinutesIso(this.manualReviewMinutes);
    this.db.prepare(`UPDATE purchases SET status='verification_pending',verify_request_id=?,verification_payload=?,reserved_until=? WHERE id=?`)
      .run(requestId ?? null, JSON.stringify(payload ?? {}), extended, purchaseId);
    this.db.prepare('UPDATE ticket_numbers SET reserved_until=? WHERE purchase_id=? AND status=\'reserved\'').run(extended, purchaseId);
  }

  markManualReview(purchaseId, note, payload = null) {
    const extended = addMinutesIso(this.manualReviewMinutes);
    this.db.prepare(`UPDATE purchases SET status='manual_review',note=?,verification_payload=COALESCE(?,verification_payload),reserved_until=? WHERE id=?`)
      .run(note || 'Manual review required', payload ? JSON.stringify(payload) : null, extended, purchaseId);
    this.db.prepare('UPDATE ticket_numbers SET reserved_until=? WHERE purchase_id=? AND status=\'reserved\'').run(extended, purchaseId);
    return this.getPurchase(purchaseId);
  }

  confirmSellerSale(purchaseId, sellerTelegramId) {
    const seller = this.db.prepare(`SELECT * FROM sellers WHERE telegram_id=? AND status='approved'`).get(sellerTelegramId);
    const purchase = this.getPurchase(purchaseId);
    if (!seller || !purchase || purchase.seller_id !== seller.id || purchase.source !== 'seller') {
      throw new Error('Seller sale not found or access denied.');
    }
    if (purchase.status === 'paid') return purchase;
    const confirmed = this.confirmPurchase(purchaseId, sellerTelegramId, {
      sellerAttested: true,
      receiptMethod: 'seller_attestation',
      note: 'Seller attested buyer paid. Bank settlement is not independently verified.'
    });
    this.log(sellerTelegramId, 'seller_sale.confirmed_by_seller', 'purchase', purchaseId, {});
    return confirmed;
  }

  confirmPurchase(purchaseId, reviewerId, { verificationPayload = null, note = null, receiptVerified = false, receiptMethod = null, sellerAttested = false } = {}) {
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) throw new Error('Purchase not found.');
    if (purchase.status === 'paid') return purchase;
    if (!['verification_pending', 'seller_review', 'manual_review', 'awaiting_proof'].includes(purchase.status)) throw new Error(`Purchase cannot be confirmed from status ${purchase.status}.`);
    if (purchase.source === 'seller' && !this.isAdmin(reviewerId)) {
      const seller = sellerAttested && this.db.prepare(`SELECT id FROM sellers WHERE telegram_id=? AND status='approved'`).get(reviewerId);
      if (!seller || seller.id !== purchase.seller_id) {
        throw new Error('Seller-originated sales require FinoteBirhan admin payment approval unless confirmed by the assigned approved seller.');
      }
    }
    const now = nowIso();
    const receiptConfirmed = receiptVerified === true || this.isAdmin(reviewerId);
    const resolvedReceiptMethod = receiptMethod || (this.isAdmin(reviewerId) ? 'admin_approval' : (receiptVerified ? 'system_verification' : null));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const locks = this.db.prepare('SELECT pool,number,status,purchase_id FROM ticket_numbers WHERE purchase_id=?').all(purchaseId);
      if (locks.length !== purchase.numbers.length || locks.some((r) => r.status !== 'reserved' || r.purchase_id !== purchaseId)) {
        throw new Error('Reservation is no longer intact. Admin intervention is required.');
      }
      this.db.prepare(`UPDATE purchases SET status='paid',paid_at=?,reviewed_by=?,verification_payload=COALESCE(?,verification_payload),note=COALESCE(?,note) WHERE id=?`)
        .run(now, reviewerId ?? null, verificationPayload ? JSON.stringify(verificationPayload) : null, note, purchaseId);
      if (receiptConfirmed) {
        this.db.prepare(`UPDATE purchases SET receipt_status='confirmed',receipt_verified_at=?,receipt_verified_by=?,receipt_verification_method=? WHERE id=?`)
          .run(now, reviewerId ?? null, resolvedReceiptMethod, purchaseId);
      }
      this.db.prepare(`UPDATE ticket_numbers SET status='sold',reserved_until=NULL,sold_at=? WHERE purchase_id=?`).run(now, purchaseId);
      const insertTicket = this.db.prepare(`INSERT INTO tickets(id,purchase_id,pool,number,owner_telegram_id,owner_name,owner_phone,seller_id,issued_at,linked_telegram_id) VALUES(?,?,?,?,?,?,?,?,?,?)`);
      for (const num of purchase.numbers) {
        const ticketId = makeTicketId(num.pool, num.number);
        const ownerTelegramId = purchase.linked_telegram_id ?? purchase.buyer_telegram_id;
        insertTicket.run(ticketId, purchaseId, num.pool, num.number, ownerTelegramId, purchase.buyer_name, purchase.buyer_phone, purchase.seller_id ?? null, now, purchase.linked_telegram_id ?? null);
      }
      this.db.exec('COMMIT');
      this.log(reviewerId ?? purchase.buyer_telegram_id, 'purchase.confirmed', 'purchase', purchaseId, { source: purchase.source });
      return this.getPurchase(purchaseId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }


  cancelPurchase(purchaseId, reviewerId = null, note = 'Cancelled by user') {
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) throw new Error('Purchase not found.');
    if (['paid', 'rejected', 'expired', 'cancelled'].includes(purchase.status)) return purchase;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE ticket_numbers SET status='available',purchase_id=NULL,reserved_until=NULL,buyer_telegram_id=NULL,seller_id=NULL WHERE purchase_id=? AND status='reserved'`).run(purchaseId);
      this.db.prepare(`UPDATE purchases SET status='cancelled',reviewed_by=?,note=?,reserved_until=? WHERE id=?`).run(reviewerId ?? null, note, nowIso(), purchaseId);
      this.db.exec('COMMIT');
      this.log(reviewerId ?? purchase.buyer_telegram_id, 'purchase.cancelled', 'purchase', purchaseId, { note });
      return this.getPurchase(purchaseId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  cancelLatestOpenPurchaseForUser(telegramId, note = 'Cancelled by user') {
    this.releaseExpiredReservations();
    const row = this.db.prepare(`SELECT id FROM purchases WHERE buyer_telegram_id=? AND status IN ('reserved','awaiting_proof','verification_pending','seller_review','manual_review') ORDER BY created_at DESC LIMIT 1`).get(telegramId);
    return row ? this.cancelPurchase(row.id, telegramId, note) : null;
  }

  rejectPurchase(purchaseId, reviewerId, note = 'Payment not confirmed') {
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) throw new Error('Purchase not found.');
    if (['paid', 'rejected', 'expired', 'cancelled'].includes(purchase.status)) return purchase;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE ticket_numbers SET status='available',purchase_id=NULL,reserved_until=NULL,buyer_telegram_id=NULL,seller_id=NULL WHERE purchase_id=? AND status='reserved'`).run(purchaseId);
      this.db.prepare(`UPDATE purchases SET status='rejected',reviewed_by=?,note=? WHERE id=?`).run(reviewerId ?? null, note, purchaseId);
      this.db.exec('COMMIT');
      this.log(reviewerId, 'purchase.rejected', 'purchase', purchaseId, { note });
      return this.getPurchase(purchaseId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  ticketsForUser(telegramId) {
    return this.db.prepare(`SELECT t.* FROM tickets t JOIN purchases p ON p.id=t.purchase_id
      WHERE (p.source='direct' AND t.owner_telegram_id=?) OR t.linked_telegram_id=?
      ORDER BY t.issued_at DESC`).all(telegramId, telegramId);
  }

  linkSellerTicketsForUser(telegramId) {
    const user = this.getUser(telegramId);
    if (!user || user.registration_state !== 'complete' || !user.full_name || !user.phone) return [];
    const rows = this.db.prepare(`SELECT * FROM purchases WHERE source='seller' AND status='paid' AND linked_telegram_id IS NULL ORDER BY paid_at ASC`).all();
    const targetPhone = normalizePhone(user.phone);
    const targetName = normalizeNameForCompare(user.full_name);
    const linked = [];
    for (const row of rows) {
      const phoneMatch = targetPhone && normalizePhone(row.buyer_phone) === targetPhone;
      const nameMatch = targetName && normalizeNameForCompare(row.buyer_name) === targetName;
      if (!phoneMatch && !nameMatch) continue;
      this.db.prepare(`UPDATE purchases SET linked_telegram_id=? WHERE id=? AND linked_telegram_id IS NULL`).run(telegramId, row.id);
      this.db.prepare(`UPDATE tickets SET linked_telegram_id=?,owner_telegram_id=? WHERE purchase_id=?`).run(telegramId, telegramId, row.id);
      linked.push(row.id);
      this.log(telegramId, 'seller_sale.linked_to_buyer', 'purchase', row.id, { matchedBy: phoneMatch ? 'phone' : 'name' });
    }
    return linked;
  }

  winnerForPurchase(purchaseId) {
    return this.db.prepare(`SELECT * FROM winners WHERE purchase_id=? AND published_at IS NOT NULL LIMIT 1`).get(purchaseId) ?? null;
  }

  ticketsForPurchase(purchaseId) {
    return this.db.prepare('SELECT * FROM tickets WHERE purchase_id=? ORDER BY pool DESC').all(purchaseId);
  }

  pendingReviews(limit = 20) {
    return this.db.prepare(`SELECT * FROM purchases WHERE status='manual_review' ORDER BY submitted_at ASC LIMIT ?`).all(limit).map((p) => this.getPurchase(p.id));
  }

  recoveryQueue(limit = 30, expiredHours = 24 * 7) {
    this.releaseExpiredReservations();
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
    const cutoff = new Date(Date.now() - Math.max(1, Number(expiredHours) || 24 * 7) * 60 * 60 * 1000).toISOString();
    const openStates = ['reserved', 'awaiting_proof', 'verification_pending', 'seller_review', 'manual_review'];
    const placeholders = openStates.map(() => '?').join(',');
    const rank = { manual_review: 0, verification_pending: 1, seller_review: 2, awaiting_proof: 3, reserved: 4, expired: 5 };
    const rows = this.db.prepare(`SELECT id,status,created_at,submitted_at,reserved_until FROM purchases
      WHERE status IN (${placeholders}) OR (status='expired' AND reserved_until>=?)
      ORDER BY COALESCE(submitted_at,created_at) ASC`).all(...openStates, cutoff);
    return rows
      .sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || String(a.submitted_at || a.created_at).localeCompare(String(b.submitted_at || b.created_at)))
      .slice(0, safeLimit)
      .map((row) => this.getPurchase(row.id));
  }

  recoveryStats(expiredHours = 24 * 7) {
    const queue = this.recoveryQueue(100, expiredHours);
    const counts = {};
    for (const purchase of queue) counts[purchase.status] = (counts[purchase.status] || 0) + 1;
    return {
      attention: queue.length,
      recentExpired: counts.expired || 0,
      counts
    };
  }

  assessRecoveryPurchase(purchaseId) {
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) return null;
    const numberStates = (purchase.numbers || []).map((num) => this.db.prepare(
      'SELECT pool,number,status,purchase_id,reserved_until FROM ticket_numbers WHERE pool=? AND number=?'
    ).get(num.pool, num.number) || { pool: num.pool, number: num.number, status: 'missing', purchase_id: null, reserved_until: null });
    const intact = numberStates.length === (purchase.numbers || []).length
      && numberStates.every((row) => row.status === 'reserved' && row.purchase_id === purchase.id);
    const availableForRestore = numberStates.length === (purchase.numbers || []).length
      && numberStates.every((row) => row.status === 'available' && !row.purchase_id);
    const conflicts = numberStates
      .filter((row) => row.status !== 'available' || row.purchase_id)
      .map((row) => `${row.pool} ETB #${String(row.number).padStart(3, '0')} → ${row.status}${row.purchase_id ? ` (${row.purchase_id})` : ''}`);
    const hasEvidence = Boolean(purchase.payment_reference || purchase.payment_file_id || purchase.source === 'seller');
    return { purchase, numberStates, intact, availableForRestore, conflicts, hasEvidence };
  }

  recoverExpiredPurchase(purchaseId, reviewerId, { note = 'Recovered and approved by administrator.' } = {}) {
    if (!this.isAdmin(reviewerId)) throw new Error('Admin access required for expired-payment recovery.');
    this.releaseExpiredReservations();
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) throw new Error('Purchase not found.');
    if (purchase.status !== 'expired') throw new Error(`Purchase is ${purchase.status}, not expired.`);
    if (purchase.source === 'direct' && !purchase.payment_reference && !purchase.payment_file_id) {
      throw new Error('Expired direct purchase has no stored payment evidence. Ask the buyer for a transaction reference before approval.');
    }
    const assessment = this.assessRecoveryPurchase(purchaseId);
    if (!assessment?.availableForRestore) {
      throw new Error(`Cannot recover: original ticket number${purchase.numbers.length === 1 ? '' : 's'} ${purchase.numbers.length === 1 ? 'is' : 'are'} no longer available.${assessment?.conflicts?.length ? ` ${assessment.conflicts.join('; ')}` : ''}`);
    }

    const restoredUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const fresh = this.db.prepare('SELECT status FROM purchases WHERE id=?').get(purchaseId);
      if (!fresh || fresh.status !== 'expired') throw new Error('Purchase status changed. Refresh Recovery and try again.');
      for (const num of purchase.numbers) {
        const row = this.db.prepare('SELECT status,purchase_id FROM ticket_numbers WHERE pool=? AND number=?').get(num.pool, num.number);
        if (!row || row.status !== 'available' || row.purchase_id) {
          throw new Error(`${num.pool} ETB #${String(num.number).padStart(3, '0')} is no longer available.`);
        }
        this.db.prepare(`UPDATE ticket_numbers SET status='reserved',purchase_id=?,reserved_until=?,buyer_telegram_id=?,seller_id=? WHERE pool=? AND number=?`)
          .run(purchase.id, restoredUntil, purchase.linked_telegram_id ?? purchase.buyer_telegram_id, purchase.seller_id ?? null, num.pool, num.number);
      }
      this.db.prepare(`UPDATE purchases SET status='manual_review',reserved_until=?,reviewed_by=?,note=TRIM(COALESCE(note,'') || ' [recovery lock restored]') WHERE id=?`)
        .run(restoredUntil, reviewerId, purchaseId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    try {
      const paid = this.confirmPurchase(purchaseId, reviewerId, { note });
      this.log(reviewerId, 'purchase.recovered_after_expiry', 'purchase', purchaseId, { originalStatus: 'expired' });
      return paid;
    } catch (error) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare(`UPDATE ticket_numbers SET status='available',purchase_id=NULL,reserved_until=NULL,buyer_telegram_id=NULL,seller_id=NULL WHERE purchase_id=? AND status='reserved'`).run(purchaseId);
        this.db.prepare(`UPDATE purchases SET status='expired',reserved_until=?,note=TRIM(COALESCE(note,'') || ' [recovery confirmation failed]') WHERE id=?`).run(nowIso(), purchaseId);
        this.db.exec('COMMIT');
      } catch {
        try { this.db.exec('ROLLBACK'); } catch {}
      }
      throw error;
    }
  }

  resolveRecoveryPurchaseAsUnpaid(purchaseId, reviewerId, note = 'Resolved as unpaid by administrator.') {
    if (!this.isAdmin(reviewerId)) throw new Error('Admin access required.');
    this.releaseExpiredReservations();
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) throw new Error('Purchase not found.');
    if (purchase.status !== 'expired') return this.rejectPurchase(purchaseId, reviewerId, note);
    this.db.prepare(`UPDATE purchases SET status='rejected',reviewed_by=?,note=?,reserved_until=? WHERE id=?`)
      .run(reviewerId, note, nowIso(), purchaseId);
    this.log(reviewerId, 'purchase.recovery_rejected', 'purchase', purchaseId, { previousStatus: 'expired' });
    return this.getPurchase(purchaseId);
  }

  sellerPendingReviews(sellerId, limit = 20) {
    return this.db.prepare(`SELECT id FROM purchases WHERE seller_id=? AND status='seller_review' ORDER BY submitted_at ASC LIMIT ?`).all(sellerId, limit).map((p) => this.getPurchase(p.id));
  }

  forceClearOperationalData(adminId) {
    if (!this.isAdmin(adminId)) throw new Error('Admin access required.');

    this.releaseExpiredReservations();
    const before = {
      users: this.db.prepare(`SELECT COUNT(*) AS c FROM users WHERE registration_state='complete'`).get().c,
      sellers: this.db.prepare(`SELECT COUNT(*) AS c FROM sellers`).get().c,
      purchases: this.db.prepare(`SELECT COUNT(*) AS c FROM purchases`).get().c,
      tickets: this.db.prepare(`SELECT COUNT(*) AS c FROM tickets`).get().c,
      winners: this.getWinners({ publishedOnly: false }).length
    };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        DELETE FROM winners;
        DELETE FROM draw_number_attempts;
        DELETE FROM draw_runs;
        DELETE FROM tickets;
        DELETE FROM purchase_numbers;
        DELETE FROM purchases;
        DELETE FROM web_sessions;
        DELETE FROM user_state;
        DELETE FROM seller_invites;
        DELETE FROM sellers;
        UPDATE users SET active_seller_id=NULL;
        DELETE FROM users WHERE telegram_id NOT IN (SELECT telegram_id FROM admins);
        UPDATE ticket_numbers
          SET status='available',purchase_id=NULL,reserved_until=NULL,buyer_telegram_id=NULL,seller_id=NULL,sold_at=NULL;
        DELETE FROM audit_logs;
        DELETE FROM sqlite_sequence WHERE name IN ('sellers','audit_logs');
      `);
      const now = nowIso();
      this.db.prepare(`UPDATE settings SET value='true',updated_at=?,updated_by=? WHERE key='sales_open'`).run(now, adminId);
      this.db.prepare(`UPDATE settings SET value='false',updated_at=?,updated_by=? WHERE key='winners_published'`).run(now, adminId);
      this.db.prepare(`UPDATE settings SET value='',updated_at=?,updated_by=? WHERE key='draw_at'`).run(now, adminId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    this.log(adminId, 'admin.force_clear', 'system', 'all_operational_data', before);
    return before;
  }

  setReceiptReconciliation(purchaseId, adminId, receiptStatus) {
    if (!this.isAdmin(adminId)) throw new Error('Admin access required.');
    if (!['confirmed','not_received','unreconciled'].includes(receiptStatus)) throw new Error('Invalid receipt status.');
    const purchase = this.getPurchase(purchaseId);
    if (!purchase) throw new Error('Purchase not found.');
    if (purchase.status !== 'paid') throw new Error('Only paid/sold purchases can be reconciled.');
    const now = nowIso();
    if (receiptStatus === 'confirmed') {
      this.db.prepare(`UPDATE purchases SET receipt_status='confirmed',receipt_verified_at=?,receipt_verified_by=?,receipt_verification_method='admin_reconciliation' WHERE id=?`)
        .run(now, adminId, purchaseId);
    } else {
      this.db.prepare(`UPDATE purchases SET receipt_status=?,receipt_verified_at=NULL,receipt_verified_by=?,receipt_verification_method='admin_reconciliation' WHERE id=?`)
        .run(receiptStatus, adminId, purchaseId);
    }
    this.log(adminId, 'purchase.receipt_reconciled', 'purchase', purchaseId, { receiptStatus });
    return this.getPurchase(purchaseId);
  }

  unreconciledPaidPurchases(limit = 12) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 12));
    return this.db.prepare(`SELECT p.*, GROUP_CONCAT(pn.pool || ':' || printf('%03d',pn.number), ' · ') AS numbers,
      s.display_name AS seller_name
      FROM purchases p
      LEFT JOIN purchase_numbers pn ON pn.purchase_id=p.id
      LEFT JOIN sellers s ON s.id=p.seller_id
      WHERE p.status='paid' AND COALESCE(p.receipt_status,'unreconciled')='unreconciled'
      GROUP BY p.id ORDER BY COALESCE(p.paid_at,p.created_at) ASC LIMIT ?`).all(safeLimit);
  }

  dashboardStats() {
    this.releaseExpiredReservations();
    const users = this.db.prepare(`SELECT COUNT(*) AS c FROM users WHERE registration_state='complete'`).get().c;
    const paid = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue FROM purchases WHERE status='paid'`).get();
    const confirmedReceipts = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue FROM purchases WHERE status='paid' AND receipt_status='confirmed'`).get();
    const unreconciledReceipts = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue FROM purchases WHERE status='paid' AND COALESCE(receipt_status,'unreconciled')='unreconciled'`).get();
    const notReceivedReceipts = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue FROM purchases WHERE status='paid' AND receipt_status='not_received'`).get();
    const direct = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue FROM purchases WHERE status='paid' AND source='direct'`).get();
    const platform = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue
      FROM purchases WHERE status='paid' AND COALESCE(payment_target,'finote')='finote'`).get();
    const seller = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue FROM purchases WHERE status='paid' AND source='seller'`).get();
    const paidPackages = this.db.prepare(`SELECT package_type, COUNT(*) AS sales, COALESCE(SUM(amount_etb),0) AS amount
      FROM purchases WHERE status='paid' GROUP BY package_type`).all();
    const sellerCash = this.db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_etb),0) AS revenue
      FROM purchases WHERE status='paid' AND source='seller' AND payment_target='seller'`).get();
    const sellerCashPackages = this.db.prepare(`SELECT package_type, COUNT(*) AS sales, COALESCE(SUM(amount_etb),0) AS amount
      FROM purchases WHERE status='paid' AND source='seller' AND payment_target='seller'
      GROUP BY package_type`).all();
    const pending = this.db.prepare(`SELECT COUNT(*) AS c FROM purchases WHERE status IN ('verification_pending','seller_review','manual_review')`).get().c;
    const sellers = this.db.prepare(`SELECT COUNT(*) AS c FROM sellers WHERE status='approved'`).get().c;
    const pools = this.db.prepare(`SELECT pool,
      SUM(CASE WHEN status='sold' THEN 1 ELSE 0 END) AS sold,
      SUM(CASE WHEN status='reserved' THEN 1 ELSE 0 END) AS reserved,
      SUM(CASE WHEN status='available' THEN 1 ELSE 0 END) AS available
      FROM ticket_numbers GROUP BY pool ORDER BY pool DESC`).all();
    return {
      users,
      paidCount: paid.c,
      grossSalesValue: paid.revenue,
      salesValue: paid.revenue,
      revenue: confirmedReceipts.revenue,
      confirmedRevenue: confirmedReceipts.revenue,
      confirmedReceiptCount: confirmedReceipts.c,
      unreconciledRevenue: unreconciledReceipts.revenue,
      unreconciledCount: unreconciledReceipts.c,
      notReceivedRevenue: notReceivedReceipts.revenue,
      notReceivedCount: notReceivedReceipts.c,
      platformRevenue: platform.revenue,
      platformPaidCount: platform.c,
      directCount: direct.c,
      directRevenue: direct.revenue,
      sellerCount: seller.c,
      sellerRevenue: seller.revenue,
      paidPackages,
      sellerCashCount: sellerCash.c,
      sellerCashRevenue: sellerCash.revenue,
      sellerCashPackages,
      pending,
      sellers,
      pools
    };
  }

  sellerStats(sellerId) {
    const seller = this.db.prepare('SELECT * FROM sellers WHERE id=?').get(sellerId);
    if (!seller) return null;
    const paid = this.db.prepare(`SELECT COUNT(*) AS c,COALESCE(SUM(amount_etb),0) AS revenue FROM purchases WHERE seller_id=? AND status='paid'`).get(sellerId);
    const pending = this.db.prepare(`SELECT COUNT(*) AS c FROM purchases WHERE seller_id=? AND status IN ('awaiting_proof','seller_review','manual_review')`).get(sellerId).c;
    const tickets = this.db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE seller_id=?`).get(sellerId).c;
    const customers = this.db.prepare(`SELECT COUNT(DISTINCT buyer_phone) AS c FROM purchases WHERE seller_id=? AND status='paid'`).get(sellerId).c;
    const sellerCash = this.db.prepare(`SELECT COUNT(*) AS c,COALESCE(SUM(amount_etb),0) AS revenue
      FROM purchases WHERE seller_id=? AND status='paid' AND payment_target='seller'`).get(sellerId);
    const finotePaid = this.db.prepare(`SELECT COUNT(*) AS c,COALESCE(SUM(amount_etb),0) AS revenue
      FROM purchases WHERE seller_id=? AND status='paid' AND COALESCE(payment_target,'finote')='finote'`).get(sellerId);
    const packages = this.db.prepare(`SELECT package_type, COUNT(*) AS sales, COALESCE(SUM(amount_etb),0) AS amount
      FROM purchases WHERE seller_id=? AND status='paid'
      GROUP BY package_type`).all(sellerId);
    return {
      seller,
      paidCount: paid.c,
      salesValue: paid.revenue,
      revenue: paid.revenue,
      sellerCashCount: sellerCash.c,
      sellerCashRevenue: sellerCash.revenue,
      finotePaidCount: finotePaid.c,
      finotePaidRevenue: finotePaid.revenue,
      packages,
      pending,
      tickets,
      customers
    };
  }


  recentSellerSales(sellerId, limit = 8) {
    return this.db.prepare(`SELECT p.*,GROUP_CONCAT(pn.pool || ':' || printf('%03d',pn.number), ' · ') AS numbers
      FROM purchases p LEFT JOIN purchase_numbers pn ON pn.purchase_id=p.id
      WHERE p.seller_id=? GROUP BY p.id ORDER BY p.created_at DESC LIMIT ?`).all(sellerId, limit);
  }

  getTicketNumberDetails(pool, number) {
    const row = this.db.prepare(`SELECT tn.*, p.status AS purchase_status,p.buyer_name,p.buyer_phone,p.amount_etb,p.source,p.payment_reference,
      s.display_name AS seller_name FROM ticket_numbers tn
      LEFT JOIN purchases p ON p.id=tn.purchase_id
      LEFT JOIN sellers s ON s.id=tn.seller_id
      WHERE tn.pool=? AND tn.number=?`).get(pool, number);
    return row ?? null;
  }

  searchUsers(query, limit = 20) {
    const q = String(query || '').trim();
    if (!q) return [];
    if (/^\d+$/.test(q)) {
      const byId = this.db.prepare('SELECT * FROM users WHERE telegram_id=?').get(Number(q));
      if (byId) return [byId];
    }
    const like = `%${q.replace(/[%_]/g, '')}%`;
    return this.db.prepare(`SELECT * FROM users WHERE full_name LIKE ? OR phone LIKE ? ORDER BY updated_at DESC LIMIT ?`).all(like, like, limit);
  }

  listAudit(limit = 20) {
    return this.db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').all(limit);
  }

  approvedSellerStats(limit = 100) {
    return this.db.prepare(`SELECT s.*,
      COUNT(DISTINCT CASE WHEN p.status='paid' THEN p.id END) AS paid_count,
      COUNT(DISTINCT CASE WHEN p.status='paid' THEN p.buyer_phone END) AS customers,
      COUNT(DISTINCT CASE WHEN p.status IN ('awaiting_proof','seller_review','manual_review','verification_pending') THEN p.id END) AS pending_count,
      COALESCE(SUM(CASE WHEN p.status='paid' THEN p.amount_etb ELSE 0 END),0) AS revenue,
      (SELECT COUNT(*) FROM tickets t WHERE t.seller_id=s.id) AS tickets_issued
      FROM sellers s LEFT JOIN purchases p ON p.seller_id=s.id
      WHERE s.status='approved' GROUP BY s.id ORDER BY revenue DESC, s.display_name LIMIT ?`).all(limit);
  }

  listUsersForBroadcast() {
    return this.db.prepare(`SELECT telegram_id FROM users WHERE registration_state='complete' ORDER BY telegram_id`).all().map((r) => r.telegram_id);
  }

  exportPurchases() {
    return this.db.prepare(`SELECT p.*, GROUP_CONCAT(pn.pool || ':' || printf('%03d',pn.number), ' | ') AS numbers,
      s.display_name AS seller_name,s.seller_code
      FROM purchases p
      LEFT JOIN purchase_numbers pn ON pn.purchase_id=p.id
      LEFT JOIN sellers s ON s.id=p.seller_id
      GROUP BY p.id ORDER BY p.created_at DESC`).all();
  }

  setUserState(telegramId, state, data = {}) {
    this.db.prepare(`INSERT INTO user_state(telegram_id,state,data_json,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(telegram_id) DO UPDATE SET state=excluded.state,data_json=excluded.data_json,updated_at=excluded.updated_at`)
      .run(telegramId, state, JSON.stringify(data), nowIso());
  }

  getUserState(telegramId) {
    const row = this.db.prepare('SELECT * FROM user_state WHERE telegram_id=?').get(telegramId);
    if (!row) return null;
    try { row.data = JSON.parse(row.data_json || '{}'); } catch { row.data = {}; }
    return row;
  }

  clearUserState(telegramId) {
    this.db.prepare('DELETE FROM user_state WHERE telegram_id=?').run(telegramId);
  }

  drawOwner(pool, number) {
    return this.db.prepare(`SELECT t.*,p.source,p.linked_telegram_id AS purchase_linked_telegram_id
      FROM tickets t JOIN purchases p ON p.id=t.purchase_id
      WHERE t.pool=? AND t.number=? AND p.status='paid'`).get(pool,number) ?? null;
  }

  drawWinners(adminId) {
    if (!this.isAdmin(adminId)) throw new Error('Admin access required.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.salesOpen()) throw new Error('Close sales before drawing numbers.');
      if (this.db.prepare('SELECT 1 FROM draw_runs LIMIT 1').get()) throw new Error('Numbers have already been drawn.');
      const snapshot = {};
      for (const pool of [200,100,50]) {
        snapshot[pool] = this.db.prepare(`SELECT n.number,t.id AS ticket_id
          FROM ticket_numbers n LEFT JOIN tickets t ON t.pool=n.pool AND t.number=n.number
          WHERE n.pool=? ORDER BY n.number`).all(pool);
        if (snapshot[pool].length !== 200) throw new Error('Incomplete ticket-number inventory.');
      }
      const snapshotJson = JSON.stringify(snapshot);
      const drawId = `DRAW-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${shortCode(5)}`;
      const hash = sha256(snapshotJson), now = nowIso();
      this.db.prepare('INSERT INTO draw_runs(id,created_by,created_at,snapshot_hash,snapshot_json) VALUES(?,?,?,?,?)').run(drawId,adminId,now,hash,snapshotJson);
      const insert = this.db.prepare('INSERT INTO draw_number_attempts(draw_id,pool,number,created_by,drawn_at) VALUES(?,?,?,?,?)');
      for (const pool of [200,100,50]) {
        const number = snapshot[pool][cryptoRandomIndex(snapshot[pool].length)].number;
        insert.run(drawId,pool,number,adminId,now);
        this.log(adminId,'draw.number_selected','draw',drawId,{pool,number,candidateCount:200});
      }
      this.log(adminId,'draw.completed','draw',drawId,{snapshotHash:hash});
      this.db.exec('COMMIT');
      return {drawId,snapshotHash:hash,winners:this.getWinners({publishedOnly:false})};
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  redrawNumber(adminId, pool, expectedNumber = null) {
    if (!this.isAdmin(adminId)) throw new Error('Admin access required.');
    if (![200,100,50].includes(pool)) throw new Error('Usage: /redraw 200, /redraw 100 or /redraw 50');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.salesOpen()) throw new Error('Close sales before drawing.');
      const current = this.db.prepare('SELECT * FROM draw_number_attempts WHERE pool=? AND superseded_at IS NULL').get(pool);
      if (!current) throw new Error('Draw the numbers first.');
      if (current.published_at || this.getSetting('winners_published') === 'true') throw new Error('Published numbers cannot be redrawn.');
      if (expectedNumber !== null && current.number !== expectedNumber) throw new Error('This button is outdated. Open Draw Control again.');
      if (this.drawOwner(pool,current.number)) throw new Error('This number has a registered ticket holder and cannot be redrawn.');
      const candidates = this.db.prepare(`SELECT number FROM ticket_numbers WHERE pool=? AND number NOT IN
        (SELECT number FROM draw_number_attempts WHERE draw_id=? AND pool=?) ORDER BY number`).all(pool,current.draw_id,pool);
      if (!candidates.length) throw new Error('All numbers in this category have already been drawn.');
      const number = candidates[cryptoRandomIndex(candidates.length)].number, now = nowIso();
      this.db.prepare('UPDATE draw_number_attempts SET superseded_at=? WHERE id=?').run(now,current.id);
      this.db.prepare('INSERT INTO draw_number_attempts(draw_id,pool,number,created_by,drawn_at) VALUES(?,?,?,?,?)').run(current.draw_id,pool,number,adminId,now);
      this.log(adminId,'draw.number_redrawn','draw',current.draw_id,{pool,previousNumber:current.number,number,candidateCount:candidates.length,reason:'no registered ticket holder'});
      this.db.exec('COMMIT');
      return this.getWinners({publishedOnly:false}).find(w=>w.pool===pool);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  publishWinners(adminId) {
    if (!this.isAdmin(adminId)) throw new Error('Admin access required.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.getSetting('winners_published') === 'true') throw new Error('Results are already published.');
      const results = this.getWinners({publishedOnly:false});
      if (results.length !== 3) throw new Error('Draw all three categories first.');
      const now = nowIso();
      const insert = this.db.prepare(`INSERT INTO winners(pool,draw_id,ticket_id,purchase_id,winner_telegram_id,winner_name,winner_phone,ticket_number,candidate_count,drawn_at,published_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
      for (const w of results) {
        if (!w.is_number_attempt) continue;
        const owner = this.drawOwner(w.pool,w.ticket_number);
        if (owner) insert.run(w.pool,w.draw_id,owner.id,owner.purchase_id,owner.linked_telegram_id ?? owner.purchase_linked_telegram_id ?? owner.owner_telegram_id,owner.owner_name,owner.owner_phone,w.ticket_number,w.candidate_count,w.drawn_at,now);
      }
      this.db.prepare('UPDATE winners SET published_at=? WHERE published_at IS NULL').run(now);
      this.db.prepare('UPDATE draw_number_attempts SET published_at=? WHERE superseded_at IS NULL AND published_at IS NULL').run(now);
      this.db.prepare('UPDATE draw_runs SET published_at=? WHERE published_at IS NULL').run(now);
      this.setSetting('winners_published','true',adminId);
      this.log(adminId,'draw.published','draw','current');
      this.db.exec('COMMIT');
      return this.getWinners({publishedOnly:true});
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  getWinners({ publishedOnly = true } = {}) {
    const legacy = this.db.prepare(`SELECT w.*,t.seller_id,t.owner_telegram_id,t.linked_telegram_id,p.linked_telegram_id AS purchase_linked_telegram_id
      FROM winners w JOIN tickets t ON t.id=w.ticket_id JOIN purchases p ON p.id=w.purchase_id
      ${publishedOnly ? 'WHERE w.published_at IS NOT NULL' : ''}`).all();
    const attempts = this.db.prepare(`SELECT a.*,(200-(SELECT COUNT(*) FROM draw_number_attempts prev
      WHERE prev.draw_id=a.draw_id AND prev.pool=a.pool AND prev.id<a.id)) AS candidate_count
      FROM draw_number_attempts a WHERE a.superseded_at IS NULL
      ${publishedOnly ? 'AND a.published_at IS NOT NULL' : ''}
      AND NOT EXISTS(SELECT 1 FROM winners w WHERE w.pool=a.pool)`).all();
    const numbered = attempts.map(a=>{
      // Published number-only results remain number-only; do not silently assign later purchases.
      const owner = a.published_at ? null : this.drawOwner(a.pool,a.number);
      return {...a,ticket_number:a.number,is_number_attempt:true,ticket_id:owner?.id ?? null,purchase_id:owner?.purchase_id ?? null,
        winner_name:owner?.owner_name ?? '',winner_phone:owner?.owner_phone ?? '',winner_telegram_id:owner?.linked_telegram_id ?? owner?.purchase_linked_telegram_id ?? owner?.owner_telegram_id ?? null};
    });
    return [...legacy,...numbered].sort((a,b)=>b.pool-a.pool);
  }

}

function cryptoRandomId() {
  return `P-${Date.now().toString(36).toUpperCase()}-${shortCode(8)}`;
}

function cryptoRandomIndex(length) {
  if (!Number.isInteger(length) || length <= 0) throw new Error('Invalid candidate length');
  return crypto.randomInt(length);
}

function makeTicketId(pool, number) {
  return `FB-${pool}-${formatNumber(number)}-${shortCode(6)}`;
}

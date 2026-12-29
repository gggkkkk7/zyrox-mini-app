const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { availableOffers, choosePrize } = require('./game-offers');
const { verifyWebAppInitData } = require('./telegram-init-data');

const ORDER_PREFIX = 'zyrox-gift:';
const PAYLOAD = /^zyrox-gift:[a-f0-9]{48}$/;
const TOPUP = /^zyrox-topup:[a-f0-9]{48}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const checked = (order, userId, payment) => order && String(order.telegram_user_id) === String(userId) &&
  order.amount === payment.total_amount && order.currency === payment.currency && payment.currency === 'XTR';

function equalSecret(actual, expected) {
  if (!expected || typeof actual !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function createGiftPayments({ db, botToken, webhookSecret, supportUsername, getAvailableGifts, telegram, readJson, sendJson, checkoutReady = () => true, gameOffers = [], topupPackages = [25, 50, 100, 250] }) {
  const support = /^@?[A-Za-z0-9_]{5,32}$/.test(supportUsername || '') ? '@' + supportUsername.replace(/^@/, '') : '';
  let schema;
  function ensureSchema() {
    if (!db) throw new Error('DATABASE_URL is not configured');
    if (!schema) schema = db.query(`
      CREATE TABLE IF NOT EXISTS zyrox_gift_orders (
        payload TEXT PRIMARY KEY,
        telegram_user_id BIGINT NOT NULL,
        gift_id TEXT NOT NULL,
        gift_name TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL CHECK (currency = 'XTR'),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','delivered','delivery_failed')),
        telegram_payment_charge_id TEXT UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        paid_at TIMESTAMPTZ,
        delivered_at TIMESTAMPTZ
      );
      ALTER TABLE zyrox_gift_orders
        ADD COLUMN IF NOT EXISTS checkout_query_id TEXT,
        ADD COLUMN IF NOT EXISTS delivery_started_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS game_offer_id TEXT,
        ADD COLUMN IF NOT EXISTS game_snapshot JSONB,
        ADD COLUMN IF NOT EXISTS wallet_request_id UUID;
      CREATE UNIQUE INDEX IF NOT EXISTS zyrox_wallet_request_unique ON zyrox_gift_orders (telegram_user_id, wallet_request_id);
      CREATE TABLE IF NOT EXISTS zyrox_wallets (
        telegram_user_id BIGINT PRIMARY KEY,
        balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0)
      );
      CREATE TABLE IF NOT EXISTS zyrox_wallet_topups (
        payload TEXT PRIMARY KEY,
        telegram_user_id BIGINT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        checkout_query_id TEXT,
        telegram_payment_charge_id TEXT UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        paid_at TIMESTAMPTZ,
        refunded_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS zyrox_payment_support (
        telegram_chat_id BIGINT NOT NULL,
        telegram_message_id BIGINT NOT NULL,
        telegram_user_id BIGINT NOT NULL,
        details TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (telegram_chat_id, telegram_message_id)
      );
    `).catch(error => { schema = null; throw error; });
    return schema;
  }

  function paymentUser(req) {
    const auth = req.headers.authorization || '';
    return auth.startsWith('tma ') ? verifyWebAppInitData(auth.slice(4), botToken) : null;
  }

  async function product(body, game) {
    const id = game ? body?.offer_id : body?.gift_id;
    if (typeof id !== 'string' || !id.length || id.length > 128)
      return { status: 400, error: 'Некоректний товар.' };
    const gifts = await getAvailableGifts();
    let giftId, name, amount, title, offer;
    if (game) {
      offer = availableOffers(gameOffers, gifts).find(item => item.id === id);
      if (!offer) return { status: 404, error: 'Цей режим або один із його подарунків зараз недоступні.' };
      if (body.offer_version !== offerVersion(offer))
        return { status: 409, error: 'Правила змінилися. Онови гру, щоб побачити нові шанси й ціну.' };
      const prize = choosePrize(offer.prizes);
      giftId = prize.gift_id;
      name = prize.name;
      amount = offer.amount;
      title = offer.title;
    } else {
      const gift = gifts.find(item => String(item.id) === id);
      if (!gift || !Number.isSafeInteger(gift.star_count) || gift.star_count < 1 || gift.remaining_count === 0)
        return { status: 404, error: 'Подарунок більше недоступний.' };
      giftId = id;
      name = gift.sticker?.emoji || 'Telegram Gift';
      amount = gift.star_count;
      title = name;
    }
    if (body.expected_amount !== undefined && body.expected_amount !== amount)
      return { status: 409, error: 'Ціна змінилася. Онови сторінку і спробуй ще раз.' };
    return { giftId, name, amount, title, offer };
  }

  async function createInvoice(res, user, body) {
    if (!checkoutReady()) return sendJson(res, 503, { error: 'Оплата поки недоступна. Спробуй пізніше.' });
    const item = await product(body, false);
    if (item.error) return sendJson(res, item.status, { error: item.error });
    await ensureSchema();
    const payload = ORDER_PREFIX + randomBytes(24).toString('hex');
    await db.query(`INSERT INTO zyrox_gift_orders
      (payload,telegram_user_id,gift_id,gift_name,amount,currency) VALUES ($1,$2,$3,$4,$5,'XTR')`,
      [payload, user.id, item.giftId, item.name, item.amount]);
    const invoiceUrl = await telegram('createInvoiceLink', {
      title: 'ZYROX · ' + item.title,
      description: 'Покупка конкретного Telegram-подарунка. Подарунок буде надіслано після підтвердження оплати.',
      payload, provider_token: '', currency: 'XTR', prices: [{ label: item.title, amount: item.amount }]
    });
    return sendJson(res, 200, { invoice_url: invoiceUrl, order_id: payload, amount: item.amount, currency: 'XTR' });
  }

  async function walletInfo(res, user) {
    await ensureSchema();
    const { rows: [wallet] } = await db.query('SELECT balance FROM zyrox_wallets WHERE telegram_user_id=$1', [user.id]);
    const enabled = await topupAvailable().catch(() => false);
    return sendJson(res, 200, { balance: Number(wallet?.balance || 0), topup_packages: enabled ? topupPackages : [] });
  }

  async function topupAvailable() {
    if (!checkoutReady() || !topupPackages.length || !gameOffers.length) return false;
    const gifts = await getAvailableGifts();
    return availableOffers(gameOffers, gifts).length > 0;
  }

  async function createTopup(res, user, body) {
    if (!topupPackages.includes(body?.amount)) return sendJson(res, 400, { error: 'Обери доступний пакет.' });
    if (!await topupAvailable()) return sendJson(res, 503, { error: 'Поповнення зараз недоступне.' });
    await ensureSchema();
    const payload = 'zyrox-topup:' + randomBytes(24).toString('hex');
    await db.query('INSERT INTO zyrox_wallet_topups (payload,telegram_user_id,amount) VALUES ($1,$2,$3)', [payload, user.id, body.amount]);
    const invoiceUrl = await telegram('createInvoiceLink', {
      title: 'Поповнення балансу ZYROX',
      description: `${body.amount} кредитів для використання в ZYROX. 1 Star = 1 кредит. Кредити не можна переказати чи вивести.`,
      payload, provider_token: '', currency: 'XTR', prices: [{ label: `${body.amount} кредитів`, amount: body.amount }]
    });
    return sendJson(res, 200, { invoice_url: invoiceUrl, order_id: payload, amount: body.amount, currency: 'XTR' });
  }

  async function creditBalance(message) {
    const p = message.successful_payment;
    const userId = message.from?.id;
    if (!p.telegram_payment_charge_id || !userId || p.currency !== 'XTR') return;
    const result = await db.query(`WITH confirmed AS (
      UPDATE zyrox_wallet_topups SET telegram_payment_charge_id=$2,paid_at=NOW()
      WHERE payload=$1 AND telegram_user_id=$3 AND amount=$4 AND paid_at IS NULL
      RETURNING telegram_user_id,amount
    ) INSERT INTO zyrox_wallets (telegram_user_id,balance) SELECT telegram_user_id,amount FROM confirmed
      ON CONFLICT (telegram_user_id) DO UPDATE SET balance=zyrox_wallets.balance+EXCLUDED.balance RETURNING balance`,
      [p.invoice_payload, p.telegram_payment_charge_id, userId, p.total_amount]);
    if (result.rowCount) return;
    const { rows: [prior] } = await db.query('SELECT telegram_user_id,amount,telegram_payment_charge_id FROM zyrox_wallet_topups WHERE payload=$1', [p.invoice_payload]);
    if (!prior || String(prior.telegram_user_id) !== String(userId) || prior.amount !== p.total_amount ||
        prior.telegram_payment_charge_id !== p.telegram_payment_charge_id) throw new Error('Unmatched Telegram top-up — review required');
  }

  async function spendWallet(res, user, body) {
    if (!UUID.test(body?.request_id || '')) return sendJson(res, 400, { error: 'Некоректний номер запиту.' });
    await ensureSchema();
    const values = [user.id, body.request_id];
    const previous = await db.query('SELECT payload,amount FROM zyrox_gift_orders WHERE telegram_user_id=$1 AND wallet_request_id=$2', values);
    if (previous.rowCount) return sendJson(res, 200, { order_id: previous.rows[0].payload, amount: previous.rows[0].amount });
    if (!gameOffers.length) return sendJson(res, 404, { error: 'Гра за кредити вимкнена.' });
    const item = await product(body, true);
    if (item.error) return sendJson(res, item.status, { error: item.error });
    const payload = ORDER_PREFIX + randomBytes(24).toString('hex');
    const claimed = await db.query(`WITH locked AS (
      SELECT telegram_user_id FROM zyrox_wallets WHERE telegram_user_id=$2 AND balance >= $5::integer FOR UPDATE
    ), purchased AS (
      INSERT INTO zyrox_gift_orders (payload,telegram_user_id,gift_id,gift_name,amount,currency,status,paid_at,delivery_started_at,game_offer_id,game_snapshot,wallet_request_id)
      SELECT $1,telegram_user_id,$3,$4,$5,'XTR','paid',NOW(),NOW(),$6,$7,$8 FROM locked
      ON CONFLICT (telegram_user_id,wallet_request_id) DO NOTHING RETURNING telegram_user_id
    ) UPDATE zyrox_wallets SET balance=balance-$5::integer FROM purchased
      WHERE zyrox_wallets.telegram_user_id=purchased.telegram_user_id RETURNING balance`,
      [payload, user.id, item.giftId, item.name, item.amount, item.offer?.id || null, item.offer ? JSON.stringify(item.offer) : null, body.request_id]);
    if (!claimed.rowCount) {
      const last = await db.query('SELECT payload,amount FROM zyrox_gift_orders WHERE telegram_user_id=$1 AND wallet_request_id=$2', values);
      if (last.rowCount) return sendJson(res, 200, { order_id: last.rows[0].payload, amount: last.rows[0].amount });
      return sendJson(res, 409, { error: 'Недостатньо кредитів. Поповни баланс у профілі.' });
    }
    await deliver(payload, user.id, item.giftId);
    return sendJson(res, 200, { order_id: payload, amount: item.amount });
  }

  async function orderStatus(req, res, user, payload) {
    if (!PAYLOAD.test(payload || '') && !TOPUP.test(payload || '')) return sendJson(res, 400, { error: 'Некоректний номер замовлення.' });
    await ensureSchema();
    if (TOPUP.test(payload)) {
      const { rows: [topup] } = await db.query(`SELECT amount, 'XTR' AS currency, CASE
        WHEN refunded_at IS NOT NULL THEN 'refunded' WHEN paid_at IS NOT NULL THEN 'credited'
        WHEN created_at < NOW() - INTERVAL '15 minutes' THEN 'expired' ELSE 'pending' END AS status
        FROM zyrox_wallet_topups WHERE payload=$1 AND telegram_user_id=$2`, [payload, user.id]);
      return sendJson(res, topup ? 200 : 404, topup || { error: 'Замовлення не знайдено.' });
    }
    const { rows: [order] } = await db.query(`SELECT amount, currency,
      CASE WHEN game_offer_id IS NOT NULL AND paid_at IS NOT NULL AND refunded_at IS NULL THEN gift_name END AS prize, CASE
      WHEN refunded_at IS NOT NULL THEN 'refunded'
      WHEN status = 'paid' AND (delivery_started_at IS NULL OR delivery_started_at < NOW() - INTERVAL '1 minute') THEN 'delivery_failed'
      WHEN status = 'pending' AND created_at < NOW() - INTERVAL '15 minutes' THEN 'expired'
      ELSE status END AS status FROM zyrox_gift_orders WHERE payload=$1 AND telegram_user_id=$2`, [payload, user.id]);
    return sendJson(res, order ? 200 : 404, order || { error: 'Замовлення не знайдено.' });
  }

  async function preCheckout(q) {
    let ok = false;
    if (q.currency === 'XTR' && TOPUP.test(q.invoice_payload || '') && checkoutReady() && gameOffers.length) {
      const claimed = await db.query(`UPDATE zyrox_wallet_topups SET checkout_query_id=$2
        WHERE payload=$1 AND telegram_user_id=$3 AND amount=$4 AND paid_at IS NULL
        AND (checkout_query_id IS NULL OR checkout_query_id=$2)
        AND created_at >= NOW() - INTERVAL '15 minutes' RETURNING payload`,
        [q.invoice_payload, q.id, q.from.id, q.total_amount]);
      ok = claimed.rowCount === 1;
    }
    if (q.currency === 'XTR' && PAYLOAD.test(q.invoice_payload || '')) {
      const claimed = await db.query(`UPDATE zyrox_gift_orders SET checkout_query_id=$2
        WHERE payload=$1 AND telegram_user_id=$3 AND amount=$4 AND currency='XTR'
        AND status='pending' AND wallet_request_id IS NULL AND (checkout_query_id IS NULL OR checkout_query_id=$2)
        AND created_at >= NOW() - INTERVAL '15 minutes' RETURNING payload`,
        [q.invoice_payload, q.id, q.from.id, q.total_amount]);
      ok = claimed.rowCount === 1;
    }
    try {
      await telegram('answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok,
        ...(ok ? {} : { error_message: 'Рахунок недійсний або вже використаний. Створи нове замовлення лише якщо Stars не списано.' })
      }, { timeout: 5000 });
    } catch (error) {
      if (!(error.telegramStatus === 400 && /query is too old|query id is invalid|QUERY_ID_INVALID/i.test(error.message))) throw error;
    }
  }

  async function fulfill(message) {
    const p = message.successful_payment;
    const userId = message.from?.id;
    if (TOPUP.test(p.invoice_payload || '')) return creditBalance(message);
    if (!PAYLOAD.test(p.invoice_payload || '') || !p.telegram_payment_charge_id || !userId || p.currency !== 'XTR') return;
    const { rows: [order] } = await db.query(`UPDATE zyrox_gift_orders
      SET status='paid', telegram_payment_charge_id=$2, paid_at=NOW(), delivery_started_at=NOW()
      WHERE payload=$1 AND telegram_user_id=$3 AND amount=$4 AND currency='XTR' AND status='pending' AND wallet_request_id IS NULL
      RETURNING telegram_user_id,gift_id`, [p.invoice_payload, p.telegram_payment_charge_id, userId, p.total_amount]);
    if (!order) {
      const { rows: [previous] } = await db.query(`SELECT telegram_user_id, amount, currency, telegram_payment_charge_id
        FROM zyrox_gift_orders WHERE payload=$1`, [p.invoice_payload]);
      if (checked(previous, userId, p) && previous.telegram_payment_charge_id === p.telegram_payment_charge_id) return;
      throw new Error('Unmatched Telegram Stars payment — review required');
    }
    await deliver(p.invoice_payload, userId, order.gift_id);
  }

  async function deliver(payload, userId, giftId) {
    try {
      const sent = await telegram('sendGift', { user_id: userId, gift_id: giftId,
        text: 'Дякуємо за покупку в ZYROX CLUB!' });
      if (sent !== true) throw new Error('Telegram did not confirm delivery');
    } catch (error) {
      console.error('Gift delivery requires review:', payload, error.message);
      await db.query("UPDATE zyrox_gift_orders SET status='delivery_failed' WHERE payload=$1 AND status='paid'", [payload]);
      return;
    }
    await db.query("UPDATE zyrox_gift_orders SET status='delivered',delivered_at=NOW() WHERE payload=$1 AND status='paid'", [payload]);
  }

  async function paymentSupport(message) {
    if (message.chat?.type !== 'private' || !message.from?.id || typeof message.text !== 'string') return;
    const command = /^\/paysupport(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(message.text.trim());
    if (!command) return;
    const details = command[1]?.trim().slice(0, 1000);
    if (details) await db.query(`INSERT INTO zyrox_payment_support
      (telegram_chat_id,telegram_message_id,telegram_user_id,details) VALUES ($1,$2,$3,$4)
      ON CONFLICT DO NOTHING`, [message.chat.id, message.message_id, message.from.id, details]);
    await telegram('sendMessage', { chat_id: message.chat.id, text: details
      ? 'Звернення щодо оплати записано. Не надсилай паролі чи платіжні реквізити.'
      : 'Напиши /paysupport і коротко опиши проблему. Якщо маєш номер замовлення, додай його.' +
        (support ? ' Також можна написати ' + support + '.' : '') });
  }

  function offerVersion(offer) {
    return createHash('sha256').update(JSON.stringify(offer)).digest('hex');
  }

  async function handle(req, res, url) {
    const invoice = req.method === 'POST' && url.pathname === '/api/payments/gift-invoice';
    const topup = req.method === 'POST' && url.pathname === '/api/payments/topup';
    const spend = req.method === 'POST' && url.pathname === '/api/payments/wallet-spend';
    const wallet = req.method === 'GET' && url.pathname === '/api/payments/wallet';
    const offers = req.method === 'GET' && url.pathname === '/api/payments/game-offers';
    const status = req.method === 'GET' && url.pathname === '/api/payments/gift-order';
    const webhook = req.method === 'POST' && url.pathname === '/api/telegram/webhook';
    if (!invoice && !status && !webhook && !topup && !spend && !wallet && !offers) return false;
    try {
      if (offers) {
        const list = gameOffers.length ? availableOffers(gameOffers, await getAvailableGifts()) : [];
        sendJson(res, 200, { offers: list.map(offer => ({ ...offer, version: offerVersion(offer) })) });
      } else if (webhook) {
        if (!equalSecret(req.headers['x-telegram-bot-api-secret-token'], webhookSecret)) {
          sendJson(res, 403, { error: 'Forbidden' });
          return true;
        }
        const update = await readJson(req);
        await ensureSchema();
        if (update.pre_checkout_query) await preCheckout(update.pre_checkout_query);
        if (update.message?.successful_payment) await fulfill(update.message);
        else if (update.message) await paymentSupport(update.message);
        sendJson(res, 200, { ok: true });
      } else {
        const user = paymentUser(req);
        if (!user) sendJson(res, 401, { error: 'Сесія Telegram недійсна. Закрий і знову відкрий Mini App з бота.' });
        else if (!db) sendJson(res, 503, { error: 'Оплата поки не налаштована.' });
        else if (status) await orderStatus(req, res, user, url.searchParams.get('id'));
        else if (wallet) await walletInfo(res, user);
        else {
          let body;
          try { body = await readJson(req); } catch { sendJson(res, 400, { error: 'Некоректний запит.' }); return true; }
          if (invoice) await createInvoice(res, user, body);
          if (topup) await createTopup(res, user, body);
          if (spend) await spendWallet(res, user, body);
        }
      }
    } catch (error) {
      console.error('Gift payments:', error.message);
      sendJson(res, 500, { error: 'Не вдалося обробити запит. Спробуй пізніше.' });
    }
    return true;
  }
  return { ensureSchema, handle };
}
module.exports = { createGiftPayments };

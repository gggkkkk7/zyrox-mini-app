const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const BOT_TOKEN = process.env.BOT_TOKEN;
const TEST_BOT_TOKEN = process.env.TEST_BOT_TOKEN;
const PORT = process.env.PORT || 3000;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "https://zyrox-mini-app.onrender.com";
const DATABASE_URL = process.env.DATABASE_URL;
const WEBHOOK_SECRET = process.env.TEST_WEBHOOK_SECRET || (TEST_BOT_TOKEN ? crypto.createHmac("sha256", TEST_BOT_TOKEN).update("zyrox-test-webhook").digest("hex") : "");
const TEST_API = TEST_BOT_TOKEN
  ? `https://api.telegram.org/bot${TEST_BOT_TOKEN}/test`
  : "";

const db = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false }
}) : null;

let schemaReady;
async function ensurePaymentSchema() {
  if (!db) throw new Error("DATABASE_URL is not configured");
  if (!schemaReady) {
    schemaReady = db.query(`
      CREATE TABLE IF NOT EXISTS zyrox_test_invoices (
        payload TEXT PRIMARY KEY,
        telegram_user_id BIGINT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL CHECK (currency = 'XTR'),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
        telegram_payment_charge_id TEXT UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        paid_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS zyrox_test_payments (
        telegram_payment_charge_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL REFERENCES zyrox_test_invoices(payload),
        telegram_user_id BIGINT NOT NULL,
        amount INTEGER NOT NULL,
        currency TEXT NOT NULL,
        provider_payment_charge_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }
  await schemaReady;
}

function verifyWebAppInitData(initData, token) {
  if (!initData || !token) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  if (!hash || !Number.isFinite(authDate) || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  params.delete("hash");
  params.delete("signature");
  const check = [...params.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
  const expected = crypto.createHmac("sha256", secret).update(check).digest("hex");
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    return user && Number.isSafeInteger(user.id) ? user : null;
  } catch { return null; }
}

function signedTestPayload(userId) {
  const nonce = crypto.randomBytes(12).toString("hex");
  const core = `zyrox-test:${userId}:${Date.now()}:${nonce}`;
  const sig = crypto.createHmac("sha256", TEST_BOT_TOKEN).update(core).digest("hex");
  return `${core}:${sig}`;
}

async function testTelegram(method, body) {
  if (!TEST_API) throw new Error("TEST_BOT_TOKEN is not configured");
  const response = await telegramFetch(`${TEST_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || `Telegram ${method} failed`);
  return data.result;
}


async function configureTestWebhook() {
  if (!TEST_BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL) {
    console.log("Test payment webhook not configured; missing TEST_BOT_TOKEN, TEST_WEBHOOK_SECRET or PUBLIC_BASE_URL");
    return;
  }
  try {
    await testTelegram("setWebhook", {
      url: `${PUBLIC_BASE_URL.replace(/\/$/, "")}/api/telegram/test-webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["pre_checkout_query", "message"]
    });
    console.log("ZYROX test payment webhook configured");
  } catch (error) {
    console.error("Could not configure test payment webhook:", error.message);
  }
}


async function ensureLivePaymentSchema() {
  if (!db) throw new Error("DATABASE_URL is not configured");
  await db.query(`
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
  `);
}
const LIVE_WEBHOOK_SECRET = BOT_TOKEN
  ? crypto.createHmac("sha256", BOT_TOKEN).update("zyrox-live-stars-webhook").digest("hex")
  : "";
async function mainTelegram(method, body) {
  if (!BOT_TOKEN) throw new Error("BOT_TOKEN is not configured");
  const response = await telegramFetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || `Telegram ${method} failed`);
  return data.result;
}
async function configureLiveWebhook() {
  if (!BOT_TOKEN || !PUBLIC_BASE_URL) return;
  try {
    const current = await mainTelegram("getWebhookInfo", {});
    const target = `${PUBLIC_BASE_URL.replace(/\/$/, "")}/api/telegram/webhook`;
    if (current.url && current.url !== target) {
      console.log("Main bot already has a different webhook; leaving it unchanged.");
      return;
    }
    await mainTelegram("setWebhook", {
      url: target,
      secret_token: LIVE_WEBHOOK_SECRET,
      allowed_updates: ["pre_checkout_query", "message"]
    });
    console.log("ZYROX live Stars webhook configured");
  } catch (error) {
    console.error("Could not configure live Stars webhook:", error.message);
  }
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error("Request too large");
  }
  return raw ? JSON.parse(raw) : {};
}
let giftsCache = [];
let giftsCacheAt = 0;

async function telegramFetch(url, options = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(20_000)
      });
      return response;
    } catch (error) {
      lastError = error;
      console.error(`Telegram request attempt ${attempt}/3 failed:`, error.message);
      if (attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1200));
      }
    }
  }
  throw lastError || new Error("Telegram connection failed");
}

async function getAvailableGifts() {
  if (giftsCache.length && Date.now() - giftsCacheAt < 60_000) {
    return giftsCache;
  }

  const response = await telegramFetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/getAvailableGifts`
  );
  const data = await response.json();

  if (!response.ok || !data.ok) {
    throw new Error(data.description || "Telegram API error");
  }

  giftsCache = data.result.gifts || [];
  giftsCacheAt = Date.now();
  return giftsCache;
}

async function getTelegramFile(fileId) {
  const response = await telegramFetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`
  );
  const data = await response.json();

  if (!response.ok || !data.ok || !data.result?.file_path) {
    throw new Error(data.description || "Could not get Telegram file");
  }

  const fileResponse = await telegramFetch(
    `https://api.telegram.org/file/bot${BOT_TOKEN}/${data.result.file_path}`
  );

  if (!fileResponse.ok) {
    throw new Error("Could not download Telegram gift image");
  }

  return {
    buffer: Buffer.from(await fileResponse.arrayBuffer()),
    filePath: data.result.file_path
  };
}

function sendJson(res, status, value) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(value));
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Telegram-Bot-Api-Secret-Token");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/") {
    return sendJson(res, 200, { status: "ZYROX server online" });
  }

  if (!BOT_TOKEN && url.pathname.startsWith("/api/")) {
    return sendJson(res, 500, { error: "BOT_TOKEN is not configured" });
  }



  if (url.pathname === "/api/payments/gift-invoice" && req.method === "POST") {
    try {
      if (!db || !BOT_TOKEN) return sendJson(res, 503, { error: "Payments are not configured" });
      const auth = req.headers.authorization || "";
      const initData = auth.startsWith("tma ") ? auth.slice(4) : "";
      const user = verifyWebAppInitData(initData, BOT_TOKEN);
      if (!user) return sendJson(res, 401, { error: "Invalid or expired Telegram session" });
      const body = await readJson(req);
      const giftId = String(body.gift_id || "");
      if (!giftId || giftId.length > 128) return sendJson(res, 400, { error: "Invalid gift" });
      const gifts = await getAvailableGifts();
      const gift = gifts.find(item => String(item.id) === giftId);
      if (!gift || !Number.isSafeInteger(gift.star_count) || gift.star_count < 1) {
        return sendJson(res, 404, { error: "Gift is unavailable" });
      }
      await ensureLivePaymentSchema();
      const payload = "zyrox-gift:" + crypto.randomBytes(24).toString("hex");
      await db.query(
        "INSERT INTO zyrox_gift_orders (payload,telegram_user_id,gift_id,gift_name,amount,currency) VALUES ($1,$2,$3,$4,$5,'XTR')",
        [payload,user.id,gift.id,gift.sticker?.emoji || "Telegram Gift",gift.star_count]
      );
      const invoiceUrl = await mainTelegram("createInvoiceLink", {
        title: "ZYROX Telegram Gift",
        description: "Покупка конкретного Telegram-подарунка. Подарунок буде надіслано після підтвердження оплати.",
        payload,
        provider_token: "",
        currency: "XTR",
        prices: [{ label: "Telegram Gift", amount: gift.star_count }]
      });
      return sendJson(res, 200, { invoice_url: invoiceUrl, amount: gift.star_count, currency: "XTR" });
    } catch (error) {
      console.error("Gift invoice error:", error);
      return sendJson(res, 500, { error: "Could not create gift invoice" });
    }
  }

  if (url.pathname === "/api/telegram/webhook" && req.method === "POST") {
    try {
      if (!BOT_TOKEN || !db || req.headers["x-telegram-bot-api-secret-token"] !== LIVE_WEBHOOK_SECRET) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      await ensureLivePaymentSchema();
      const update = await readJson(req);
      if (update.pre_checkout_query) {
        const q = update.pre_checkout_query;
        const found = await db.query(
          "SELECT telegram_user_id,amount,currency,status FROM zyrox_gift_orders WHERE payload=$1",
          [q.invoice_payload]
        );
        const order = found.rows[0];
        const valid = !!order && String(order.telegram_user_id) === String(q.from.id) &&
          order.amount === q.total_amount && order.currency === q.currency &&
          order.status === "pending" && q.currency === "XTR";
        await mainTelegram("answerPreCheckoutQuery", {
          pre_checkout_query_id: q.id,
          ok: valid,
          ...(valid ? {} : { error_message: "Це замовлення недійсне або вже використане." })
        });
      }
      if (update.message?.successful_payment) {
        const p = update.message.successful_payment;
        const userId = update.message.from?.id;
        const client = await db.connect();
        let order;
        try {
          await client.query("BEGIN");
          const found = await client.query(
            "SELECT * FROM zyrox_gift_orders WHERE payload=$1 FOR UPDATE",
            [p.invoice_payload]
          );
          order = found.rows[0];
          if (!order || String(order.telegram_user_id) !== String(userId) ||
              order.amount !== p.total_amount || order.currency !== p.currency ||
              !["pending","paid","delivery_failed"].includes(order.status) || p.currency !== "XTR") {
            throw new Error("Payment does not match a valid gift order");
          }
          if (order.status === "pending") {
            await client.query(
              "UPDATE zyrox_gift_orders SET status='paid',telegram_payment_charge_id=$2,paid_at=NOW() WHERE payload=$1",
              [p.invoice_payload,p.telegram_payment_charge_id]
            );
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        try {
          const latestGifts = await getAvailableGifts();
          if (!latestGifts.some(g => String(g.id) === String(order.gift_id))) {
            throw new Error("Gift is no longer available from Telegram");
          }
          await mainTelegram("sendGift", {
            user_id: Number(order.telegram_user_id),
            gift_id: order.gift_id,
            text: "Дякуємо за покупку в ZYROX CLUB!"
          });
          await db.query(
            "UPDATE zyrox_gift_orders SET status='delivered',delivered_at=NOW() WHERE payload=$1 AND status <> 'delivered'",
            [p.invoice_payload]
          );
        } catch (deliveryError) {
          console.error("Gift delivery failed after payment:", deliveryError);
          await db.query(
            "UPDATE zyrox_gift_orders SET status='delivery_failed' WHERE payload=$1 AND status <> 'delivered'",
            [p.invoice_payload]
          );
          await mainTelegram("sendMessage", {
            chat_id: userId,
            text: "Оплату отримано, але Telegram тимчасово не дозволив надіслати подарунок. Підтримка ZYROX допоможе завершити замовлення."
          }).catch(e => console.error("Could not notify buyer:", e.message));
        }
      }
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      console.error("Live payment webhook error:", error);
      return sendJson(res, 500, { error: "Webhook processing failed" });
    }
  }

  if (url.pathname === "/api/payments/test-invoice" && req.method === "POST") {
    try {
      if (!TEST_BOT_TOKEN || !db) return sendJson(res, 503, { error: "Test payments are not configured" });
      const auth = req.headers.authorization || "";
      const initData = auth.startsWith("tma ") ? auth.slice(4) : "";
      const user = verifyWebAppInitData(initData, TEST_BOT_TOKEN);
      if (!user) return sendJson(res, 401, { error: "Invalid or expired Telegram session" });
      await ensurePaymentSchema();
      const payload = signedTestPayload(user.id);
      const amount = 1;
      await db.query(
        "INSERT INTO zyrox_test_invoices (payload, telegram_user_id, amount, currency) VALUES ($1,$2,$3,'XTR')",
        [payload, user.id, amount]
      );
      const invoiceUrl = await testTelegram("createInvoiceLink", {
        title: "ZYROX test payment",
        description: "Тестова оплата в ізольованому Telegram test server. Без призу та без запуску гри.",
        payload,
        provider_token: "",
        currency: "XTR",
        prices: [{ label: "Test payment", amount }]
      });
      return sendJson(res, 200, { invoice_url: invoiceUrl, test_only: true, amount });
    } catch (error) {
      console.error("Test invoice error:", error);
      return sendJson(res, 500, { error: "Could not create test invoice" });
    }
  }

  if (url.pathname === "/api/telegram/test-webhook" && req.method === "POST") {
    try {
      if (!TEST_BOT_TOKEN || !db || !WEBHOOK_SECRET ||
          req.headers["x-telegram-bot-api-secret-token"] !== WEBHOOK_SECRET) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      await ensurePaymentSchema();
      const update = await readJson(req);
      if (update.pre_checkout_query) {
        const q = update.pre_checkout_query;
        const invoice = await db.query(
          "SELECT telegram_user_id, amount, currency, status FROM zyrox_test_invoices WHERE payload=$1",
          [q.invoice_payload]
        );
        const row = invoice.rows[0];
        const ok = !!row && String(row.telegram_user_id) === String(q.from.id) &&
          row.amount === q.total_amount && row.currency === q.currency &&
          row.status === "pending" && q.currency === "XTR";
        await testTelegram("answerPreCheckoutQuery", {
          pre_checkout_query_id: q.id,
          ok,
          ...(ok ? {} : { error_message: "Тестове замовлення недійсне або вже використане." })
        });
      }
      if (update.message?.successful_payment) {
        const p = update.message.successful_payment;
        const userId = update.message.from?.id;
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          const invoice = await client.query(
            "SELECT telegram_user_id, amount, currency, status FROM zyrox_test_invoices WHERE payload=$1 FOR UPDATE",
            [p.invoice_payload]
          );
          const row = invoice.rows[0];
          if (!row || String(row.telegram_user_id) !== String(userId) ||
              row.amount !== p.total_amount || row.currency !== p.currency ||
              row.status !== "pending" || p.currency !== "XTR") {
            throw new Error("Successful payment did not match a pending test invoice");
          }
          await client.query(
            "INSERT INTO zyrox_test_payments (telegram_payment_charge_id,payload,telegram_user_id,amount,currency,provider_payment_charge_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (telegram_payment_charge_id) DO NOTHING",
            [p.telegram_payment_charge_id, p.invoice_payload, userId, p.total_amount, p.currency, p.provider_payment_charge_id || null]
          );
          await client.query(
            "UPDATE zyrox_test_invoices SET status='paid', telegram_payment_charge_id=$2, paid_at=NOW() WHERE payload=$1",
            [p.invoice_payload, p.telegram_payment_charge_id]
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          console.error("Test payment validation error:", error);
          throw error;
        } finally {
          client.release();
        }
      }
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      console.error("Test webhook error:", error);
      return sendJson(res, 500, { error: "Webhook processing failed" });
    }
  }
  if (url.pathname === "/api/gifts") {
    try {
      const gifts = await getAvailableGifts();
      const forwardedProto = req.headers["x-forwarded-proto"] || "https";
      const base = PUBLIC_BASE_URL || `${forwardedProto}://${req.headers.host}`;

      return sendJson(res, 200, {
        gifts: gifts.map((gift) => ({
          id: gift.id,
          name: gift.sticker?.emoji || "🎁 Telegram Gift",
          star_count: gift.star_count,
          total_count: gift.total_count ?? null,
          remaining_count: gift.remaining_count ?? null,
          image_url: `${base}/api/gifts/${encodeURIComponent(gift.id)}/image`,
          image_format: gift.sticker?.is_video ? "video" : gift.sticker?.is_animated ? "animated" : "static"
        }))
      });
    } catch (error) {
      console.error("Gift list error:", error);
      return sendJson(res, 503, { error: "Telegram тимчасово недоступний. Спробуйте ще раз трохи пізніше." });
    }
  }

  const imageMatch = url.pathname.match(/^\/api\/gifts\/([^/]+)\/image$/);
  if (imageMatch) {
    try {
      const giftId = decodeURIComponent(imageMatch[1]);
      const gifts = await getAvailableGifts();
      const gift = gifts.find((item) => item.id === giftId);

      if (!gift?.sticker?.file_id) {
        return sendJson(res, 404, { error: "Gift image not found" });
      }

      // Prefer Telegram's static thumbnail for animated/video stickers.
      const fileId = gift.sticker.thumbnail?.file_id || gift.sticker.file_id;
      const file = await getTelegramFile(fileId);
      const ext = path.extname(file.filePath).toLowerCase();
      const mimeTypes = {
        ".webp": "image/webp",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".tgs": "application/x-tgsticker",
        ".webm": "video/webm"
      };

      res.writeHead(200, {
        "Content-Type": mimeTypes[ext] || "application/octet-stream",
        "Cache-Control": "public, max-age=3600",
        "Access-Control-Allow-Origin": "*"
      });
      return res.end(file.buffer);
    } catch (error) {
      console.error("Gift image error:", error);
      return sendJson(res, 502, { error: "Could not load gift image" });
    }
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`ZYROX server running on port ${PORT}`);
  configureTestWebhook();
  configureLiveWebhook();
});

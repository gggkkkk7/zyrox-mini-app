const http = require("http");
const path = require("path");

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 3000;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "";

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
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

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
});

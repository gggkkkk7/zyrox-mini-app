
const http = require("http");

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 3000;

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  if (req.url === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ status: "ZYROX server online" }));
  }

  if (req.url === "/api/gifts") {
    if (!BOT_TOKEN) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "BOT_TOKEN is not configured" }));
    }

    try {
      const response = await fetch(
        `https://api.telegram.org/bot${BOT_TOKEN}/getAvailableGifts`
      );

      const data = await response.json();

      if (!data.ok) {
        throw new Error(data.description || "Telegram API error");
      }

      const gifts = data.result.gifts.map((gift) => ({
        id: gift.id,
        name: gift.sticker?.emoji || "🎁 Telegram Gift",
        star_count: gift.star_count,
        image_url: null
      }));

      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ gifts }));
    } catch (error) {
      res.writeHead(502, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: error.message }));
    }
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`ZYROX server running on port ${PORT}`);
});

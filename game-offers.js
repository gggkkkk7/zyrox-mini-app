const { randomInt } = require('node:crypto');

// Odds are integer basis points, so the public UI and server draw agree exactly.
function parseOffers(text, enabled) {
  if (!enabled) return [];
  const list = JSON.parse(text || '[]');
  if (!Array.isArray(list) || !list.length || list.length > 30) throw new Error('Provide 1–30 paid-game offers');
  const seen = new Set();
  return list.map(offer => {
    if (!offer || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(offer.id || '') || seen.has(offer.id) ||
      !['roulette', 'case'].includes(offer.kind) || typeof offer.title !== 'string' ||
      !offer.title.trim() || offer.title.length > 35 || !Number.isSafeInteger(offer.amount) ||
      offer.amount < 1 || offer.amount > 10000 || !Array.isArray(offer.prizes) ||
      !offer.prizes.length || offer.prizes.length > 30) throw new Error('Invalid paid-game offer');
    seen.add(offer.id);
    const gifts = new Set();
    let total = 0;
    const prizes = offer.prizes.map(prize => {
      if (!prize || typeof prize.gift_id !== 'string' || !/^\d{1,32}$/.test(prize.gift_id) || gifts.has(prize.gift_id) ||
        !Number.isInteger(prize.odds_bps) || prize.odds_bps < 1 || prize.odds_bps > 10000) throw new Error('Invalid paid-game prize');
      gifts.add(prize.gift_id);
      total += prize.odds_bps;
      return { gift_id: prize.gift_id, odds_bps: prize.odds_bps };
    });
    if (total !== 10000) throw new Error('Paid-game odds must sum to 10,000 basis points per offer');
    return { id: offer.id, kind: offer.kind, title: offer.title.trim(), amount: offer.amount, prizes };
  });
}
function availableOffers(offers, gifts) {
  const available = new Map(gifts.filter(g => g.remaining_count !== 0).map(g => [String(g.id), g]));
  return offers.filter(o => o.prizes.every(p => available.has(p.gift_id))).map(o => ({
    ...o, prizes: o.prizes.map(p => ({ ...p, name: available.get(p.gift_id).sticker?.emoji || 'Telegram Gift' }))
  }));
}
function choosePrize(prizes, draw = randomInt(10000)) {
  for (const prize of prizes) {
    if (draw < prize.odds_bps) return prize;
    draw -= prize.odds_bps;
  }
  throw new Error('Invalid prize pool');
}
module.exports = { parseOffers, availableOffers, choosePrize };

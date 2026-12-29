const { createHmac, timingSafeEqual } = require('node:crypto');

// Bot-token validation for Telegram Mini App initData.
function verifyWebAppInitData(initData, token, now = Date.now()) {
  if (typeof initData !== 'string' || !initData || !token) return null;
  const params = new URLSearchParams(initData);
  if (new Set(params.keys()).size !== [...params.keys()].length) return null;
  const hash = params.get('hash') || '';
  const authDate = params.get('auth_date') || '';
  const age = Math.floor(now / 1000) - Number(authDate);
  if (!/^[\da-f]{64}$/i.test(hash) || !/^\d+$/.test(authDate) || age < -60 || age > 86400) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const actual = Buffer.from(hash, 'hex');
  const expected = createHmac('sha256', secret).update(check).digest();
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const user = JSON.parse(params.get('user') || 'null');
    return user && Number.isSafeInteger(user.id) && user.id > 0 ? user : null;
  } catch { return null; }
}
module.exports = { verifyWebAppInitData };

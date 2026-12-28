// 脱敏清单：只读账号库文件，不碰注册表、登录文件，也不解密。用来看哪几个号很久没登、登录状态可能快过期。
import { AccountError, GAMES } from "./core.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

// 字段一个个挑出来写，账号库以后加了别的字段也不会跟着带出去
const row = (a, nowMs) => {
  const last = Date.parse(a.last_switched_at ?? a.created_at); // 没切过的从存下来那天算
  return {
    game_biz: a.game_biz, game_name: GAMES[a.game_biz]?.name ?? null, alias: a.alias, uid: a.uid ?? null, status: a.status,
    last_switched_at: a.last_switched_at ?? null,
    days_not_logged_in: Number.isNaN(last) ? null : Math.max(0, Math.floor((nowMs - last) / DAY_MS)),
    protected: a.protected === true,
  };
};

// 放得最久的排在前面
export async function exportList(store, { biz, now = () => new Date().toISOString() } = {}) {
  if (biz && !Object.hasOwn(GAMES, biz)) throw new AccountError("INVALID_GAME_BIZ", `不支持的游戏区服：${biz}。可选：${Object.keys(GAMES).join("、")}`);
  let data;
  // 原来的报错里有文件路径，JSON 解析错误还会带一段文件原文（可能是密文），这里都不带出去
  try { data = await store.load(); } catch { throw new AccountError("STORE_BROKEN", "账号库读不了：文件坏了，或者被别的程序占着"); }
  const nowMs = Date.parse(now());
  const accounts = data.accounts.filter((a) => !biz || a.game_biz === biz).map((a) => row(a, nowMs));
  return { accounts: accounts.sort((x, y) => (y.days_not_logged_in ?? -1) - (x.days_not_logged_in ?? -1)) };
}

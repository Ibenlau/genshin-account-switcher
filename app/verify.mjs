// 逐个解密存过的号，和存下时的指纹核对。只读账号库，不碰登录状态，也不输出任何凭证内容。
import { AccountError, sha256 } from "./core.mjs";

export async function verifyStore(store, cipher) {
  const accounts = [];
  for (const a of (await store.load()).accounts) {
    let usable = false;
    try { usable = sha256(await cipher.unprotect(Buffer.from(a.payload, "base64"))) === a.fingerprint; } catch (e) { if (e instanceof AccountError) throw e; /* 其余是解不开 */ }
    accounts.push({ game_biz: a.game_biz, alias: a.alias, uid: a.uid ?? null, protected: a.protected === true, usable });
  }
  const usable = accounts.filter((a) => a.usable).length;
  return { total: accounts.length, usable, all_usable: accounts.length > 0 && usable === accounts.length, accounts };
}

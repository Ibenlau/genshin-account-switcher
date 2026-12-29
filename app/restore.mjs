// 账号库坏了，换回上一份（accounts.json.bak）。只在读不了的时候做，好好的不给换：上一份里的登录状态更旧，当“撤销”用会掉登录。
import { AccountError, GAMES } from "./core.mjs";

export async function restoreStore(store, { audit = () => {}, now = () => new Date().toISOString(), guarded = false } = {}) {
  // 上一份里可能还没有刚开的保护，所以只能用户自己来
  if (guarded) throw new AccountError("ACCOUNT_PROTECTED", "恢复账号库要用户自己做，AI 或测试模式不能代劳，什么也没改；请用户打开切号窗口，按提示恢复");
  const releases = [await store.launchLock()];
  try {
    releases.push(await store.lock());
    // 上一份不知道最后一次切到了谁。照搬它的记号，旧的 UidInfo.txt 会把现在登着的号认成别的号，存进别人名下；
    // 所以当作刚改过登录状态：进一次大世界之前只按指纹认号
    const t = now(), marks = Object.fromEntries(Object.keys(GAMES).map((biz) => [biz, t]));
    const { data, ...from } = await store.restore((old) => ({ ...old, marks, last_switch: {} }));
    audit({ event: "restore", accounts: data.accounts.length });
    return { restored: true, accounts: data.accounts.length, ...from,
      note: "换回的是上一份，坏掉之前最后一次改动不在里面：刚存的号、改的名、开的保护都要看一眼。再用 verify 看看解不解得开，然后打开游戏进一次大世界" };
  } finally { for (const release of releases.reverse()) await release(); }
}

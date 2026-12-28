// 现在登录的是哪个 UID。游戏没有直接说，只能从它留下的三样东西推：
// - UidInfo.txt：进大世界前写好。但每次开游戏只在第一次进大世界时写，同一局里退出登录、换号再进就不更新了（2026-12-19 实测 HoYoverse 版）
// - 游戏日志 output_log.txt（每次开游戏重写，上一局的是 .last）：什么时候进过大世界、退出过登录
// - 注册表 __LastUid：HoYoverse 版同一局里换号再进会更新（2026-12-19 实测）。米哈游版实测过登着 B、关游戏后仍是 A（2026-12-17），不能用
const ENTER = "OnPostEnterSceneRsp";
// 后两种是 HoYoverse 版的写法：确认退出登录；启动时没有能自动登录的号
const LOGOUT_MARKS = ["OnLogout", "LogoutWithConfirm: Confirm logout", "NoAccountForAutoLogin"];
const lastLogout = (log) => Math.max(...LOGOUT_MARKS.map((m) => log.lastIndexOf(m)));
const MARKS = new RegExp([ENTER, ...LOGOUT_MARKS].join("|"), "g");
/** 只留下这几种记录，先后顺序不变。日志再长，下面两个判断看这个就够了 */
export const loginMarks = (log) => (log.match(MARKS) ?? []).map((x) => `${x}\n`).join("");

// 退出登录之后没再进过游戏
export const loggedOutSinceEnter = (log) => lastLogout(log) > log.lastIndexOf(ENTER);

// 同一局里进过大世界、又退出登录：UidInfo.txt 记的可能是换号之前的号，不信。last：上一局的日志，这一局还没进过大世界时看它。
// 不看 UidInfo.txt 是什么时候写的：它的修改时间是本机的钟，日志里的是服务器的钟、只到秒，同一秒或者差几秒就会把旧号当成新写的
export function uidInfoOutdated(log, last = "") {
  const text = log.includes(ENTER) ? log : last;
  return text.slice(0, Math.max(0, lastLogout(text))).includes(ENTER);
}

/** 从两局的日志看出 UidInfo.txt 信不信得过。log 是这一局的；这一局进过大世界就用不上上一局的，不去读（readLast） */
export function judgeLogs(log, readLast) {
  const last = log.includes(ENTER) ? "" : readLast();
  // unproven：这一局没进过大世界，上一局也没进过、或者进过以后又退出了登录。没有东西能证明现在登录的是谁，UidInfo.txt 可能停在好几局之前
  const unproven = !log.includes(ENTER) && last.lastIndexOf(ENTER) <= lastLogout(last);
  return { loggedOut: loggedOutSinceEnter(log), outdated: uidInfoOutdated(log, last), unproven };
}

export function encodeUid(type, uid) {
  if (type === "dword") return { kind: "dword", value: Number(uid) >>> 0 };
  if (type === "binary_utf8_null") return { kind: "binary", bytes: Buffer.concat([Buffer.from(uid, "utf8"), Buffer.from([0])]) };
  return null;
}
const UID = /^\d{1,12}$/;
const decodeUid = (e) => (e?.kind === "dword" ? String(e.value) : e?.kind === "binary" ? e.bytes.toString("utf8").replace(/\0+$/, "") : "").trim();

// hint：uidHint.lastLogin 的结果。mark：工具上次改动登录态的时间，比它旧的 UidInfo 不信
// 返回 stale：工具改动以后还没进过游戏；unsure：同一局里换过号，或者连着两局没进过大世界，认不准是哪个
export async function readUid(g, hint, mark, reg) {
  const none = { uid: null, loggedOut: Boolean(hint?.loggedOut), stale: false, unsure: false };
  const uid = hint?.text?.trim() ?? "";
  if (!UID.test(uid) || none.loggedOut) return none;
  if (mark && !(hint.mtimeMs > Date.parse(mark))) return { ...none, stale: true };
  if (hint.unproven) return { ...none, unsure: true };
  if (!hint.outdated) return { ...none, uid };
  // 和 UidInfo 一样时分不清是又登回同一个号，还是游戏还没来得及写
  const live = g.lastUidLive ? decodeUid(await reg.read(g.key, g.uid)) : "";
  return UID.test(live) && live !== uid ? { ...none, uid: live } : { ...none, unsure: true };
}

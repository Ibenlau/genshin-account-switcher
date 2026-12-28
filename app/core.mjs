// 多账号切换的核心逻辑。注册表、进程、加密、存储都由调用方注入，这里不碰系统，Linux 上也能测。
// 第 1 期只做“注册表登录态原样快照、写回”；auth_mode 留给第 2 期的通行证票据。
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AccountError, accountProtected, maybeProtected, uidUnsure, unsavedLogin } from "./errors.mjs";
import { createLogin } from "./login.mjs";
import { encodeUid, judgeLogs, loggedOutSinceEnter, loginMarks, readUid, uidInfoOutdated } from "./uid.mjs";

export { AccountError, encodeUid, judgeLogs, loggedOutSinceEnter, loginMarks, uidInfoOutdated };

// 加游戏、加区服只加一行。登录态的位置：adl 是注册表里的值名，loginDir 是游戏目录下的文件夹，二选一（见 login.mjs）。
// uid/uidType：切号时顺带写回的 Last UID 键（binary_utf8_null：UTF-8 文本以 \0 结尾；dword；none）。
// lastUidLive：同一局里换号后，游戏会把 Last UID 改成实际登录的号，见 uid.mjs。
// cacheDir：游戏在 %USERPROFILE%\AppData\LocalLow 下的目录，里面的 UidInfo.txt 是游戏登录时自己写的 UID，用它认号；
//           output_log.txt 里有游戏本体所在目录，用来探测游戏路径
// exe：游戏本体，启动只认它（选了启动器会停在启动器界面）。hyp：官方启动器（国服“米哈游启动器”、国际服 HoYoPlay，卸载项都叫 HYP_*）的卸载项和它默认把游戏装在哪个子目录，探测的备选；游戏装在别处时靠游戏日志
export const GAMES = {
  hk4e_cn: {
    name: "原神（米哈游）", key: "Software\\miHoYo\\原神", process: "YuanShen", exe: "YuanShen.exe", cacheDir: "miHoYo\\原神",
    adl: "MIHOYOSDK_ADL_PROD_CN_h3123967166", uid: "__LastUid___h2153286551", uidType: "binary_utf8_null",
    hyp: { key: "HYP_1_1_cn", dir: "games\\Genshin Impact Game" },
  },
  hk4e_global: {
    name: "原神（HoYoverse）", key: "Software\\miHoYo\\Genshin Impact", process: "GenshinImpact", exe: "GenshinImpact.exe", cacheDir: "miHoYo\\Genshin Impact",
    loginDir: "GenshinImpact_Data/SDKCaches/HoYoPass", uid: "__LastUid___h2153286551", uidType: "binary_utf8_null", lastUidLive: true,
    hyp: { key: "HYP_1_0_global", dir: "games\\Genshin Impact game" },
  },
};
export const DEFAULT_GAME = "hk4e_cn";
const STATUSES = ["active", "expired"];

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const checkUid = (uid) => {
  if (uid == null || uid === "") return null;
  const s = String(uid);
  if (!/^\d{1,12}$/.test(s)) throw new AccountError("INVALID_UID", "UID 只能是 1–12 位数字");
  return s;
};

// 对外只给这些字段：不含加密载荷，指纹只给前 8 位。currentId 给了才带 is_current
export function summary(a, currentId) {
  return {
    id: a.id, alias: a.alias, game_biz: a.game_biz, uid: a.uid ?? null, status: a.status,
    fingerprint: a.fingerprint.slice(0, 8), sort_order: a.sort_order ?? 0, protected: a.protected === true,
    last_switched_at: a.last_switched_at ?? null, ...(currentId === undefined ? {} : { is_current: a.id === currentId }),
  };
}

// deps：reg.read(key, name) → {kind:'binary',bytes}|{kind:'dword',value}|null；reg.write(key, name, entry|null)（null 删除该值）
//       proc.running(name) → pid[]；proc.close(name, biz) → {method:'none'|'graceful'|'forced', via, note?}，用户取消提权时抛 CLOSE_CANCELLED
//       proc.elsewhere(name) → pid[]：同一个 Windows 用户在别的桌面、子会话里开着的。登录态是共用的，所以也不能动，但这边关不了它
//       cipher.protect/unprotect(Buffer) → Buffer
//       uidHint.lastLogin(game) → {text, mtimeMs, loggedOut, outdated, unproven}：游戏记下的最近登录 UID、文件修改时间、
//         从游戏日志看出来的几种认不准的情况（见 uid.mjs 的 judgeLogs）；读不到是 null
//       store.load() → {accounts:[], profiles?:{}, marks?:{}, last_switch?:{}}；store.save(data)；store.lock()、store.launchLock() → release()，占用时抛 SWITCH_IN_PROGRESS
//       launcher.detect(game) → 候选的游戏本体路径[]；launcher.exists(path)；launcher.start({exe,args,cwd,biz}) → {via, note?}，用户取消提权时抛 LAUNCH_CANCELLED
//       files.read(dir)、files.write(dir, entries)：登录态是文件夹的区服用，见 login.mjs
//       audit(event)：只收脱敏字段

const NO_LAUNCHER = { detect: async () => [], exists: async () => false, start: async () => { throw new AccountError("NOT_SUPPORTED", "这里不能启动游戏"); }, toFront: async () => false };
const NO_FILES = { read: async () => [], write: async () => { throw new AccountError("NOT_SUPPORTED", "这里不能写登录文件"); } };
const exeName = (p) => String(p).split(/[\\/]/).pop().toLowerCase();

export function createSwitcher({ reg, proc, cipher, store, uidHint = { lastLogin: async () => null }, launcher = NO_LAUNCHER, files = NO_FILES, audit = () => {},
  now = () => new Date().toISOString(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }, { guarded = false } = {}) {
  // guarded：不是用户自己在操作（AI、--lab），开了保护的号不许动。切走时照常更新它的存档，那是防止它掉登录
  const allow = (a) => { if (guarded && a.protected) throw accountProtected(a); return a; };
  const gameOf = (biz = DEFAULT_GAME) => {
    const g = GAMES[biz];
    if (!g) throw new AccountError("INVALID_GAME_BIZ", `不支持的游戏区服：${biz}。可选：${Object.keys(GAMES).join("、")}`);
    return g;
  };
  const detected = {}; // 一条命令里只探测一次
  const exeGone = (exe) => new AccountError("INVALID_EXE_PATH", `设置的游戏路径不在了：${exe}；移动硬盘没插就先插上，游戏挪了位置就用 profile --exe 重新设置`);
  // 设置过的路径没了，就当找不到，不改用探测到的另一份：那份里可能是早先登过的别的号，和游戏记下的 UID 对不上，会存进现在这个号名下。
  // must：找不到就报错
  const exeOf = async (biz, data, must) => {
    const set = data.profiles?.[biz]?.exe_path;
    const exe = set ? (await launcher.exists(set) ? set : undefined) : (await (detected[biz] ??= detectExe(GAMES[biz])))[0];
    if (must && !exe) throw set ? exeGone(set) : new AccountError("GAME_PATH_UNKNOWN", `找不到${GAMES[biz].name}的游戏本体，登录记录就在它的目录里：用 profile --exe 设置 ${GAMES[biz].exe} 的完整路径`);
    return exe;
  };
  const login = createLogin({ reg, files, exeOf });
  // 2026-12-17、12-19 两次发现：认错号的话，旧号的凭证会被新号覆盖。所以认不准时宁可给 null
  const uidOf = async (g, biz, data) => readUid(g, await uidHint.lastLogin(g), data.marks?.[biz], reg);
  // 改登录态之前先把“改过了”记进账号库，再执行 change；改失败就用 undo 恢复登录态，恢复成了再撤掉记号。
  // 顺序不能反：登录态已经换了、记号却没存上（磁盘满、中途被结束），旧的 UidInfo 会把新号认成旧号，旧号的存档就被覆盖了。
  // 反过来只留下记号最多是认不出号。to：切到哪个号；清掉登录态时没有
  const changeLogin = async (data, biz, { to, change, undo }) => {
    const { marks, last_switch } = data, usedAt = to?.last_switched_at;
    data.marks = { ...marks, [biz]: now() };
    data.last_switch = { ...last_switch, [biz]: to?.id ?? null };
    if (to) to.last_switched_at = now();
    await store.save(data);
    try { await change(); } catch (error) {
      try { await undo(); } catch { return { error, rolledBack: false }; }
      Object.assign(data, { marks, last_switch });
      if (to) to.last_switched_at = usedAt;
      await store.save(data).catch(() => {});
      return { error, rolledBack: true };
    }
    return {};
  };
  // 写登录态失败：原因说得清的（写不了文件夹、找不到游戏）用它自己的错误码。rolled_back：现在是不是和动手之前一样
  const writeFailed = (what, e, rolledBack) => new AccountError(e instanceof AccountError ? e.code : "REGISTRY_WRITE_FAILED", `${what}：${e.message}`, { ...e.details, rolled_back: rolledBack });
  // 一个字节都没写进去的，不用再写一遍：写不了的地方，回滚也一样写不了。读不出来就当变了，照样写回去
  const putBack = async (g, biz, data, before) => {
    const same = await login.raw(g, biz, data).then((x) => isDeepStrictEqual(x, before), () => false);
    if (!same) await login.restore(g, biz, data, before);
  };
  const find = (data, ref, biz) => {
    const hits = data.accounts.filter((a) => a.id === ref || ((!biz || a.game_biz === biz) && a.alias === ref));
    if (hits.length > 1) throw new AccountError("AMBIGUOUS", `“${ref}”对上了多个账号，请用 id 或加上 --game`);
    if (!hits.length) throw new AccountError("ACCOUNT_NOT_FOUND", `没有这个账号：${ref}`);
    return hits[0];
  };
  const locked = async (fn) => {
    const release = await store.lock();
    try { return await fn(); } finally { await release(); }
  };
  const runningPids = (g) => proc.running(g.process);
  const bizOf = (g) => Object.keys(GAMES).find((biz) => GAMES[biz] === g);
  // 游戏会定期刷新登录态，同一个号的字节会变：先按指纹认，认不出再按游戏记下的最近登录 UID 认
  // byUid：指纹没对上、靠 UID 认出来的
  const whoIs = (data, biz, fp, uid) => {
    const byFp = data.accounts.find((a) => a.game_biz === biz && a.fingerprint === fp);
    if (byFp) return { account: byFp, byUid: false };
    const byUid = uid ? data.accounts.find((a) => a.game_biz === biz && a.uid === uid) : undefined;
    return { account: byUid, byUid: Boolean(byUid) };
  };
  const nowOn = async (g, biz, data) => {
    const adl = await login.read(g, biz, data);
    if (!adl) return { adl: null, fp: null, uid: null, loggedOut: false, account: undefined, byUid: false, expected: undefined, unsure: false };
    const fp = sha256(adl), { uid, loggedOut, stale, unsure } = await uidOf(g, biz, data);
    const who = whoIs(data, biz, fp, uid);
    // expected：工具切到某个号以后登录态变了，但还没进过游戏。2026-12-18 实测：切号后开游戏，停在登录界面时游戏就自动登录、
    // 刷新了登录态；旧快照之后仍能自动登录。多半就是那个号，但也可能是存档过期、在登录框登了别的号，所以不拿它更新快照
    const expected = !who.account && stale ? data.accounts.find((a) => a.game_biz === biz && a.id === data.last_switch?.[biz]) : undefined;
    // 登录文件夹在退出登录、从没登录过时也可能有内容，所以没有进过游戏的证据就当没登录
    const signedOut = loggedOut || Boolean(g.loginDir && !uid && !unsure && !who.account && !expected);
    return { adl, fp, uid, loggedOut: signedOut, ...who, expected, unsure };
  };
  const opens = async (a) => { try { return sha256(await cipher.unprotect(Buffer.from(a.payload, "base64"))) === a.fingerprint; } catch { return false; } };
  // 当前号的登录态比存下的新，或者存下的那份解不开了（重置过 Windows 密码）：动注册表之前先用手里这份更新它的快照，
  // 免得存的那份已被服务器作废、或再也打不开。返回更新了的备注名
  const refreshIfNewer = async (cur, data, biz) => {
    if (!cur.account || (cur.account.fingerprint === cur.fp && await opens(cur.account))) return null;
    Object.assign(cur.account, { fingerprint: cur.fp, payload: (await cipher.protect(cur.adl)).toString("base64"), status: "active", updated_at: now() });
    await store.save(data);
    audit({ event: "refresh", id: cur.account.id, alias: cur.account.alias, game_biz: biz, fp: cur.fp.slice(0, 8) });
    return cur.account.alias;
  };
  // 开在别的桌面的游戏：换号会把两个号的登录态存混，而从这边关不了它，--force-close 也不行
  const elsewhere = async (games) => (await Promise.all(games.map(async (biz) => ({ biz, pids: await proc.elsewhere(GAMES[biz].process) })))).filter((o) => o.pids.length);
  const refuseElsewhere = async (games = Object.keys(GAMES)) => {
    const [other] = await elsewhere(games);
    if (other) throw new AccountError("GAME_ELSEWHERE", `${GAMES[other.biz].name}开在另一个桌面或子会话里，登录状态是共用的，现在动它会把号存混。请到那个桌面里退出游戏再试，这里关不了它，什么也没改`, { game_biz: other.biz, pids: other.pids });
  };
  const gameClosed = async (g) => {
    await refuseElsewhere([bizOf(g)]);
    const pids = await runningPids(g);
    if (pids.length) throw new AccountError("GAME_RUNNING", `${g.name}正在运行，先退出游戏（不会替你关游戏）`, { pids });
  };

  // 官方不允许两个区服同时开，所以启动之前各区服都要看
  const openGames = async () => (await Promise.all(Object.entries(GAMES).map(async ([biz, g]) => ({ biz, g, pids: await runningPids(g) })))).filter((o) => o.pids.length);
  const refuseOpen = (open) => {
    if (open.length) throw new AccountError("GAME_RUNNING", `${open[0].g.name}正在运行。同一时间只能开一个游戏，两个区服也不能同时开，要先关掉它`, { game_biz: open[0].biz, pids: open[0].pids });
  };

  // other_running：开着的其他区服。other_desktop：开在别的桌面的区服，有就不能换号
  async function current(biz) {
    const g = gameOf(biz);
    const gameBiz = biz ?? DEFAULT_GAME;
    const [open, away, data] = [await openGames(), await elsewhere(Object.keys(GAMES)), await store.load()];
    const pids = open.find((o) => o.biz === gameBiz)?.pids ?? [];
    const { adl, fp, uid, loggedOut, account, expected, unsure } = await nowOn(g, gameBiz, data);
    const base = { game_biz: gameBiz, is_game_running: pids.length > 0, pids, other_running: open.filter((o) => o.biz !== gameBiz).map((o) => o.biz), other_desktop: away.map((o) => o.biz) };
    if (!adl) return { state: "empty", ...base };
    // snapshot_outdated：同一个号，登录态比存下的新；下次切走时会自动更新
    if (account) return { state: "matched", account: summary(account, account.id), snapshot_outdated: account.fingerprint !== fp, ...base };
    // not_entered：切到 expected 以后还没进过游戏，登录态被游戏刷新了；切号时直接换掉，不拦
    if (expected) return { state: "not_entered", expected: summary(expected), fingerprint: fp.slice(0, 8), detected_uid: null, ...base };
    // logged_out：在游戏里退出登录后没再进游戏，认不出是哪个号；切号时直接换掉，不拦
    // unsure：同一局里换过号、或者连着两局没进大世界，认不准是哪个；切号、加号时当成没存过的号先问
    return { state: loggedOut ? "logged_out" : unsure ? "unsure" : "unsaved", fingerprint: fp.slice(0, 8), detected_uid: uid, ...base };
  }

  async function list(biz) {
    const data = await store.load();
    const games = biz ? [biz] : [...new Set(data.accounts.map((a) => a.game_biz))];
    const cur = {};
    for (const b of games) cur[b] = (await nowOn(gameOf(b), b, data)).account?.id ?? null;
    return data.accounts.filter((a) => !biz || a.game_biz === biz)
      .sort((x, y) => x.game_biz.localeCompare(y.game_biz) || (x.sort_order ?? 0) - (y.sort_order ?? 0) || x.created_at.localeCompare(y.created_at))
      .map((a) => summary(a, cur[a.game_biz]));
  }

  // 按指纹或 Last UID 去重：同一个号只存一份，刷新过的登录态覆盖旧的；update 指定时覆盖那一条（登录态过期、重登后更新）
  // inWorld：调用方确认用户已经进到大世界（加号流程）。2026-12-18 实测：进大世界时登录态已写好，退出游戏后不再变，不用提醒
  async function capture({ biz, alias, uid, update, inWorld = false, expectUid } = {}) {
    const g = gameOf(biz);
    const gameBiz = biz ?? DEFAULT_GAME;
    const warnings = [];
    if (!inWorld && ((await runningPids(g)).length || (await elsewhere([gameBiz])).length)) warnings.push("游戏还开着，注册表里可能还不是最新的登录态；建议退出游戏后再保存一次");
    const explicitUid = checkUid(uid);
    return locked(async () => {
      const data = await store.load();
      // 读登录态也要在锁里：HoYoverse 版是好几个文件，别的命令正在写时会读到一半新一半旧
      const adl = await login.read(g, gameBiz, data);
      if (!adl) throw new AccountError("REGISTRY_EMPTY", `没有找到${g.name}的登录态：先在游戏里登录一次，再退出游戏`);
      const fp = sha256(adl);
      const payload = (await cipher.protect(adl)).toString("base64");
      // 工具改过注册表之后游戏还没重写过 UidInfo 时，uidOf 给 null；已有记录的 UID 也不拿它覆盖
      const { uid: detected, unsure } = await uidOf(g, gameBiz, data);
      if (unsure && !explicitUid && !data.accounts.some((x) => x.game_biz === gameBiz && x.fingerprint === fp)) {
        throw uidUnsure();
      }
      if (expectUid && detected !== expectUid) throw new AccountError("UID_MISMATCH", `现在登录的不是 UID ${expectUid}，没有存`, { logged_in_uid: detected, expected_uid: expectUid });
      const t = now();
      const seen = whoIs(data, gameBiz, fp, detected); // 现在登的是谁，和 --update 要覆盖谁是两回事
      const byUid = !update && seen.byUid;
      let a = update ? find(data, update, gameBiz) : seen.account;
      if (a && a.game_biz !== gameBiz) throw new AccountError("ACCOUNT_NOT_FOUND", `${update} 不是${g.name}的账号`);
      for (const x of [a, seen.account]) if (x) allow(x);
      // 认不出现在登的是谁，就可能正是开了保护的那个（刚切过去还没进大世界，或者那条没记 UID）：另存一份、盖到别的号上都等于绕过保护
      const locks = data.accounts.filter((x) => guarded && x.game_biz === gameBiz && x.protected), noUid = locks.some((x) => !x.uid);
      if (!seen.account && locks.length && (!detected || noUid)) throw maybeProtected(noUid);
      // 覆盖某个号时，游戏记下的 UID 必须就是它。2026-12-18 实测：重登时扫成了另一个号，差点把那个号的登录存进这条记录
      if (update && a.uid && detected && detected !== a.uid) {
        throw new AccountError("UID_MISMATCH", `现在登录的是 UID ${detected}，不是要覆盖的 UID ${a.uid}，没有存。请登录 UID ${a.uid} 再来`,
          { logged_in_uid: detected, expected_uid: a.uid });
      }
      if (update && a.uid && !detected && !explicitUid) warnings.push(`游戏还没记下现在登录的 UID，没法核对是不是 UID ${a.uid}；如果登错了号，请重新登录后再覆盖一次`);
      // 第二道防线：指纹没存过、只靠 UID 认出某个号，备注名却给了别的，多半是新号而游戏记的 UID 还是旧号的。不静默覆盖
      if (byUid && alias && alias !== a.alias) {
        throw new AccountError("UID_MATCHES_OTHER", `这份登录态没存过，但游戏记下的 UID 是“${a.alias}”的。`
          + `如果它确实是“${a.alias}”（游戏刷新了登录态），去掉 --alias 再存，改名用 edit；`
          + `如果是新号，先进到游戏里让游戏记下新号的 UID，再存；要覆盖“${a.alias}”就用 --update`);
      }
      if (!a && !explicitUid && !detected) warnings.push("游戏还没记下这个号的 UID（进到游戏里才会记），UID 先空着：可以用 --uid 指定，或进游戏后再 capture 一次");
      if (alias && data.accounts.some((x) => x !== a && x.game_biz === gameBiz && x.alias === alias)) {
        throw new AccountError("ALIAS_TAKEN", `备注名“${alias}”已经有人用了`);
      }
      const dup = update && seen.account !== a && seen.account;
      if (dup) throw new AccountError("ALREADY_SAVED", `现在登录的是已经存过的“${dup.alias}”，不能再覆盖到另一条`);
      const action = a ? "updated" : "created";
      if (!a) {
        a = { id: randomUUID(), game_biz: gameBiz, auth_mode: "registry_snapshot", sort_order: data.accounts.length, created_at: t };
        a.alias = alias || explicitUid || detected || `账号${data.accounts.filter((x) => x.game_biz === gameBiz).length + 1}`;
        data.accounts.push(a);
      } else if (alias) a.alias = alias;
      Object.assign(a, { fingerprint: fp, payload, status: "active", updated_at: t });
      if (explicitUid) a.uid = explicitUid;
      else if (!a.uid && detected) a.uid = detected;
      await store.save(data);
      audit({ event: "capture", action, id: a.id, alias: a.alias, game_biz: gameBiz, uid: a.uid ?? null, fp: fp.slice(0, 8) });
      return { action, account: summary(a, a.id), warnings };
    });
  }

  // 各区服现在登录着、还没存过的号。只算进过游戏、认得出 UID 的：没登录、退出登录、刚切过去还没进游戏的都不算
  async function unsaved() {
    const all = await Promise.all(Object.keys(GAMES).map((biz) => current(biz)));
    return { unsaved: all.filter((c) => c.state === "unsaved" && c.detected_uid).map((c) => ({ game_biz: c.game_biz, uid: c.detected_uid })) };
  }
  // 存下用户确认过的那几个，写成“区服:UID”，备注名先用 UID。确认之后登录的号变了就跳过，不存没确认过的
  async function saveUnsaved(picks) {
    const now = (await unsaved()).unsaved, saved = [], skipped = [];
    for (const p of picks) {
      const hit = now.find((c) => `${c.game_biz}:${c.uid}` === p);
      if (hit) saved.push((await capture({ biz: hit.game_biz, inWorld: true, expectUid: hit.uid })).account);
      else skipped.push(p);
    }
    return { saved, skipped };
  }

  // 探测到的、确实存在的游戏本体，去重
  const detectExe = async (g) => {
    const out = [];
    for (const p of await launcher.detect(g)) {
      if (exeName(p) === g.exe.toLowerCase() && !out.some((x) => x.toLowerCase() === p.toLowerCase()) && await launcher.exists(p)) out.push(p);
    }
    return out;
  };
  const checkExe = async (g, exe) => {
    if (!/^([A-Za-z]:[\\/]|\\\\)/.test(exe)) throw new AccountError("INVALID_EXE_PATH", "要写游戏本体的完整路径");
    if (exeName(exe) !== g.exe.toLowerCase()) {
      throw new AccountError("INVALID_EXE_PATH", `要选游戏本体 ${g.exe}，不是启动器或别的程序（选启动器会停在启动器界面）`);
    }
    if (!(await launcher.exists(exe))) throw new AccountError("INVALID_EXE_PATH", `找不到这个文件：${exe}`);
  };

  // 游戏路径和启动参数：不带 exe、args 是查看（附带探测结果），带了是设置。args 传空字符串清掉
  async function profile({ biz, exe, args } = {}) {
    const g = gameOf(biz);
    const gameBiz = biz ?? DEFAULT_GAME;
    const detected = await detectExe(g);
    if (exe === undefined && args === undefined) {
      return { game_biz: gameBiz, profile: (await store.load()).profiles?.[gameBiz] ?? null, detected_exe_paths: detected };
    }
    if (exe !== undefined) await checkExe(g, exe);
    return locked(async () => {
      const data = await store.load();
      const p = { ...(data.profiles?.[gameBiz] ?? {}), updated_at: now() };
      if (exe !== undefined) p.exe_path = exe;
      if (args !== undefined) p.launch_args = args;
      data.profiles = { ...(data.profiles ?? {}), [gameBiz]: p };
      await store.save(data);
      audit({ event: "profile", game_biz: gameBiz });
      return { game_biz: gameBiz, profile: p, detected_exe_paths: detected };
    });
  }

  // 启动游戏本体：先用设置的路径，没设置就用探测到的。工作目录是游戏所在目录。
  // 以启动后看到游戏进程为准，看不到就报“未确认”。第 2 期的票据参数会接在 launch_args 后面
  async function startGame(g, gameBiz) {
    await refuseElsewhere();
    refuseOpen(await openGames());
    const p = (await store.load()).profiles?.[gameBiz] ?? {};
    let exe = p.exe_path, source = "profile";
    if (exe) {
      if (!(await launcher.exists(exe))) throw exeGone(exe);
    } else {
      [exe] = await detectExe(g);
      source = "detected";
      if (!exe) throw new AccountError("GAME_PATH_UNKNOWN", `找不到${g.name}的游戏本体：用 profile --exe 设置 ${g.exe} 的完整路径`);
    }
    const how = (await launcher.start({ exe, args: p.launch_args ?? "", cwd: exe.replace(/[\\/][^\\/]+$/, ""), biz: gameBiz })) ?? {};
    for (let i = 0; i < 20; i++) {
      const pids = await runningPids(g);
      if (pids.length) {
        audit({ event: "launch", game_biz: gameBiz, pid: pids[0] });
        const front = await launcher.toFront(g).catch(() => false); // 没放成不算启动失败
        return { launched: true, pid: pids[0], exe_path: exe, exe_source: source, ...how, in_front: front };
      }
      await sleep(1000);
    }
    throw new AccountError("LAUNCH_UNCONFIRMED", "已经发出启动，但 20 秒内没看到游戏进程，请看一眼屏幕", { exe_path: exe, ...how });
  }
  // 启动失败不影响已经切好的号：结果里照实写 launched:false 和原因
  const tryStart = async (g, gameBiz) => {
    try { return await startGame(g, gameBiz); } catch (e) {
      return { launched: false, error: { code: e.code ?? "INTERNAL", message: e.message, ...(e.details ? { details: e.details } : {}) } };
    }
  };

  const launch = async ({ biz } = {}) => startGame(gameOf(biz), biz ?? DEFAULT_GAME);

  // 目标账号解密并校验，再看登录态有没有地方写。替用户关游戏之前也先做一遍，免得关了游戏才发现切不了
  const target = async (data, ref, biz, restoring) => {
    const a = find(data, ref, biz);
    if (!restoring) allow(a);
    let adl;
    try { adl = await cipher.unprotect(Buffer.from(a.payload, "base64")); } catch (e) { if (e instanceof AccountError) throw e; adl = null; }
    if (!adl || sha256(adl) !== a.fingerprint) {
      throw new AccountError("CREDENTIAL_DECRYPT_FAILED", "解不开或校验不过：可能换了电脑或 Windows 用户，需要重新登录后用 capture --update 更新");
    }
    const g = gameOf(a.game_biz);
    if (g.loginDir) await exeOf(a.game_biz, data, true);
    return { a, g, adl };
  };

  // 当前登录的号没存过：换掉以后注册表里就没有它了，游戏的账号选择框里也看不到，只能重新扫码登录。
  // 工具换的是整份登录记录，游戏里用“登录其他账号”新登、进过游戏的号最容易碰上。discardUnsaved：用户确认不要它。
  // 在游戏里退出登录后没再进游戏（loggedOut）的不拦：认不出是哪个号，加号走专门的流程，这种直接换掉。
  // 工具切号后还没进游戏（expected）的也不拦：那个号的快照还在、还能用
  const unsavedGuard = (cur, discardUnsaved) => {
    if (!cur.adl || cur.account || cur.loggedOut || cur.expected || discardUnsaved) return;
    throw unsavedLogin("换掉以后要重新扫码才能登回来。", cur.unsure, { fingerprint: cur.fp.slice(0, 8), detected_uid: cur.uid });
  };
  const discardedOf = (cur) => (cur.adl && !cur.account
    ? { fingerprint: cur.fp.slice(0, 8), detected_uid: cur.uid, reason: cur.loggedOut ? "logged_out" : cur.expected ? "not_entered" : "confirmed" } : null);

  // 替用户关游戏：先请它自己退出，超时再强制。没关掉就报错
  async function closeGame(g, biz) {
    const pids = await runningPids(g);
    if (!pids.length) return null;
    if (!proc.close) throw new AccountError("NOT_SUPPORTED", "这里不能替你关游戏");
    const how = await proc.close(g.process, biz);
    const left = await runningPids(g);
    if (left.length) throw new AccountError("GAME_RUNNING", `${g.name}没能关掉`, { pids: left });
    audit({ event: "close", game_biz: biz, method: how.method, via: how.via });
    return { ...how, pids };
  }

  // forceClose：游戏开着就先替用户关掉（先请它自己退出，超时再强制），关掉以后再切。
  // 已经是这个号就不关。andLaunch：要启动游戏的，别的区服开着也算，同样先关。
  // 关游戏不在 store.lock 里做：可能要等用户点权限框，等太久那把锁会被当成残留
  // restoring：加号取消后换回原来就登着的号，开了保护也要换回去，命令行给不了这一项
  async function switchTo(ref, { biz, launch: andLaunch = false, forceClose = false, discardUnsaved = false, restoring = false } = {}) {
    let closed = null;
    if (forceClose || andLaunch) {
      const data = await store.load();
      const { a, g } = await target(data, ref, biz, restoring);
      await refuseElsewhere(andLaunch ? undefined : [a.game_biz]); // 先看这个，别白关了这边的
      const open = (await openGames()).filter((o) => andLaunch || o.biz === a.game_biz);
      if (!forceClose) refuseOpen(open);
      if (open.length) {
        const cur = await nowOn(g, a.game_biz, data);
        if (cur.account === a && open.some((o) => o.biz === a.game_biz)) {
          return { switched: summary(a, a.id), already_current: true, refreshed: null, closed: null, note: "已经是这个号，游戏没关" };
        }
        unsavedGuard(cur, discardUnsaved); // 关游戏之前就拦下，别白关
        for (const o of open) closed = { ...await closeGame(o.g, o.biz), ...(o.biz !== a.game_biz && { game_biz: o.biz }) };
      }
    }
    const result = await switchLocked(ref, { biz, discardUnsaved, restoring });
    if (closed) result.closed = closed;
    if (andLaunch) result.launch = await tryStart(gameOf(result.switched.game_biz), result.switched.game_biz);
    return result;
  }

  async function switchLocked(ref, { biz, discardUnsaved = false, restoring = false } = {}) {
    return locked(async () => {
      const data = await store.load();
      const { a, g, adl } = await target(data, ref, biz, restoring);
      await gameClosed(g);
      const before = await login.raw(g, a.game_biz, data);
      const cur = await nowOn(g, a.game_biz, data);
      const refreshed = await refreshIfNewer(cur, data, a.game_biz);
      if (cur.account === a) return { switched: summary(a, a.id), already_current: true, refreshed };
      unsavedGuard(cur, discardUnsaved);
      const discarded = discardedOf(cur);
      const uidEntry = a.uid && g.uidType !== "none" ? encodeUid(g.uidType, a.uid) : null;
      const uidBefore = uidEntry ? await reg.read(g.key, g.uid) : undefined;
      const { error, rolledBack } = await changeLogin(data, a.game_biz, {
        to: a,
        change: async () => {
          await login.write(g, a.game_biz, data, adl);
          if (uidEntry) await reg.write(g.key, g.uid, uidEntry);
          const back = await login.read(g, a.game_biz, data);
          if (!back || sha256(back) !== a.fingerprint) throw new Error("写入后读回的登录态对不上");
        },
        undo: async () => {
          await putBack(g, a.game_biz, data, before);
          if (uidEntry) await reg.write(g.key, g.uid, uidBefore ?? null);
        },
      });
      if (error) {
        audit({ event: "switch_failed", id: a.id, alias: a.alias, game_biz: a.game_biz, rolled_back: rolledBack });
        throw writeFailed("写登录记录失败", error, rolledBack);
      }
      audit({ event: "switch", id: a.id, alias: a.alias, game_biz: a.game_biz, uid: a.uid ?? null, fp: a.fingerprint.slice(0, 8), ...(discarded && { discarded_unsaved: discarded.fingerprint }) });
      return { switched: summary(a, a.id), already_current: false, refreshed, ...(discarded && { discarded_unsaved: discarded }) };
    });
  }

  async function edit(ref, { biz, alias, uid, status, sort, protect } = {}) {
    if (status != null && !STATUSES.includes(status)) throw new AccountError("INVALID_STATUS", `状态只能是 ${STATUSES.join(" 或 ")}`);
    return locked(async () => {
      const data = await store.load();
      const a = allow(find(data, ref, biz));
      if (alias && data.accounts.some((x) => x !== a && x.game_biz === a.game_biz && x.alias === alias)) {
        throw new AccountError("ALIAS_TAKEN", `备注名“${alias}”已经有人用了`);
      }
      if (alias) a.alias = alias;
      if (uid !== undefined) a.uid = checkUid(uid) ?? undefined;
      if (status) a.status = status;
      if (sort !== undefined) a.sort_order = Number(sort) || 0;
      if (protect !== undefined) a.protected = protect;
      a.updated_at = now();
      await store.save(data);
      audit({ event: "edit", id: a.id, alias: a.alias, game_biz: a.game_biz, ...(protect !== undefined && { protected: protect }) });
      return summary(a);
    });
  }

  // 只删记录，不动注册表里当前的登录态
  async function remove(ref, { biz } = {}) {
    return locked(async () => {
      const data = await store.load();
      const a = allow(find(data, ref, biz));
      data.accounts = data.accounts.filter((x) => x !== a);
      await store.save(data);
      audit({ event: "remove", id: a.id, alias: a.alias, game_biz: a.game_biz });
      return { removed: summary(a) };
    });
  }

  // 加新号用：清掉注册表里的登录态，下次开游戏会要求登录。
  // 当前号没存过就拒绝（同切号），免得清掉后找不回来。keep：只更新当前号的存档，不清（HoYoverse 版加号用）
  async function clear({ biz, discardUnsaved = false, keep = false } = {}) {
    const g = gameOf(biz);
    const gameBiz = biz ?? DEFAULT_GAME;
    return locked(async () => {
      await gameClosed(g);
      const data = await store.load();
      const cur = await nowOn(g, gameBiz, data);
      if (!cur.adl) return { cleared: false, note: "本来就没有登录态" };
      unsavedGuard(cur, discardUnsaved);
      const refreshed = await refreshIfNewer(cur, data, gameBiz);
      if (keep) return { cleared: false, saved_as: cur.account ? summary(cur.account) : null, refreshed };
      const before = await login.raw(g, gameBiz, data);
      const { error, rolledBack } = await changeLogin(data, gameBiz, {
        change: async () => {
          await login.write(g, gameBiz, data, null);
          if (await login.read(g, gameBiz, data)) throw new Error("清完读回仍有登录态");
        },
        undo: () => putBack(g, gameBiz, data, before),
      });
      if (error) throw writeFailed("清除失败", error, rolledBack);
      const discarded = discardedOf(cur);
      audit({ event: "clear", id: cur.account?.id ?? null, alias: cur.account?.alias ?? null, game_biz: gameBiz, ...(discarded && { discarded: discarded.fingerprint }) });
      return { cleared: true, saved_as: cur.account ? summary(cur.account) : null, refreshed, ...(discarded && { discarded_unsaved: discarded }) };
    });
  }

  // 一次给出当前状态和账号列表，给 MCP 用
  async function overview(biz) {
    return { current: await current(biz), accounts: await list(biz ?? DEFAULT_GAME) };
  }

  // 加号流程（add.mjs）用：关游戏
  const closeFor = (biz) => closeGame(gameOf(biz), biz ?? DEFAULT_GAME);

  // 会动登录态或启动游戏的都先拿启动锁。加号流程要连着做几步：exclusive(fn) 拿一次锁，fn 里用传进来的这几个，不再各自拿；
  // 要等很久的，隔一阵调一次 renew，免得锁被当成残留
  const steps = { switchTo, clear, launch, closeGame: closeFor };
  const exclusive = async (fn) => {
    const release = await store.launchLock();
    try { return await fn({ ...steps, renew: release.renew }); } finally { await release(); }
  };
  return { current, list, overview, refuseElsewhere, unsaved, saveUnsaved, capture, edit, remove, profile, exclusive,
    switchTo: (ref, o) => exclusive((x) => x.switchTo(ref, o)), clear: (o) => exclusive((x) => x.clear(o)), launch: (o) => exclusive((x) => x.launch(o)) };
}

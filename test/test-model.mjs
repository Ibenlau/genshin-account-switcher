// 防丢号的红线测试：把“游戏会怎么写登录、UidInfo.txt、日志和 Last UID”做成小模型，配真的 createSwitcher 和 uid.mjs，
// 穷举玩家和工具的先后顺序，不许有一种顺序会让某个号的存档里装进别的号（或已退出的空登录）。由 test.mjs 调用，不碰文件
import assert from "node:assert/strict";
import { GAMES, createSwitcher, encodeUid, judgeLogs } from "../app/core.mjs";

const ENTER = "OnPostEnterSceneRsp\n", OUT = "OnLogout\n", NONE = "NoAccountForAutoLogin\n";
const UIDS = { A: "100000001", B: "100000002", C: "100000003" };
const bytesOf = (login) => Buffer.from(JSON.stringify(login)), loginIn = (bytes) => JSON.parse(bytes.toString());

// st：open 游戏开着；login 现在的登录 { who, ver }，who 为 null 是已退出的空登录；log、prev 这一局和上一局的日志；first 这一局还没进过大世界
function toolOn(st, biz) {
  const g = GAMES[biz], tick = () => new Date(st.t += 10).toISOString();
  return createSwitcher({
    reg: {
      read: async (_, name) => (name === g.uid ? st.lastUid && encodeUid(g.uidType, st.lastUid) : st.login && { kind: "binary", bytes: bytesOf(st.login) }),
      write: async (_, name, e) => { if (name === g.uid) st.lastUid = e && e.bytes.toString().replace(/\0/g, ""); else st.login = e && loginIn(e.bytes); },
    },
    files: { read: async () => (st.login ? [{ name: "x", bytes: bytesOf(st.login) }] : []), write: async (_, files) => { st.login = files.length ? loginIn(files[0].bytes) : null; } },
    proc: { running: async () => [], elsewhere: async () => [] },
    cipher: { protect: async (b) => b, unprotect: async (b) => b },
    store: { load: async () => structuredClone(st.store), save: async (d) => { st.store = structuredClone(d); }, lock: async () => async () => {}, launchLock: async () => async () => {} },
    launcher: { detect: async () => [`D:\\G\\${g.exe}`], exists: async () => true },
    uidHint: { lastLogin: async () => st.uidInfo && { text: st.uidInfo.uid, mtimeMs: st.uidInfo.t, ...judgeLogs(st.log, () => st.prev) } },
    now: tick,
  });
}

function movesOf(biz) {
  const keeps = Boolean(GAMES[biz].loginDir); // HoYoverse 版：启动时没有能自动登录的号会记一笔；同一局里换号会更新 Last UID
  const signIn = (who) => (s) => { if (!s.open || s.login?.who) return false; s.login = { who, ver: s.ver++ }; };
  const game = {
    打开: (s) => {
      if (s.open) return false;
      Object.assign(s, { open: true, inWorld: false, first: true, prev: s.log, log: "" });
      if (s.login?.who) s.login = { who: s.login.who, ver: s.ver++ }; else if (keeps) s.log = NONE; // 自动登录会刷新登录态
    },
    关掉: (s) => { if (!s.open) return false; s.open = s.inWorld = false; },
    进大世界: (s) => {
      if (!s.open || s.inWorld || !s.login?.who) return false;
      s.inWorld = true; s.log += ENTER;
      if (s.first) Object.assign(s, { first: false, uidInfo: { uid: UIDS[s.login.who], t: s.t += 10 } }); // 每局只写一次
      if (keeps) s.lastUid = UIDS[s.login.who];
    },
    退出登录: (s) => { if (!s.open || !s.login?.who) return false; s.inWorld = false; s.log += OUT; s.login = { who: null, ver: s.ver++ }; },
    登A: signIn("A"), 登B: signIn("B"),
  };
  const tool = { 切到C: (t) => t.switchTo("C", { biz }), 切到A: (t) => t.switchTo("A", { biz }), 存当前: (t) => t.capture({ biz }), 加号清登录: (t) => t.clear({ biz, keep: keeps }) };
  return { game, tool };
}

async function explore(biz, depth) {
  const { game, tool } = movesOf(biz), keeps = Boolean(GAMES[biz].loginDir);
  const inside = (a) => { const b = Buffer.from(a.payload, "base64"); return keeps ? Buffer.from(JSON.parse(b.toString()).files[0].b64, "base64") : b; };
  // 认不出 UID 时存的那种（没记 UID，存的时候提醒过）不算
  const wrong = (s) => s.store.accounts.find((a) => a.uid && a.uid !== UIDS[loginIn(inside(a)).who]);
  // 走到同一种局面就不再往下重复走。版本号和时间只看相对关系
  const key = (s) => JSON.stringify([s.open, s.inWorld, s.first, s.login?.who, s.log, s.prev, s.uidInfo.uid, s.lastUid, s.uidInfo.t > Date.parse(s.store.marks?.[biz] ?? 0),
    s.store.accounts.map((a) => [a.uid, a.id === s.store.last_switch?.[biz], inside(a).equals(bytesOf(s.login))])]);
  const st = { t: 1000, ver: 1, open: false, inWorld: false, first: false, login: null, log: "", prev: "", uidInfo: null, lastUid: null, store: { accounts: [] } };
  for (const who of ["C", "A"]) { // 起点：丙、甲各存过一次，甲刚玩完
    Object.assign(st, { login: { who, ver: st.ver++ }, prev: st.log, log: ENTER, uidInfo: { uid: UIDS[who], t: st.t += 10 }, lastUid: UIDS[who] });
    await toolOn(st, biz).capture({ biz, alias: who });
  }
  const seen = new Set(), bad = [];
  let edge = [{ st, path: [] }], steps = 0;
  for (let d = 0; d < depth; d++) {
    const next = [];
    for (const { st, path } of edge) for (const name of [...Object.keys(game), ...(st.open ? [] : Object.keys(tool))]) {
      const s = structuredClone(st);
      if (name in game) { if (game[name](s) === false) continue; }
      else try { await tool[name](toolOn(s, biz)); } catch (e) { if (!e.code) throw e; continue; } // 拒绝就是没动
      steps++;
      const a = wrong(s);
      if (a) { bad.push(`${[...path, name].join(" → ")}：${a.alias} 里装了 ${loginIn(inside(a)).who ?? "空登录"}`); continue; }
      if (s.log.split("\n").length > 6 || seen.has(key(s))) continue;
      seen.add(key(s));
      next.push({ st: s, path: [...path, name] });
    }
    edge = next;
  }
  return { steps, bad };
}

export async function runModelTests(ok, depth = 10) {
  let total = 0;
  for (const biz of Object.keys(GAMES)) {
    const { steps, bad } = await explore(biz, depth);
    assert.deepEqual(bad.slice(0, 5), [], `${biz}：有 ${bad.length} 种走法会把号存混`);
    total += steps;
  }
  assert.ok(total > 1000, "真的走开了");
  ok(`穷举开关游戏、换号、切号的先后顺序（${total} 步）：两个区服都不会把一个号的登录存进另一个号`);
}

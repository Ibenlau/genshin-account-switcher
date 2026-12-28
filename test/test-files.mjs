// HoYoverse 版：登录态是游戏目录里的 HoYoPass 文件夹。test.mjs 会跑它
import assert from "node:assert/strict";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addAccount } from "../app/add.mjs";
import { GAMES, createSwitcher, encodeUid, loggedOutSinceEnter, uidInfoOutdated } from "../app/core.mjs";
import { loginFilesDenied } from "../app/errors.mjs";
import { packFiles, unpackFiles } from "../app/login.mjs";
import { A, B, fakeEnv, login, rejects } from "./test-fake.mjs";

const biz = "hk4e_global", exe = "D:\\G\\GenshinImpact.exe", dir = join("D:/G", "GenshinImpact_Data/SDKCaches/HoYoPass");
const state = (n) => [{ name: "AB12/HYPass_2", bytes: Buffer.from([0, 255, n, 0x80]) }, { name: "AB12/HYPass_2.crc", bytes: Buffer.from([n]) }];

export async function runFilesTests(ok, tmp) {
  const e = fakeEnv(join(tmp, "global"));
  const s = createSwitcher(e.deps);
  // 进过游戏：文件夹里是这个号，UidInfo 记下 UID
  const play = (n, uid) => { e.files.dirs.set(dir, state(n)); e.uidHint.uid = uid; e.uidHint.mtimeMs = e.tick(); e.uidHint.loggedOut = false; };
  const now = () => e.files.dirs.get(dir)?.[0]?.bytes[2];

  assert.equal((await s.current(biz)).state, "empty", "找不到游戏");
  Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
  assert.equal((await createSwitcher(e.deps).current(biz)).state, "empty");
  const g = createSwitcher(e.deps);
  e.files.dirs.set(dir, state(9));
  assert.equal((await g.current(biz)).state, "logged_out", "有文件但没进过游戏，不当成登录着");
  assert.deepEqual((await g.unsaved()).unsaved, []);

  play(1, "800000001");
  assert.deepEqual((await g.unsaved()).unsaved, [{ game_biz: biz, uid: "800000001" }]);
  await g.saveUnsaved([`${biz}:800000001`]);
  play(2, "800000002");
  await rejects(g.switchTo("800000001", { biz }), "UNSAVED_LOGIN");
  await g.capture({ biz, alias: "乙" });
  play(3, "800000002"); // 玩了一局，登录态被刷新
  const r = await g.switchTo("800000001", { biz });
  assert.deepEqual([r.refreshed, now()], ["乙", 1]);
  await g.switchTo("乙", { biz });
  assert.equal(now(), 3, "切回来用的是刷新过的那份");
  ok("HoYoverse 版：登录文件夹整份存、整份换，没进过游戏的不算登录着");

  play(3, "800000002");
  e.files.failWrite = true;
  await assert.rejects(g.switchTo("800000001", { biz }), (x) => x.code === "REGISTRY_WRITE_FAILED" && x.details.rolled_back === true);
  assert.deepEqual(e.files.dirs.get(dir), state(3), "写到一半失败，全部恢复");
  await g.clear({ biz });
  assert.deepEqual(e.files.dirs.get(dir), []);
  e.files.dirs.set(dir, state(0)); // 打开游戏又关掉，没登录
  await g.switchTo("乙", { biz }); // 不拦
  assert.equal(now(), 3);
  ok("HoYoverse 版：写失败回滚；清掉后没登录不拦切号");

  {
    // 游戏装在 Program Files：怎么写都写不进去，回滚也一样，但一个字节没变，就是和切换前一样
    const e = fakeEnv(join(tmp, "global-denied")), s = createSwitcher(e.deps), disk = () => readFileSync(join(tmp, "global-denied", "accounts.json"), "utf8");
    Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
    for (const [n, uid] of [[1, "800000001"], [2, "800000002"]]) { e.files.dirs.set(dir, state(n)); Object.assign(e.uidHint, { uid, mtimeMs: e.tick() }); await s.capture({ biz }); }
    const before = JSON.parse(disk());
    e.files.write = async () => { throw loginFilesDenied("C:/Program Files/G/HoYoPass"); };
    for (const go of [() => s.switchTo("800000001", { biz }), () => s.clear({ biz })]) {
      await assert.rejects(go(), (x) => x.code === "LOGIN_FILES_DENIED" && x.details.system_dir === true && x.details.rolled_back === true && /Program Files/.test(x.message));
      assert.deepEqual([JSON.parse(disk()), e.files.dirs.get(dir)], [before, state(2)], "没切成，账号库里不能留着“切过了”的记号");
    }
    // 新文件刚写完就被占住：核对时读不了，回滚前比对那一次也读不了，照样要写回去
    e.files.write = async (d, entries) => { e.files.dirs.set(d, entries); };
    for (const go of [() => s.switchTo("800000001", { biz }), () => s.clear({ biz })]) {
      const { read, write } = e.files;
      let busy = 0;
      e.files.write = async (...a) => { busy = 2; await write(...a); };
      e.files.read = async (d) => { if (busy-- > 0) throw loginFilesDenied(d); return read(d); };
      await assert.rejects(go(), (x) => x.code === "LOGIN_FILES_DENIED" && x.details.rolled_back === true);
      Object.assign(e.files, { read, write });
      assert.deepEqual([JSON.parse(disk()), e.files.dirs.get(dir)], [before, state(2)], "换回原来的登录");
    }
    e.launcher.candidates = [];
    await rejects(createSwitcher(e.deps).switchTo("800000001", { biz }), "GAME_PATH_UNKNOWN");
    ok("HoYoverse 版：写不了登录文件夹、找不到游戏时，照实说原因，不说成“没恢复”；刚写完读不了也会换回去");
  }
  {
    // 设置的那份游戏在移动硬盘上，没插；另外探测到一份旧的，里面是早先登过的别的号
    const e = fakeEnv(join(tmp, "global-moved")), s = createSwitcher(e.deps), X = "X:\\G\\GenshinImpact.exe", at = (d) => join(d, GAMES[biz].loginDir);
    Object.assign(e.launcher, { candidates: [X, exe], files: new Set([X, exe]) });
    await s.profile({ biz, exe: X });
    for (const [n, uid] of [[1, "800000001"], [2, "800000002"]]) { e.files.dirs.set(at("X:/G"), state(n)); Object.assign(e.uidHint, { uid, mtimeMs: e.tick() }); await s.capture({ biz }); }
    e.files.dirs.delete(at("X:/G"));
    e.files.dirs.set(at("D:/G"), state(9));
    e.launcher.files.delete(X);
    const disk = () => readFileSync(join(tmp, "global-moved", "accounts.json"), "utf8"), before = disk(), gone = createSwitcher(e.deps);
    assert.equal((await gone.current(biz)).state, "empty");
    e.proc.otherPids = [7];
    for (const o of [{ biz, forceClose: true }, { biz, forceClose: true, launch: true }]) {
      await assert.rejects(gone.switchTo("800000001", o), (x) => x.code === "INVALID_EXE_PATH" && x.message.includes(X) && /profile --exe/.test(x.message));
    }
    assert.equal(e.proc.closes, 0, "反正切不了，不白关游戏");
    e.proc.otherPids = [];
    await rejects(gone.switchTo("800000001", { biz }), "INVALID_EXE_PATH");
    assert.deepEqual([disk(), e.files.dirs.get(at("D:/G")), e.files.dirs.has(at("X:/G"))], [before, state(9), false], "旧副本里的登录不存进任何号，也不往没了的位置写");
    ok("HoYoverse 版：设置的游戏路径没了就停下说清楚，不碰探测到的另一份游戏");
  }

  // --- 加号：不清登录。默认登着的旧号先进了大世界，不存、不报错，继续等 ---
  const adding = async (name, steps, opts, before = async () => {}) => {
    const e = fakeEnv(join(tmp, `global-${name}`)), s = createSwitcher(e.deps);
    Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
    const set = (n, uid) => { e.files.dirs.set(dir, state(n)); e.uidHint.uid = uid; e.uidHint.mtimeMs = e.tick(); e.uidHint.loggedOut = false; };
    // 和真游戏一样：UidInfo 只在这一局第一次进大世界时写，之后换号再进只更新 Last UID
    let first = true;
    const g = GAMES[biz], lastUid = (uid) => e.values.set(`${g.key}|${g.uid}`, encodeUid(g.uidType, uid));
    const enter = (n, uid) => {
      if (first) set(n, uid); else { e.files.dirs.set(dir, state(n)); Object.assign(e.uidHint, { loggedOut: false, outdated: true }); }
      first = false;
      lastUid(uid);
      e.gameLog.enter();
    };
    set(2, "800000002"); await s.capture({ biz, alias: "乙" });
    set(1, "800000001"); await s.capture({ biz, alias: "甲" });
    await before({ e, s, set });
    const script = steps({ e, enter, lastUid }).flatMap((x) => [x, () => {}, () => {}]), stages = [];
    let t = 0;
    const deps = { ...e.deps, sleep: async () => { t += 1500; script.shift()?.(); }, nowMs: () => t };
    const run = addAccount(s, deps, { biz, waitMs: 60_000, onProgress: (x) => stages.push(x), ...opts });
    return { e, s, stages, run, files: () => e.files.dirs.get(dir)[0].bytes[2] };
  };
  {
    let atLaunch;
    const a = await adding("add", ({ e, enter, lastUid }) => [
      () => { atLaunch = e.files.dirs.get(dir)[0].bytes[2]; },
      () => enter(4, "800000001"), () => e.gameLog.enter(), // 旧号自动进了大世界，又传送了一次
      () => { e.uidHint.loggedOut = true; },
      () => enter(5, "800000002"), // 又选成了另一个存过的号
      () => { enter(6, "800000003"); lastUid("800000001"); }, // 游戏还没来得及写：认不准，先不存
      () => lastUid("800000003"),
    ], { alias: "丙" });
    const r = await a.run;
    assert.equal(atLaunch, 1, "开游戏时登录记录还在");
    assert.deepEqual([r.added, r.account.alias, r.account.uid, r.cleared.cleared], [true, "丙", "800000003", false]);
    assert.deepEqual(a.stages, ["launching", "waitingKeep", "waitingOther", "waitingOther", "saving"], "每换一个别的号提醒一次");
    assert.deepEqual((await a.s.list(biz)).map((x) => x.uid), ["800000002", "800000001", "800000003"]);
    ok("HoYoverse 版加号：不清登录；旧号先进大世界不存、不报错，等到新号才存");
  }
  {
    const steps = ({ e, enter }) => [() => enter(4, "800000001"), () => { e.proc.otherPids = []; }];
    const a = await adding("cancel", steps, { alias: "丙" });
    const r = await a.run;
    assert.deepEqual([r.cancelled, r.restored, r.entered_other, a.files()], [true, "甲", "甲", 4], "关掉就是取消，旧号的新登录留着");
    const out = await adding("cancel-out", ({ e }) => [() => { e.files.dirs.set(dir, state(0)); e.uidHint.loggedOut = true; }, () => { e.proc.otherPids = []; }], { alias: "丙" });
    assert.equal((await out.run).restored, "甲");
    assert.equal(out.files(), 1, "退出登录后关掉：换回原来的号");
    const late = await (await adding("timeout", ({ enter }) => [() => enter(4, "800000001")], { alias: "丙", waitMs: 9000 })).run;
    assert.deepEqual([late.timed_out, late.entered_other], [true, "甲"]);
    ok("HoYoverse 版加号：旧号进过再关掉是取消，退出登录后关掉会换回来，超时写明进的是别的号");
  }
  {
    // 2026-12-19 实测发现：同一局里换号，UidInfo 还是旧号的。认错的话，新号的登录会存进旧号的记录
    const e = fakeEnv(join(tmp, "global-relogin")), s = createSwitcher(e.deps), g = GAMES[biz];
    Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
    const save = async (n, uid) => { e.files.dirs.set(dir, state(n)); Object.assign(e.uidHint, { uid, mtimeMs: e.tick() }); await s.capture({ biz }); };
    await save(2, "800000002"); await save(1, "800000001");
    e.files.dirs.set(dir, state(5));
    e.uidHint.outdated = true;
    for (const same of [null, "800000001"]) {
      if (same) e.values.set(`${g.key}|${g.uid}`, encodeUid(g.uidType, same));
      assert.equal((await s.current(biz)).state, "unsure");
      await rejects(s.capture({ biz }), "UID_UNSURE");
      await rejects(s.switchTo("800000001", { biz }), "UNSAVED_LOGIN");
    }
    e.values.set(`${g.key}|${g.uid}`, encodeUid(g.uidType, "800000002"));
    assert.equal((await s.switchTo("800000001", { biz })).refreshed, "800000002", "更新的是真正登着的那个号");
    assert.deepEqual(e.files.dirs.get(dir), state(1), "800000001 的存档没被盖掉");
    // 米哈游版的 Last UID 不可信：只说认不准
    const c = fakeEnv(join(tmp, "cn-relogin")), k = createSwitcher(c.deps);
    login(c, A, "100000001"); await k.capture({ alias: "甲" });
    login(c, B, "100000001"); c.uidHint.outdated = true;
    c.values.set(`${GAMES.hk4e_cn.key}|${GAMES.hk4e_cn.uid}`, encodeUid(g.uidType, "100000002"));
    assert.equal((await k.current()).state, "unsure");
    await assert.rejects(k.switchTo("甲"), (x) => x.code === "UNSAVED_LOGIN" && /重新打开/.test(x.message) && !/capture/.test(x.message), "这时候存也会被拒，不能叫人先存");
    ok("同一局里换过号：不信旧的 UidInfo，认不准就不存、不覆盖");
  }
  {
    const r = await (await adding("update", ({ enter }) => [() => enter(4, "800000001"), () => enter(7, "800000009"), () => enter(8, "800000002")], { update: "乙" })).run;
    assert.deepEqual([r.added, r.action, r.account.alias], [true, "updated", "乙"], "重新登录：等到要覆盖的那个号");
    const unsaved = async ({ set }) => set(3, "800000007");
    await rejects((await adding("unsaved", () => [], { alias: "丙" }, unsaved)).run, "UNSAVED_LOGIN");
    const d = await (await adding("drop", ({ enter }) => [() => enter(3, "800000007"), () => enter(6, "800000003")], { alias: "丙", discardUnsaved: true }, unsaved)).run;
    assert.equal(d.account.uid, "800000003", "说过不要存的号，进了大世界也不存成新号");
    ok("HoYoverse 版加号：重新登录登成别的号继续等；没存过的号先问，不会被当成新号");
  }

  assert.deepEqual(unpackFiles(packFiles(state(5).reverse())), state(5));
  const one = (name) => [{ name, bytes: Buffer.from("x") }];
  for (const name of ["a b/登录 1.dat", ".state", "a/.x/b-1_2.bin", "a..b", "é"]) assert.deepEqual(unpackFiles(packFiles(one(name))), one(name), `存得进就要换得回：${name}`);
  for (const name of ["../x", "a/../../x", "a/.. /x", "C:/x", "/x", "a\\x", "a//x", "x.", ""]) {
    const stored = Buffer.from(JSON.stringify({ v: 1, files: [{ name, b64: "eA==" }] })); // 不经过存的那一步，直接拿来换回
    for (const f of [() => packFiles(one(name)), () => unpackFiles(stored)]) assert.throws(f, { code: "LOGIN_FILES_INVALID" }, `存和换回都要拒绝：${name}`);
  }
  const enter = "PlayerModule OnPostEnterSceneRsp\n", out = "LogoutWithConfirm: Confirm logout\n", none = "Auto login failed with code: NoAccountForAutoLogin\n";
  assert.deepEqual([out + none + enter, enter + out, none, ""].map(loggedOutSinceEnter), [false, true, true, false]);
  assert.deepEqual([enter, enter + out, enter + out + none + enter, none + enter, ""].map((l) => uidInfoOutdated(l)), [false, true, true, false, false]);
  assert.deepEqual([uidInfoOutdated("", enter + out + enter), uidInfoOutdated(enter, enter + out + enter)], [true, false], "这一局还没进大世界，看上一局");
  if (process.platform === "win32") {
    const { winFiles } = await import("../app/win.mjs");
    const real = join(tmp, "HoYo Pass");
    assert.deepEqual(await winFiles.read(real), []);
    mkdirSync(join(real, "old"), { recursive: true });
    writeFileSync(join(real, "old", "extra"), "x");
    await winFiles.write(real, state(7));
    assert.deepEqual(await winFiles.read(real), state(7), "多出来的文件删掉，其余原样");
    await winFiles.write(real, []);
    assert.deepEqual(await winFiles.read(real), []);

    // 整份一起换：新的没写成时原来那份一个字节不动；换到一半断了，读到的还是原来那份；有程序开着里面的文件也换得了
    await winFiles.write(real, state(8));
    const around = () => readdirSync(tmp).filter((n) => n.startsWith("HoYo Pass"));
    await assert.rejects(winFiles.write(real, [...state(1), { name: "AB12", bytes: Buffer.from("x") }])); // 和文件夹重名，写不出来
    assert.deepEqual([await winFiles.read(real), around()], [state(8), ["HoYo Pass"]]);
    renameSync(real, `${real}.bak`);
    mkdirSync(`${real}.stage`);
    assert.deepEqual(await winFiles.read(real), state(8));
    await winFiles.write(real, state(9));
    assert.deepEqual([await winFiles.read(real), around()], [state(9), ["HoYo Pass"]]);
    const inUse = openSync(join(real, "AB12", "HYPass_2"), "r");
    try { await winFiles.write(real, state(6)); } finally { closeSync(inUse); }
    assert.deepEqual([await winFiles.read(real), around()], [state(6), ["HoYo Pass"]]);
    writeFileSync(join(real, "big"), Buffer.alloc(11 * 1024 * 1024));
    await rejects(winFiles.read(real), "LOGIN_FILES_INVALID");
  }
  ok("HoYoverse 版：文件名不能跑出文件夹，认得退出登录的日志，真文件原样读写");
}

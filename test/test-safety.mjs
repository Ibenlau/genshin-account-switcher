// 出错、并发、被打断时不弄丢、不弄混登录态的离线测试（2026-12-23 审计发现的几处）。由 test.mjs 调用。
// 全用假环境，Linux 也能跑
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { GAMES, createSwitcher, encodeUid, loggedOutSinceEnter, sha256, uidInfoOutdated } from "../app/core.mjs";
import { poll, request, serve } from "../app/runner.mjs";
import { fileStore, writeAtomic } from "../app/store.mjs";
import { A, B, B2, C, adlNow, fakeEnv, login, loginOnly, rejects, sleep } from "./test-fake.mjs";
import { OTHER_DESKTOP_ARGS, createStart, winUidHint } from "../app/win.mjs";

const eperm = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
const aged = (file, minutes) => { const t = new Date(Date.now() - minutes * 60_000); utimesSync(file, t, t); };

async function changeTests(ok, tmp) {
  // 登着甲，另存了乙
  const setup = async (name) => {
    const dir = join(tmp, name), e = fakeEnv(dir), s = createSwitcher(e.deps);
    login(e, B, "100000002"); await s.capture({ alias: "乙" });
    login(e, A, "100000001"); await s.capture({ alias: "甲" });
    const disk = () => JSON.parse(readFileSync(join(dir, "accounts.json"), "utf8"));
    const jia = () => disk().accounts.find((a) => a.alias === "甲").fingerprint;
    return { e, s, disk, jia };
  };
  for (const [name, change] of [["switch", (s) => s.switchTo("乙")], ["clear", (s) => s.clear()]]) {
    {
      const { e, s, disk } = await setup(`save-fails-${name}`);
      const save = e.store.save, before = disk(), writes = e.reg.writes;
      e.store.save = async () => { throw eperm(); };
      await assert.rejects(change(s), { code: "EPERM" });
      e.store.save = save;
      assert.ok(adlNow(e).equals(A) && e.reg.writes === writes, "账号库存不了，注册表就不能动");
      assert.deepEqual(disk(), before);
      assert.equal((await s.current()).account.alias, "甲");
    }
    {
      const { e, s, disk } = await setup(`undo-${name}`);
      const before = disk();
      e.reg.failOn = () => true;
      await assert.rejects(change(s), (x) => x.code === "REGISTRY_WRITE_FAILED" && x.details.rolled_back);
      assert.ok(adlNow(e).equals(A));
      assert.deepEqual(disk(), before, "注册表恢复了，账号库里的记号也撤掉");
      loginOnly(e, B2);
      assert.equal((await s.current()).account.alias, "甲", "照样按 UID 认得出");
    }
    {
      // 登录态换掉以后程序就断了（后面的写入、回滚都没做成）：旧的 UidInfo 不能再把别的号认成甲
      const { e, s, jia } = await setup(`killed-${name}`);
      const write = e.reg.write;
      let n = 0;
      e.reg.write = async (...a) => { if (n++) throw new Error("断了"); await write(...a); if (name === "clear") throw new Error("断了"); };
      await assert.rejects(change(s), (x) => x.code === "REGISTRY_WRITE_FAILED" && x.details.rolled_back === false);
      e.reg.write = write;
      loginOnly(e, C); // 游戏在登录界面刷新了登录态，还没进游戏
      assert.notEqual((await s.current()).account?.alias, "甲");
      await s.switchTo("乙", { discardUnsaved: true });
      assert.equal(jia(), sha256(A), "甲的存档没被别的号盖掉");
      await s.switchTo("甲");
      assert.ok(adlNow(e).equals(A));
    }
  }
  ok("切号、清除：账号库存不了就不动注册表；写失败两边一起恢复；中途断掉也不会把别的号存进旧号");

  const biz = "hk4e_global", exe = "D:\\G\\GenshinImpact.exe", dir = join(tmp, "read-locked");
  const e = fakeEnv(dir), s = createSwitcher(e.deps), read = e.files.read, held = [];
  Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
  e.files.dirs.set(join("D:/G", GAMES[biz].loginDir), [{ name: "a", bytes: A }]);
  Object.assign(e.uidHint, { uid: "800000001", mtimeMs: e.tick() });
  e.files.read = async (d) => { held.push(existsSync(join(dir, "accounts.lock"))); return read(d); };
  await s.capture({ biz });
  assert.ok(held.length && held.every(Boolean));
  const release = await e.store.lock();
  held.length = 0;
  await rejects(s.capture({ biz }), "SWITCH_IN_PROGRESS");
  assert.equal(held.length, 0, "别的命令正在写时不去读");
  await release();
  ok("保存账号：拿到锁以后才读登录文件");
}

async function keepTests(ok, tmp) {
  // 重置过 Windows 密码：存下的都解不开了，登录态还在。切走、加号之前用手里这份重新存
  for (const [name, leave] of [["switch", (s) => s.switchTo("乙")], ["clear", (s) => s.clear()]]) {
    const dir = join(tmp, `reseal-${name}`), e = fakeEnv(dir), s = createSwitcher(e.deps);
    login(e, B, "100000002"); await s.capture({ alias: "乙" });
    login(e, A, "100000001"); await s.capture({ alias: "甲" });
    const data = await e.store.load();
    data.accounts.find((a) => a.alias === "甲").payload = Buffer.from("别的密钥加密的").toString("base64");
    await e.store.save(data);
    assert.equal((await leave(s)).refreshed, "甲", name);
    await s.switchTo("甲", { discardUnsaved: true });
    assert.ok(adlNow(e).equals(A), `${name}：切得回来`);
  }
  ok("当前号存下的那份解不开了：切走、清除之前用手里的登录重新存一份");

  const dir = join(tmp, "audit-blocked"), e = fakeEnv(dir), s = createSwitcher(e.deps), exe = "D:\\Games\\YuanShen.exe";
  Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
  login(e, B, "100000002"); await s.capture({ alias: "乙" });
  login(e, A, "100000001"); await s.capture({ alias: "甲" });
  rmSync(join(dir, "audit.log"));
  mkdirSync(join(dir, "audit.log")); // 写不进去
  const r = await s.switchTo("乙", { launch: true });
  assert.deepEqual([r.switched.alias, r.launch.launched, adlNow(e).equals(B)], ["乙", true, true]);
  ok("日志写不了：号照样切好，游戏照样启动");
}

async function lockTests(ok, tmp) {
  const dir = join(tmp, "locks"), store = fileStore(dir);
  for (const [name, take] of [["accounts.lock", () => store.lock()], ["launch.lock", () => store.launchLock()]]) {
    const file = join(dir, name);
    const first = await take();
    aged(file, 5);
    await rejects(take(), "SWITCH_IN_PROGRESS"); // 进程还在，可能停在权限框上
    aged(file, 16);
    const second = await take();
    const text = readFileSync(file, "utf8");
    await first();
    assert.equal(readFileSync(file, "utf8"), text, "先前那个结束时不能删掉后来的锁");
    await rejects(take(), "SWITCH_IN_PROGRESS");
    await second();
    assert.ok(!existsSync(file));
    writeFileSync(file, "999999999 dead");
    await (await take())(); // 那个进程早没了
    writeFileSync(file, ""); // 旧版留下的，没有进程号
    await rejects(take(), "SWITCH_IN_PROGRESS");
    aged(file, 3);
    await (await take())();
  }
  ok("锁：只删自己的；拿锁的进程还在就不抢，没了马上清掉");

  // 释放的当口锁文件正被杀毒、备份软件占着
  const busy = async (fn, times) => {
    const real = fs[fn];
    let n = 0;
    fs[fn] = (...a) => { if (String(a[0]).endsWith("accounts.lock") && n++ < times) throw eperm(); return real(...a); };
    syncBuiltinESMExports();
    try { await release(); } finally { fs[fn] = real; syncBuiltinESMExports(); }
  };
  let release;
  for (const fn of ["rmSync", "readFileSync"]) {
    release = await store.lock();
    await busy(fn, 2);
    assert.ok(!existsSync(join(dir, "accounts.lock")), `${fn}：等一会儿再删，不留下来`);
  }
  release = await store.lock();
  await busy("rmSync", 99); // 一直占着也不能把做完的命令报成失败
  rmSync(join(dir, "accounts.lock"));
  ok("锁：释放时文件正被占着就等一会儿再删，不报错");

  const file = join(dir, "x.json");
  let n = 0;
  await writeAtomic(file, "1", (...a) => { if (n++ < 2) throw eperm(); renameSync(...a); });
  assert.deepEqual([readFileSync(file, "utf8"), n], ["1", 3]);
  await assert.rejects(writeAtomic(file, "2", () => { throw Object.assign(new Error("满了"), { code: "ENOSPC" }); }), { code: "ENOSPC" });
  assert.deepEqual([readFileSync(file, "utf8"), readdirSync(dir)], ["1", ["x.json"]], "旧文件还在，不留临时文件");
  const names = new Set(), see = (a, b) => { names.add(a); renameSync(a, b); };
  await Promise.all([writeAtomic(file, "3", see), writeAtomic(file, "4", see)]);
  assert.deepEqual([names.size, [...names].every((n) => n.endsWith(".tmp")), readdirSync(dir)], [2, true, ["x.json"]], "同一个程序里两处同时写，不会写进同一个临时文件");
  ok("写文件：短暂被占用会重试，真写不了时旧文件不动");
}

async function queueTests(ok, tmp) {
  const dir = join(tmp, "queue-safety"), q = join(dir, "queue");
  mkdirSync(q, { recursive: true });
  const echo = async (argv) => ({ echo: argv[1] });
  const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const at = (kind, n) => join(q, `${kind}-${id(n)}.json`);
  const put = (n) => writeFileSync(at("req", n), JSON.stringify({ id: id(n), argv: ["edit", String(n)] }));

  // 查不到、删不掉的文件：跳过，后面的请求照做
  symlinkSync(join(tmp, "no-such-dir"), join(q, "req-gone"), "junction");
  mkdirSync(join(q, "req-dir"));
  aged(join(q, "req-dir"), 120);
  put(1);
  assert.equal(await serve(dir, echo), 1);
  assert.equal((await poll(dir, id(1))).result.echo, "1");
  rmSync(join(q, "req-dir"), { recursive: true });
  rmSync(join(q, "req-gone"), { force: true, recursive: true });

  for (let n = 10; n < 30; n++) put(n);
  const done = [];
  const slow = async (argv) => { await sleep(1); done.push(argv[1]); return echo(argv); };
  await Promise.all([serve(dir, slow), serve(dir, slow), serve(dir, slow)]);
  assert.deepEqual([done.length, new Set(done).size], [20, 20], "每个只做一次");
  for (let n = 10; n < 30; n++) assert.equal((await poll(dir, id(n))).result.echo, String(n));

  put(7);
  writeFileSync(at("work", 7), "{}");
  assert.equal(await serve(dir, echo), 0, "别的执行器已经占住的不再做");
  rmSync(at("work", 7));
  rmSync(at("req", 7));

  put(2); put(3);
  assert.equal(await serve(dir, echo, { write: async (file, text) => { if (file === at("res", 2)) throw eperm(); return writeAtomic(file, text); } }), 1);
  assert.equal((await poll(dir, id(3))).result.echo, "3");
  assert.equal((await poll(dir, id(2))).state, "running");
  ok("执行器：单个文件删不掉、写不了都不退出，几个执行器同时跑也只做一次");

  // 执行器正好在到点的那一刻取走：以 work 为准，不能一边说没人做、一边真的做了
  const late = request(dir, ["edit", "8"], { id: id(8), trigger: async () => { writeFileSync(at("work", 8), "{}"); }, startMs: 0, waitMs: 5000 });
  await sleep(50);
  rmSync(at("req", 8), { force: true });
  writeFileSync(at("res", 8), '{"result":8}');
  rmSync(at("work", 8), { force: true });
  assert.equal((await late).result, 8);
  await rejects(request(dir, ["edit", "9"], { id: id(9), trigger: async () => {}, startMs: 0 }), "RUNNER_NOT_RESPONDING");
  assert.ok(!existsSync(at("req", 9)) && !existsSync(at("work", 9)), "撤回干净");
  ok("执行器：到点撤回时刚好被取走的，接着等结果，不误报没有响应");

  // 正好在查的当口被取走、做完
  const real = fs.existsSync;
  const during = async (steps, fn) => {
    fs.existsSync = (p) => { const seen = real(p); if (/(req|work)-[^\\/]+$/.test(p)) steps.shift()?.(); return seen; };
    syncBuiltinESMExports();
    try { return await fn(); } finally { fs.existsSync = real; syncBuiltinESMExports(); }
  };
  const take = () => renameSync(at("req", 4), at("work", 4));
  const finish = () => { writeFileSync(at("res", 4), '{"result":4}'); rmSync(at("work", 4)); };
  put(4);
  assert.equal((await during([take], () => poll(dir, id(4)))).done, false, "第一眼之后被取走");
  assert.equal((await during([finish], () => poll(dir, id(4)))).result, 4, "第一眼之后做完了");
  ok("执行器：查的当口请求被取走或做完，不误报找不到");

  aged(at("work", 2), 19);
  assert.equal((await poll(dir, id(2))).state, "running");
  aged(at("work", 2), 21);
  assert.equal((await poll(dir, id(2))).error.code, "REQUEST_INTERRUPTED");
  await rejects(poll(dir, id(2)), "REQUEST_NOT_FOUND");
  writeFileSync(at("work", 5), "{}");
  aged(at("work", 5), 21);
  await serve(dir, echo);
  assert.ok(existsSync(at("res", 5)) && !existsSync(at("work", 5)), "清理时也会处理");
  assert.equal((await poll(dir, id(5))).error.code, "REQUEST_INTERRUPTED");
  // 排队很久才被取走的，从取走时算起
  put(6);
  aged(at("req", 6), 30);
  let state;
  await serve(dir, async (argv) => { await serve(dir, echo); state = (await poll(dir, id(6))).state; return echo(argv); });
  assert.equal(state, "running");
  assert.equal((await poll(dir, id(6))).result.echo, "6");
  assert.deepEqual((await request(dir, ["edit", "7"], { trigger: () => serve(dir, echo) })).result, { echo: "7" });
  assert.deepEqual(readdirSync(q), []);
  ok("执行器：做到一半被打断，超过 20 分钟报失败，不会一直显示执行中");
}

async function startTests(ok, tmp) {
  let sent;
  const exe = "D:\\Games\\YuanShen.exe", o = { exe, args: "", cwd: "D:\\Games", biz: "hk4e_cn" };
  const start = (statuses, { cancelled = false, main = true } = {}) => {
    const calls = [];
    return { calls, run: createStart({
      games: () => ({ hk4e_cn: { process: "YuanShen", exe, args: "" } }),
      run: async (name) => { calls.push(name); return true; },
      status: (...a) => { assert.deepEqual(a.slice(0, 2), ["Start", "YuanShen"]); return statuses.shift() ?? null; },
      shell: async (action, { args }) => { calls.push(action); sent = args; return { cancelled }; },
      wait: async () => {},
      console: async () => main,
    }) };
  };
  const child = start([], { main: false });
  assert.deepEqual([await child.run(o), child.calls, sent], [{ via: "shell" }, ["start"], OTHER_DESKTOP_ARGS], "计划任务会把游戏开到主桌面去");
  await child.run({ ...o, args: "-monitor 1" });
  assert.equal(sent, "-monitor 1", "用户自己设过的参数照用");
  ok("在子会话里启动：不走计划任务，用无边框 1920×1080");
  const good = start([null, null, { method: "started" }]);
  assert.deepEqual([await good.run(o), good.calls], [{ via: "task" }, ["GameStart-hk4e_cn"]]);
  const silent = start([]);
  assert.deepEqual([await silent.run(o), silent.calls.length], [{ via: "task" }, 1], "没写结果：由后面看进程决定，不重复启动");
  const mismatch = start([null, { method: "signature_mismatch" }]);
  const r = await mismatch.run(o);
  assert.deepEqual([r.via, r.uac_free_stale, mismatch.calls], ["shell", true, ["GameStart-hk4e_cn", "start"]]);
  assert.match(r.note, /重新启用一次免 UAC/);
  await assert.rejects(start([{ method: "signature_mismatch" }], { cancelled: true }).run(o), (x) => x.code === "LAUNCH_CANCELLED" && /重新启用/.test(x.message) && x.details.uac_free_stale);
  assert.deepEqual((await start([{ method: "failed" }]).run(o)).uac_free_stale, undefined);

  // 整条走一遍：切号加启动，提示要带到结果里
  const e = fakeEnv(join(tmp, "stale-signature")), s = createSwitcher(e.deps);
  Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
  login(e, B, "100000002"); await s.capture({ alias: "乙" });
  login(e, A, "100000001"); await s.capture({ alias: "甲" });
  const viaTask = start([{ method: "signature_mismatch" }]).run;
  e.launcher.start = async (x) => { const how = await viaTask(x); e.proc.pids = [9]; return how; };
  const { launch } = await s.switchTo("乙", { launch: true });
  assert.ok(launch.launched && launch.uac_free_stale && /重新启用/.test(launch.note));
  ok("游戏换了签名证书：免 UAC 启动不了就改用权限弹窗，并提示重新启用一次");
}

// 同一局里退出登录、换了号：UidInfo.txt 还是旧号的，不能信。它的修改时间是本机的钟，日志里的是服务器的钟、只到秒，两个不能拿来比先后
async function reloginTests(ok, tmp) {
  const T = 1797608981, enter = (t) => `PlayerModule OnPostEnterSceneRsp - NowTimeStamp:${t}\n`, out = "HoYoSDKLogoutConfirm OnLogout, isSaved: True\n";
  const home = process.env.USERPROFILE;
  process.env.USERPROFILE = join(tmp, "relogin-home");
  try {
    const cache = join(process.env.USERPROFILE, "AppData", "LocalLow", GAMES.hk4e_cn.cacheDir);
    mkdirSync(cache, { recursive: true });
    const played = (uid, writtenMs, log) => {
      writeFileSync(join(cache, "output_log.txt"), log);
      writeFileSync(join(cache, "UidInfo.txt"), uid);
      utimesSync(join(cache, "UidInfo.txt"), writtenMs / 1000, writtenMs / 1000);
    };
    for (const [name, writtenMs] of [["本机的钟慢 8 秒", (T - 8) * 1000], ["同一秒", T * 1000 + 400], ["本机的钟快 5 秒", (T + 5) * 1000]]) {
      const dir = join(tmp, `relogin-${writtenMs}`), e = fakeEnv(dir), s = createSwitcher({ ...e.deps, uidHint: winUidHint });
      played("100000003", T * 1000, enter(T)); loginOnly(e, C); await s.capture({ alias: "丙" });
      played("100000001", writtenMs, enter(T)); loginOnly(e, A); await s.capture({ alias: "甲" });
      const saved = () => JSON.parse(readFileSync(join(dir, "accounts.json"), "utf8")).accounts.find((a) => a.alias === "甲").fingerprint;
      assert.equal(saved(), sha256(A));
      played("100000001", writtenMs, enter(T) + out + enter(T + 181)); loginOnly(e, B); // 换成没存过的号，再进大世界
      assert.equal((await s.current()).state, "unsure", name);
      await rejects(s.switchTo("丙"), "UNSAVED_LOGIN");
      assert.equal(saved(), sha256(A), `${name}：新号的登录不能存进旧号的记录`);
    }
    const pad = "别的 line\n".repeat(50_000); // 约 600 KB
    for (const log of [enter(T) + pad + out + pad + enter(T + 1), enter(T) + pad + out + pad, out + pad + enter(T) + pad, pad + out, pad]) {
      played("100000001", T * 1000, log);
      const { loggedOut, outdated } = await winUidHint.lastLogin(GAMES.hk4e_cn);
      assert.deepEqual([loggedOut, outdated], [loggedOutSinceEnter(log), uidInfoOutdated(log)], "日志很长时从末尾一块一块往前找，结论和看整份一样");
    }

    // 换了号没进大世界就关，再开一局还是没进：两份日志都证明不了是谁，UidInfo.txt（和 Last UID）还是旧号的
    for (const biz of Object.keys(GAMES)) {
      const g = GAMES[biz], keeps = Boolean(g.loginDir), exe = `D:\\G\\${g.exe}`, folder = join("D:/G", g.loginDir ?? "");
      const cache = join(process.env.USERPROFILE, "AppData", "LocalLow", g.cacheDir), log = join(cache, "output_log.txt");
      const gout = keeps ? "LogoutWithConfirm: Confirm logout\n" : out;
      for (const [name, sessions, old] of [
        ["登录界面换号", [gout, ""], "甲"], ["退出登录后没登", [enter(T) + gout, "", ""], "甲"], ["同一个号两局没进", ["", ""], "甲"],
        ...(keeps ? [["先后进过甲、乙，再换号", [enter(T) + gout + enter(T + 9) + gout, ""], "乙"]] : []),
      ]) {
        const dir = join(tmp, `unproven-${biz}-${name}`), e = fakeEnv(dir), s = createSwitcher({ ...e.deps, uidHint: winUidHint, now: () => new Date().toISOString() });
        Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
        const put = (bytes) => (keeps ? e.files.dirs.set(folder, [{ name: "x", bytes }]) : loginOnly(e, bytes));
        const lastUid = (uid) => e.values.set(`${g.key}|${g.uid}`, encodeUid(g.uidType, uid));
        mkdirSync(cache, { recursive: true });
        const session = (text) => { if (existsSync(log)) renameSync(log, `${log}.last`); writeFileSync(log, text); };
        for (const [alias, uid, bytes] of [["丙", "100000003", C], ["乙", "100000002", B2], ["甲", "100000001", A]]) {
          session(enter(T)); writeFileSync(join(cache, "UidInfo.txt"), uid); lastUid(uid); put(bytes);
          await s.capture({ biz, alias });
        }
        const saved = () => JSON.parse(readFileSync(join(dir, "accounts.json"), "utf8")).accounts.find((a) => a.alias === old).fingerprint, before = saved();
        for (const text of sessions) session(text);
        if (old === "乙") lastUid("100000002");
        put(B); // 存过的都不是这一份
        const c = await s.current(biz);
        assert.deepEqual([c.state, c.account, (await s.list(biz)).some((a) => a.is_current)], ["unsure", undefined, false], `${biz} ${name}`);
        await assert.rejects(s.switchTo("丙", { biz }), (x) => x.code === "UNSAVED_LOGIN" && x.details.unsure === true && /最近两次开游戏都没进大世界/.test(x.message));
        await assert.rejects(s.capture({ biz }), (x) => x.code === "UID_UNSURE" && /最近两次开游戏都没进大世界/.test(x.message));
        assert.equal(saved(), before, `${biz} ${name}：旧号的存档没动`);
        session(enter(T)); writeFileSync(join(cache, "UidInfo.txt"), "100000001"); lastUid("100000001"); // 照提示进一次大世界，就认得出了
        assert.equal((await s.switchTo("丙", { biz })).refreshed, "甲");
        // 工具切过去以后连着两局没进大世界：知道是谁，照旧直接换，不问
        for (const text of ["", ""]) session(text);
        put(Buffer.from("游戏刷新过的登录"));
        const after = await s.current(biz);
        assert.deepEqual([after.state, after.expected?.alias], ["not_entered", "丙"], `${biz} ${name}`);
        assert.equal((await s.switchTo("乙", { biz })).discarded_unsaved.reason, "not_entered");
      }
    }
  } finally { if (home === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = home; }
  ok("同一局里换过号、连着两局没进大世界：两个区服都说认不准，不会把新号存进旧号的记录");
}

export async function runSafetyTests(ok, tmp) {
  await reloginTests(ok, tmp);
  await changeTests(ok, tmp);
  await keepTests(ok, tmp);
  await lockTests(ok, tmp);
  await queueTests(ok, tmp);
  await startTests(ok, tmp);
}

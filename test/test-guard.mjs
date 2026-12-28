// 三道防护的离线测试：执行器不被另一个文件夹抢走、开了保护的号 AI 和 --lab 动不了、数据放在 OneDrive 里会提醒。
// 由 test.mjs 调用，全用假环境和临时文件，Linux 也能跑
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addArgv, switchArgv } from "../app/mcp-tools.mjs";
import { run } from "../app/accounts.mjs";
import { createSwitcher, sha256 } from "../app/core.mjs";
import { loginFilesDenied } from "../app/errors.mjs";
import { oneDriveRoot } from "../app/onedrive.mjs";
import { createService } from "../app/service.mjs";
import { A, B, B2, adlNow, fakeEnv, login, rejects } from "./test-fake.mjs";

async function runnerTests(ok, tmp) {
  const put = (file) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, ""); return file; };
  const copy = (name) => ({ root: join(tmp, name), script: put(join(tmp, name, "BGI_MCP", "accounts", "accounts.mjs")), node: put(join(tmp, name, "BGI_MCP", "node", "node.exe")) });
  const main = copy("主力"), dev = copy("开发");
  const argsOf = ({ node, script }) => `--headless "${node}" "${script}" serve-queue`;
  const task = {}, did = [];
  const reset = (to, runLevel = "Limited") => { Object.assign(task, { exists: true, runLevel, arguments: argsOf(to) }); did.length = 0; };
  const winTasks = {
    isolation: async () => "Claude_1.0_x64__abc",
    query: async () => ({ ...task }),
    installRunner: async (_, to) => { did.push("install"); Object.assign(task, { exists: true, runLevel: "Limited", arguments: argsOf(to) }); },
    uninstallRunner: async () => { did.push("uninstall"); task.exists = false; return { removed: true }; },
    run: async () => { did.push("run"); return true; },
  };
  const svc = createService({ win: { winTasks }, dir: join(dev.root, "data"), env: {}, nodePath: dev.node, script: dev.script });

  reset(main);
  const st = await svc.runnerStatus();
  assert.deepEqual([st.enabled, st.ok, st.code, st.points_to], [true, false, "RUNNER_POINTS_ELSEWHERE", main.root]);
  assert.ok(st.note.includes(main.root) && !st.note.includes("重新启用一次"), st.note);
  assert.equal((await svc.runner("status")).runner.code, "RUNNER_POINTS_ELSEWHERE");
  for (const go of [() => svc.exec(async () => assert.fail("不能直接跑"), ["list"]), () => svc.runner("on"), () => svc.runner("off")]) {
    await assert.rejects(go(), (e) => e.code === "RUNNER_POINTS_ELSEWHERE" && e.message.includes(main.root) && e.details.points_to === main.root);
  }
  assert.deepEqual([did, task.arguments], [[], argsOf(main)], "一点没动，也没叫醒别人的执行器");
  assert.equal((await svc.runner("on", { force: true })).runner.ok, true);
  assert.deepEqual([did, task.arguments], [["install"], argsOf(dev)]);
  await svc.runner("on");
  await svc.runner("off");
  assert.deepEqual(did, ["install", "install", "uninstall"], "已经归这里用的，重新启用和停用都不用 --force");
  await svc.runner("on");
  reset(main); await svc.runner("off", { force: true });
  assert.deepEqual(did, ["uninstall"]);
  ok("执行器归另一份还能用的 BetterGI-MCP 时：说清指向哪里，不加 --force 不改、不删、不叫醒它");

  // 旧位置已经没了（移动过文件夹）、缺 node、被改成提权任务的，都不算能用，照旧可以直接重新启用
  for (const spoil of [() => reset(main, "Highest"), () => { reset(main); rmSync(main.node); }, () => { reset(main); rmSync(main.script); }]) {
    spoil();
    const s = await svc.runnerStatus();
    assert.deepEqual([s.ok, s.code], [false, undefined]);
    await rejects(svc.exec(async () => {}, ["list"]), "RUNNER_NOT_ENABLED");
    assert.equal((await svc.runner("on")).runner.ok, true);
  }
  ok("执行器指向的那一份坏了或没了：照旧直接重新启用");
}

async function protectTests(ok, tmp) {
  const dir = join(tmp, "protect"), e = fakeEnv(dir), s = createSwitcher(e.deps);
  const exe = "D:\\Games\\YuanShen.exe";
  Object.assign(e.launcher, { candidates: [exe], files: new Set([exe]) });
  const cli = (...argv) => run(argv, e.deps);
  const disk = () => readFileSync(join(dir, "accounts.json"), "utf8");
  const main = () => JSON.parse(disk()).accounts.find((a) => a.uid === "100000001");
  login(e, A, "100000001"); await s.capture({ alias: "主号" });
  login(e, B, "100000002"); await s.capture({ alias: "小号" });
  assert.ok(!("protected" in main()), "以前存的账号库没有这一项");
  assert.deepEqual((await s.list()).map((a) => a.protected), [false, false]);
  await rejects(cli("edit", "主号", "--protect", "--unprotect"), "BAD_ARGS");
  assert.equal((await cli("edit", "主号", "--protect")).protected, true);
  assert.equal((await cli("edit", "主号", "--sort", "0")).protected, true, "改别的不影响保护");

  // 登着小号、游戏开着：每一种都要在关游戏、动登录态、改账号库之前拦下
  e.proc.pids = [7];
  const before = disk();
  const id = main().id;
  for (const flag of ["--by-ai", "--lab"]) {
    for (const argv of [["switch", "主号"], ["switch", id, "--force-close", "--launch"], ["switch", "主号", "--discard-unsaved"], ["add", "--update", "主号", "--force-close"], ["capture", "--update", "主号"],
      ["remove", "主号"], ["edit", "主号", "--alias", "x"], ["edit", id, "--unprotect"]]) await rejects(cli(...argv, flag), "ACCOUNT_PROTECTED");
  }
  for (const argv of [switchArgv({ account: "主号", force_close: true, launch: true, game: "hk4e_cn" }), addArgv({ update: "主号", force_close: true }), addArgv({ update: "主号", save_current: true })]) {
    await rejects(cli(...argv), "ACCOUNT_PROTECTED");
  }
  assert.deepEqual([disk(), e.proc.closes, e.launcher.started.length, adlNow(e).equals(B)], [before, 0, 0, true]);
  assert.deepEqual(switchArgv({ account: "a", launch: true, discard_unsaved: true, game: "hk4e_global" }), ["switch", "a", "--by-ai", "--launch", "--discard-unsaved", "--game", "hk4e_global"]);
  assert.deepEqual(addArgv({ alias: "a", force_close: true, discard_unsaved: true }), ["add", "--by-ai", "--alias", "a", "--force-close", "--discard-unsaved"]);
  assert.deepEqual(addArgv({ alias: "a", save_current: true, force_close: true }), ["capture", "--by-ai", "--alias", "a"]);
  ok("账号保护：AI 和 --lab 不能切到、覆盖、修改、删除，也不能取消保护；游戏、登录态、账号库都没动");

  // 用户自己照常切；登着主号时，AI 重新存当前登录也算覆盖
  e.proc.pids = [];
  await cli("switch", "主号");
  assert.ok(adlNow(e).equals(A));
  login(e, B2, "100000001"); // 玩过一局，登录态被游戏刷新
  await rejects(cli("capture", "--by-ai"), "ACCOUNT_PROTECTED");
  // AI 从主号切到没保护的号可以，走之前主号的存档照常更新，不然它存的那份会过期
  await cli("switch", "小号", "--by-ai");
  assert.deepEqual([main().fingerprint, main().protected, adlNow(e).equals(B)], [sha256(B2), true, true]);

  // 登着主号时 AI 加号、用户中途不想加了：要换回主号
  await cli("switch", "主号");
  const steps = [() => {}, () => { e.proc.pids = []; }];
  const deps = { ...e.deps, sleep: async () => { steps.shift()?.(); } };
  const r = await run(["add", "--alias", "新号", "--by-ai"], deps);
  assert.deepEqual([r.cancelled, r.restored, adlNow(e).equals(B2)], [true, "主号", true]);
  // AI 加新号，用户却登了主号：不覆盖
  await cli("switch", "小号");
  const kept = main().fingerprint;
  steps.push(() => { login(e, A, "100000001"); e.gameLog.enter(); });
  await rejects(run(["add", "--alias", "新号", "--by-ai"], deps), "ACCOUNT_PROTECTED");
  assert.equal(main().fingerprint, kept);
  e.proc.pids = [];
  // 用户自己重新登录、取消保护、删除都行
  assert.equal((await cli("capture", "--update", "主号")).account.protected, true, "重新登录后还是保护着的");
  assert.equal((await cli("edit", "主号", "--unprotect")).protected, false);
  await cli("switch", "小号", "--by-ai");
  await cli("switch", "主号", "--by-ai");
  await cli("edit", "主号", "--protect");
  assert.equal((await cli("remove", "主号")).removed.alias, "主号");
  ok("账号保护：用户自己照常切、重登、取消、删除；切走时存档照常更新，AI 加号取消后换得回来");
}

async function oneDriveTests(ok, tmp) {
  const env = { OneDrive: "D:\\同步盘", OneDriveCommercial: "E:\\Work Files\\" };
  for (const [dir, want] of [
    ["D:\\同步盘\\BetterGI-MCP\\data", "D:\\同步盘"], ["d:/同步盘", "D:\\同步盘"], ["\\\\?\\D:\\同步盘\\x", "D:\\同步盘"], ["E:\\work files\\x", "E:\\Work Files\\"],
    ["C:\\Home\\OneDrive\\桌面\\x", "C:\\Home\\OneDrive"], ["C:\\Home\\onedrive - Contoso\\x", "C:\\Home\\onedrive - Contoso"],
    ["D:\\同步盘2\\x", null], ["D:\\BetterGI-MCP\\data", null], ["E:\\", null], ["", null],
  ]) assert.equal(oneDriveRoot(dir, env), want, dir);
  assert.equal(oneDriveRoot("D:\\x", { OneDriveConsumer: "D:\\" }), null, "整个盘不当成同步文件夹");
  assert.equal(oneDriveRoot("D:\\a\\b", { OneDriveConsumer: "D:\\a" }), "D:\\a");

  const e = fakeEnv(join(tmp, "warn"));
  const winTasks = { isolation: async () => null, query: async () => ({ exists: false }), installRunner: async () => {} };
  const win = { winTasks, winRegistry: e.reg, winProcess: e.proc, winUidHint: e.uidHint, winGameLog: e.gameLog, winLauncher: e.launcher, winFiles: e.files, dpapi: e.cipher };
  const at = (dir, vars) => createService({ win, dir, env: vars });
  for (const [dir, vars, n] of [[join(tmp, "OneDrive", "data"), {}, 1], [join(tmp, "warn"), { OneDriveConsumer: tmp }, 1], [join(tmp, "warn"), {}, 0]]) {
    const svc = at(dir, vars), about = (r) => (r.warnings ?? []).filter((w) => w.includes("OneDrive")).length;
    for (const r of [await svc.runner("on"), await svc.runner("status"), await svc.exec(run, ["overview"]), await svc.exec(run, ["current"])]) assert.equal(about(r), n, dir);
  }
  ok("数据目录在 OneDrive 同步文件夹里：启用执行器、看账号状态时都提醒；同步文件夹改过名也认得出");

  const system = loginFilesDenied("C:/Program Files/HoYoPlay/games/x/SDKCaches/HoYoPass"), other = loginFilesDenied("D:/Games/x/HoYoPass");
  assert.deepEqual([system.code, system.details.system_dir, other.details.system_dir], ["LOGIN_FILES_DENIED", true, false]);
  assert.match(system.message, /HoYoPass.*受系统保护.*普通权限.*D:\\Games/);
  assert.match(other.message, /先把两个都关掉/);
  for (const x of [system, other]) assert.match(x.message, /不要用管理员身份运行切号工具/);
  ok("登录文件写不了：说清是受系统保护的目录还是被占用，不叫用户提权");
}

export async function runGuardTests(ok, tmp) {
  await runnerTests(ok, tmp);
  await protectTests(ok, tmp);
  await oneDriveTests(ok, tmp);
}

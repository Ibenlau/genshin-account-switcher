// 命令行和 MCP 共用的入口：判断要不要绕道执行器，管理执行器和免 UAC 的启用、卸载。
// 只在 Windows 上用；离线测试把 win 换成假的。
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountError, GAMES, createSwitcher } from "./core.mjs";
import { oneDriveRoot } from "./onedrive.mjs";
import { RUNNER_TASK, request, serve } from "./runner.mjs";
import { fileAudit, fileStore } from "./store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
/** 程序在 app/，数据在旁边的 data/：换新程序时碰不到数据 */
export const DATA_DIR = join(ROOT, "data");
/** 只有 tools/install.mjs 装好的那一份能用默认的数据目录。源码仓里跑会把真账号存进仓库，所以拒绝 */
export function requireInstalled(root = ROOT) {
  if (!existsSync(join(root, "installed.json"))) throw new AccountError("NOT_INSTALLED", "这是源码，不是装好的切号器，没有动任何登录状态。先用 node tools/install.mjs 装到别的文件夹，到那里去用；测试时用 --store 指定数据目录");
}
export const CLI_SCRIPT = join(HERE, "accounts.mjs");

const lower = (s) => String(s ?? "").toLowerCase();
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const sameFile = (a, b) => { try { return lower(realpathSync.native(a)) === lower(realpathSync.native(b)); } catch { return false; } };

const warned = (list) => (list.length ? { warnings: list } : {});

// 免 UAC 收的启动参数，只有窗口和显示器这几个，和 uac-free.ps1 的 $SafeArgs 一样：Unity 还有 -logFile 这种能写任意文件的，不能以管理员身份带上
export const SAFE_ARGS = /^( *-(popupwindow|screen-(width|height) [0-9]{3,5}|screen-fullscreen [01]|window-mode (exclusive|borderless)|monitor [0-9]{1,2})(?= |$))* *$/i;

// uac-free.ps1 的退出码
const UAC_FREE_CODES = {
  2: "没拿到管理员权限",
  3: "弹窗里登录的是另一个账户，任务会跑在错的用户下：请用自己的管理员账户启用",
  4: "游戏文件不是官方的（文件名、数字签名或签名的公司对不上），或者启动参数不收",
  5: "改任务或文件夹时出错",
  7: "游戏要在本机盘符下的普通文件夹里：网络位置不收，路径里有目录链接（junction、符号链接）也不收，请用真正的位置，比如 D:\\Games",
  6: "%ProgramData%\\BetterGI-MCP 这个文件夹不是这里建的，里面还有东西，没有动它。看过没用就自己删掉，再试一次",
};

// win：win.mjs 导出的那一组。dir：数据目录。nodePath：执行器任务用哪个 node（默认就是当前这个）
export function createService({ win, dir = DATA_DIR, nodePath = process.execPath, script = CLI_SCRIPT, env = process.env }) {
  const deps = () => ({ reg: win.winRegistry, proc: win.winProcess, uidHint: win.winUidHint, gameLog: win.winGameLog, launcher: win.winLauncher, files: win.winFiles, cipher: win.dpapi, store: fileStore(dir), audit: fileAudit(dir), warnings: oneDriveWarning() });
  // 登录记录是加密的，但同步会把它和锁文件传上云、造出冲突副本，还会短暂占住文件
  const oneDriveWarning = () => {
    const root = oneDriveRoot(dir, env);
    return root ? [`数据目录在 OneDrive 同步文件夹里（${root}）：加密的登录记录和锁文件会被传上云，同步还可能造出冲突副本、占住文件。先退出 AI 客户端，把整个文件夹挪到 OneDrive 外面（比如 D:\\GenshinAccountSwitcher），再重新接入、重新启用执行器`] : [];
  };
  let isolation;
  // 应用商店（MSIX）版客户端：祖先进程里有包身份。中间有进程已退出时链会断，所以 Claude 桌面版代跑的命令再按环境变量认一次。
  // 认错成“隔离”只是要先启用执行器；认错成“不隔离”会写错注册表，所以查不出来也按隔离算
  const isolated = async () => (isolation ??= (async () => {
    if (env.CLAUDE_CODE_ENTRYPOINT === "claude-desktop") return "claude-desktop";
    try { return await win.winTasks.isolation(); } catch { return "unknown"; }
  })());

  async function runnerStatus() {
    const t = await win.winTasks.query(RUNNER_TASK);
    if (!t.exists) return { enabled: false };
    // node 可以不同（命令行和 MCP 可能用的不是同一个），脚本位置决定数据目录，必须对
    const [, node, target] = String(t.arguments ?? "").match(/"([^"]+)" +"([^"]+)" serve-queue$/i) ?? [];
    const normal = t.runLevel !== "Highest";
    if (normal && target && (lower(target) === lower(script) || sameFile(target, script))) return { enabled: true, ok: true };
    // 指向的那一份还在、还能用：多半是用户的主力，不能让人照着提示在这里重新启用，把它抢过来
    if (normal && target && isFile(target) && isFile(node)) {
      const points_to = dirname(target).replace(/[\\/](BGI_MCP[\\/]accounts|app)$/i, "");
      return { enabled: true, ok: false, code: "RUNNER_POINTS_ELSEWHERE", points_to,
        note: `账号执行器现在指向另一份切号器：${points_to}，那一份还能用。请从那个文件夹切号（双击那里的“切换账号.cmd”），不要在这里重新启用，不然那边就切不了号了` };
    }
    return { enabled: true, ok: false, note: "执行器任务指向的位置和现在不一样（可能移动过文件夹），重新启用一次" };
  }
  // 执行器归另一份用时，不加 --force 就不改、不删
  async function refuseElsewhere(how) {
    const st = await runnerStatus();
    if (st.code) throw new AccountError(st.code, `${st.note}。没有改动它。确定${how}，再加 --force`, { points_to: st.points_to });
  }

  // 直接跑，或者（MSIX 客户端里）交给执行器任务。waitMs 到了还没完，返回 {pending:true, request}；request 就是 id，不给就自己取一个
  async function exec(run, argv, { id, waitMs = 10 * 60_000 } = {}) {
    const pkg = await isolated();
    if (!pkg) return run(argv, deps());
    if (argv.includes("--store")) throw new AccountError("BAD_ARGS", "这个客户端里命令要交给执行器，执行器的数据目录是固定的，不能用 --store");
    const st = await runnerStatus();
    if (st.code) throw new AccountError(st.code, st.note, { isolated_by: "msix", points_to: st.points_to });
    if (!st.enabled || !st.ok) {
      throw new AccountError("RUNNER_NOT_ENABLED", "这个 AI 客户端是应用商店（MSIX）版，它启动的程序看到的是一份私有注册表，切号写进去游戏看不到。"
        + "需要先启用“账号执行器”（普通权限的计划任务，不提权）：请用户在自己打开的 PowerShell 里运行 " + `& "${nodePath}" "${script}" runner on`, { isolated_by: "msix", ...(st.note ? { note: st.note } : {}) });
    }
    const got = await request(dir, argv, { id, trigger: async () => { if (!(await win.winTasks.run(RUNNER_TASK))) throw new AccountError("RUNNER_NOT_RESPONDING", "叫不醒执行器任务，重新启用一次执行器"); }, waitMs });
    if (!got.done) return { pending: true, request: got.id, state: got.state };
    if (got.error) throw new AccountError(got.error.code, got.error.message, got.error.details);
    return got.result;
  }

  // 执行器任务本身：在包外处理队列
  const serveQueue = (run) => serve(dir, (argv) => run(argv, deps()));

  async function runner(sub, { force = false } = {}) {
    if (sub === "status") return { runner: await runnerStatus(), isolated: Boolean(await isolated()), ...warned(oneDriveWarning()) };
    if (sub === "on") {
      if (!force) await refuseElsewhere("要改成用这里的（node accounts.mjs runner on）");
      await win.winTasks.installRunner(RUNNER_TASK, { node: nodePath, script });
      const warn = /[\\/]appdata[\\/]/i.test(dir) ? ["数据目录在 AppData 下：应用商店版客户端会把 AppData 换成私有副本，执行器可能收不到请求。把整个文件夹放到别处（比如 D:\\GenshinAccountSwitcher）再启用"] : [];
      return { runner: await runnerStatus(), ...warned([...warn, ...oneDriveWarning()]) };
    }
    if (sub === "off" && !force) await refuseElsewhere("要删掉它（node accounts.mjs runner off）");
    if (sub === "off") return { removed: (await win.winTasks.uninstallRunner(RUNNER_TASK)).removed };
    throw new AccountError("BAD_ARGS", "runner 后面写 on、off 或 status");
  }

  // 免 UAC 会登记哪些游戏本体：设置过的路径优先，没设置用探测到的
  async function uacFreePlan() {
    const s = createSwitcher(deps());
    const games = [], skipped = [];
    for (const [biz, g] of Object.entries(GAMES)) {
      const p = await s.profile({ biz });
      const exe = p.profile?.exe_path ?? p.detected_exe_paths[0];
      if (!exe) { skipped.push({ game_biz: biz, reason: "找不到游戏本体" }); continue; }
      const args = p.profile?.launch_args ?? "";
      if (!SAFE_ARGS.test(args)) { skipped.push({ game_biz: biz, reason: "免 UAC 只收窗口和显示器的启动参数", launch_args: args }); continue; }
      games.push({ biz, exe, args });
    }
    return { games, skipped };
  }

  // 免 UAC：按 uacFreePlan 登记。启用、卸载各弹一次权限框
  async function uacFree(sub) {
    const registered = win.uacFreeGames();
    const tasks = {};
    for (const biz of Object.keys(registered)) {
      const [c, s] = await Promise.all([win.winTasks.query(`GameClose-${biz}`), win.winTasks.query(`GameStart-${biz}`)]);
      tasks[biz] = { exe_path: registered[biz].exe, launch_args: registered[biz].args, tasks_present: c.exists && s.exists,
        ...(!(registered[biz].version >= 2) && { outdated: true }) }; // 旧版装的：认不出开着的游戏，更早的连证书都没记。重新启用一次就换成新的
    }
    if (sub === "status") return { enabled: Object.keys(registered).length > 0, games: tasks };
    if (sub === "off") {
      const r = await win.winTasks.uacFree("Uninstall");
      if (r.cancelled) throw new AccountError("UAC_CANCELLED", "权限弹窗被取消了，什么也没改");
      if (r.code !== 0) throw new AccountError("UAC_FREE_FAILED", `卸载没有成功：${UAC_FREE_CODES[r.code] ?? `代码 ${r.code}`}`);
      return { enabled: false };
    }
    if (sub !== "on") throw new AccountError("BAD_ARGS", "uac-free 后面写 on、off 或 status");
    const { games, skipped } = await uacFreePlan();
    if (!games.length) {
      const refused = skipped.find((x) => x.launch_args);
      if (refused) throw new AccountError("UAC_FREE_ARGS", `免 UAC 只收窗口和显示器的启动参数，现在设置的是“${refused.launch_args}”：用 profile --args 换掉，--args "" 是清掉`, { launch_args: refused.launch_args, skipped });
      throw new AccountError("GAME_PATH_UNKNOWN", "一个游戏本体都没找到：先开一次游戏，或用 profile --exe 设置路径", { skipped });
    }
    const r = await win.winTasks.uacFree("Install", games);
    if (r.cancelled) throw new AccountError("UAC_CANCELLED", "权限弹窗被取消了，没有启用");
    if (r.code !== 0) throw new AccountError("UAC_FREE_FAILED", `没有启用：${UAC_FREE_CODES[r.code] ?? `代码 ${r.code}`}`);
    return { enabled: true, games: games.map(({ biz, exe, args }) => ({ game_biz: biz, exe_path: exe, launch_args: args })), ...(skipped.length ? { skipped } : {}) };
  }

  return { exec, serveQueue, runner, runnerStatus, uacFree, uacFreePlan, isolated };
}

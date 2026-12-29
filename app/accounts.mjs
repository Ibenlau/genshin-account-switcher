#!/usr/bin/env node
// 多账号切换的命令行（只在 Windows 上用）。用法见 docs/details.md。
// 输出一律是 JSON；出错时输出 {"error":{code,message,details}}，退出码 1。不输出任何凭证内容。
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountError, DEFAULT_GAME, createSwitcher } from "./core.mjs";
import { addAccount } from "./add.mjs";
import { exportList } from "./export-list.mjs";
import { restoreStore } from "./restore.mjs";
import { DATA_DIR, createService, requireInstalled } from "./service.mjs";
import { fileAudit, fileStore } from "./store.mjs";
import { verifyStore } from "./verify.mjs";

const USAGE = `用法：node accounts.mjs <命令> [参数]
  list                         列出已保存的账号（--game 只看一个区服）
  export-list                  脱敏清单：区服、备注名、UID、状态、最后切换时间、多少天没登录，放得最久的在前（--game 只看一个区服）
  verify                       逐个试着解密存过的号，看还能不能用。只读，不动登录状态。搬家、换电脑后用
  restore                      账号库坏了（STORE_BROKEN）时，换回上一份。坏的那份改名留着；没坏就什么也不做
  current                      当前注册表里登录的是哪个号、游戏开着没有
  add [--alias 名] [--update 账号] [--force-close] [--discard-unsaved]
                               加新号，一次做完：清掉登录态、启动游戏，等你扫码登录、进到游戏里后自动存下来。
                               --update 是登录过期的老号重新登录后覆盖那一条。中途关掉游戏就是取消，会换回原来的号
  capture [--alias 名] [--uid 号] [--update 账号]
                               保存当前登录态；--update 覆盖那一条（登录态过期重登后用）
  unsaved                      两个区服里现在登录着、还没存过的号（没登录、退出登录、没进过游戏的不算）
  save-unsaved <区服:UID> …    存下其中几个，备注名先用 UID；登录的号已经变了就跳过。切号窗口第一次打开时用
  switch <账号> [--force-close] [--launch] [--discard-unsaved]
                               切到这个号。游戏开着默认拒绝；--force-close 先替你关掉游戏（先请它自己退出，
                               15 秒没退再强制结束，会弹一次权限框）再切；--launch 切完直接启动游戏。
                               当前登录的号没存过也拒绝，免得切走后要重新扫码；确定不要它才加 --discard-unsaved
  launch                       启动游戏（游戏开着会拒绝）
  profile [--exe 路径] [--args 参数]
                               不带参数是查看游戏路径和探测结果；带了是设置。--args "" 清掉启动参数
  edit <账号> [--alias 名] [--uid 号] [--status active|expired] [--sort 数字] [--protect|--unprotect]
                               --protect 开启保护：AI 和 --lab 不能切到、覆盖、修改、删除这个号，你自己照常用；--unprotect 取消
  remove <账号>                只删记录，不动注册表
  clear [--discard-unsaved]    清掉当前登录态（当前号要先存过），下次开游戏会要求登录。一般用 add
  runner on|off|status [--force]
                               账号执行器：应用商店版 AI 客户端（如 Claude 桌面版）里切号要靠它，普通权限。
                               它归另一个文件夹里还能用的那份时，on、off 都拒绝；确定要改才加 --force
  attach                       BetterGI 开着时，让它连上刚打开的游戏。切号窗口在启动游戏后调用；bettergi 为 null 表示它没开或不支持
  uac-free on|off|status|plan  免 UAC：关游戏、开游戏不再弹权限框。启用、卸载各弹一次；plan 是看启用时会登记哪些游戏
通用参数：--game hk4e_cn|hk4e_global（默认 ${DEFAULT_GAME}）  --store 目录（默认装好的那份里的 data）
          --by-ai  不是用户自己在操作，不许动开了保护的号（MCP 工具都带着）；--lab 也一样
<账号> 可以写 id 或备注名`;

const VALUE_FLAGS = ["game", "alias", "uid", "update", "status", "sort", "store", "exe", "args"];
const BOOL_FLAGS = ["launch", "force-close", "discard-unsaved", "lab", "by-ai", "protect", "unprotect"];

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { opts._.push(a); continue; }
    const key = a.slice(2);
    if (BOOL_FLAGS.includes(key) || (key === "force" && opts._[0] === "runner")) { opts[key] = true; continue; }
    if (!VALUE_FLAGS.includes(key)) throw new AccountError("BAD_ARGS", `不认识的参数：${a}\n${USAGE}`);
    if (i + 1 >= argv.length) throw new AccountError("BAD_ARGS", `${a} 后面要跟一个值`);
    opts[key] = argv[++i];
  }
  return opts;
}

// 数据目录放得不对时的提醒，见 service.mjs
const warned = ({ warnings }) => (warnings?.length ? { warnings } : {});

// onProgress：add 的进度（closing、launching、waiting、saving），切号窗口用来显示
export async function run(argv, deps, { onProgress } = {}) {
  const opts = parseArgs(argv);
  const [cmd, ref] = opts._;
  const guarded = Boolean(opts["by-ai"] || opts.lab);
  const s = createSwitcher(deps, { guarded });
  const biz = opts.game;
  const needRef = () => { if (!ref) throw new AccountError("BAD_ARGS", `${cmd} 要写账号的 id 或备注名`); return ref; };
  switch (cmd) {
    case "list": return { accounts: await s.list(biz) };
    case "export-list": return exportList(deps.store, { biz, now: deps.now });
    case "overview": return { ...await s.overview(biz), ...warned(deps) };
    case "current": return { ...await s.current(biz), ...warned(deps) };
    case "add": return addAccount(s, deps, { biz, alias: opts.alias, update: opts.update, guarded, forceClose: opts["force-close"] === true,
      discardUnsaved: opts["discard-unsaved"] === true, onProgress });
    case "capture": return s.capture({ biz, alias: opts.alias, uid: opts.uid, update: opts.update });
    case "unsaved": return s.unsaved();
    case "save-unsaved": needRef(); return s.saveUnsaved(opts._.slice(1));
    case "switch": return s.switchTo(needRef(), { biz, launch: opts.launch === true, forceClose: opts["force-close"] === true, discardUnsaved: opts["discard-unsaved"] === true });
    case "launch": return s.launch({ biz });
    case "profile": return s.profile({ biz, exe: opts.exe, args: opts.args });
    case "edit":
      if (opts.protect && opts.unprotect) throw new AccountError("BAD_ARGS", "--protect 和 --unprotect 只能写一个");
      return s.edit(needRef(), { biz, alias: opts.alias, uid: opts.uid, status: opts.status, sort: opts.sort, ...((opts.protect || opts.unprotect) && { protect: Boolean(opts.protect) }) });
    case "remove": return s.remove(needRef(), { biz });
    case "clear": return s.clear({ biz, discardUnsaved: opts["discard-unsaved"] === true });
    default: throw new AccountError("BAD_ARGS", USAGE);
  }
}

// BetterGI 隔离模式的管道名不同，和它一样用 --lab 指明（只供开发）
async function attachBetterGi(lab) {
  const [{ createBetterGi }, { userSid, bgiHere }] = await Promise.all([import("./bettergi.mjs"), import("./win.mjs")]);
  return (await createBetterGi(userSid, lab, bgiHere)).attach();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const out of [process.stdout, process.stderr]) out.on("error", () => {}); // 切号窗口中途被关掉：管道断了也要把事情做完
  const print = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
  try {
    if (process.platform !== "win32") throw new AccountError("NOT_WINDOWS", "只能在 Windows 上用；离线测试见 test/");
    const argv = process.argv.slice(2);
    const storeArg = argv.indexOf("--store");
    const dir = storeArg >= 0 && argv[storeArg + 1] ? resolve(argv[storeArg + 1]) : DATA_DIR;
    if (dir === DATA_DIR) requireInstalled();
    const svc = createService({ win: await import("./win.mjs"), dir });
    const { _: [cmd, sub], lab = false, force = false, "by-ai": byAi = false } = parseArgs(argv);
    let result;
    if (cmd === "serve-queue") result = { handled: await svc.serveQueue(run) }; // 执行器任务自己用
    else if (cmd === "runner") result = await svc.runner(sub, { force });
    else if (cmd === "uac-free") result = sub === "plan" ? await svc.uacFreePlan() : await svc.uacFree(sub);
    else if (cmd === "attach") result = { bettergi: await attachBetterGi(lab) };
    else if (cmd === "export-list") result = await run(argv, { store: fileStore(dir) }); // 只读账号库文件，不碰注册表，不用绕道执行器
    else if (cmd === "verify") result = await verifyStore(fileStore(dir), (await import("./win.mjs")).dpapi);
    else if (cmd === "restore") result = await restoreStore(fileStore(dir), { audit: fileAudit(dir), guarded: lab || byAi });
    // Claude 桌面版这类应用商店版客户端里，注册表是私有副本（2026-12-17 实测），自动交给执行器
    // 加号要等几分钟，进度写到标准错误，给切号窗口（panel.ps1）显示
    else result = await svc.exec((args, deps) => run(args, deps, { onProgress: (stage) => process.stderr.write(`progress:${stage}\n`) }), argv);
    print(result);
    if (result?.launch?.launched === false || result?.added === false || result?.all_usable === false) process.exitCode = 1; // 号切好了但游戏没启动成功；加号取消或超时
  } catch (e) {
    print({ error: { code: e.code ?? "INTERNAL", message: e.message, ...(e.details ? { details: e.details } : {}) } });
    process.exitCode = 1;
  }
}

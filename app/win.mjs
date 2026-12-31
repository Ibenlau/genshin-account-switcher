// Windows 上的注册表、进程、DPAPI 适配，全部经 win-accounts.ps1。凭证只走标准输入输出（Base64），不进命令行参数。
import { execFile } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { asciiJson, createPsWorker, runPs } from "./ps.mjs";
import { loginFilesDenied } from "./errors.mjs";
import { AccountError, judgeLogs, loginMarks, uidInfoOutdated } from "./core.mjs";
import { whileBusy } from "./store.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "win-accounts.ps1");
/** 马上能做完的，都交给一直开着的那个：等游戏退出、等用户登录时要反复查进程 */
const quick = createPsWorker(SCRIPT);

// 助手自己没起来、没答复（ps.mjs 里都以“PowerShell ”开头），不等于这份解不开、任务没了。只用在最先碰到它的两处：查执行器任务、解密
const helperFailed = (e) => {
  throw e.message.startsWith("PowerShell ") ? new AccountError("HELPER_FAILED", `切号要用的 PowerShell 没起来或没答复，存下的号没有动，稍后再试一次；一直这样，多半是杀毒软件或系统策略拦了它（${e.message}）`) : e;
};

/** 要等用户点权限框、等窗口出来的，单独开一个，免得挡住上面那个 */
async function ps(action, input, timeoutMs = 30_000) {
  const { stdout } = await runPs(["-File", SCRIPT, "-Action", action], { input: asciiJson(input), timeoutMs });
  let res;
  try { res = JSON.parse(stdout.trim().split(/\r?\n/).pop()); } catch { throw new Error(`PowerShell 没有给出结果（${action}）`); }
  if (res.error) throw new Error(res.error);
  return res;
}

export const winRegistry = {
  async read(key, name) {
    const { entry } = await quick("read", { key, name });
    if (!entry) return null;
    if (entry.kind === "binary") return { kind: "binary", bytes: Buffer.from(entry.b64, "base64") };
    if (entry.kind === "dword") return { kind: "dword", value: entry.value };
    return { kind: entry.kind };
  },
  async write(key, name, entry) {
    const wire = entry == null ? null
      : entry.kind === "binary" ? { kind: "binary", b64: entry.bytes.toString("base64") }
      : { kind: entry.kind, value: entry.value };
    await quick("write", { key, name, entry: wire });
  },
};

// HoYoverse 版的登录文件夹（在游戏目录里，见 login.mjs）。文件很小，正常只有几十 KB，多得离谱就不读
const MAX_LOGIN_BYTES = 10 * 1024 * 1024;
const listFiles = (dir, sub = "") => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub), { withFileTypes: true }) : []).flatMap((e) => {
  const name = sub ? `${sub}/${e.name}` : e.name;
  return e.isDirectory() ? listFiles(dir, name) : e.isFile() ? [name] : [];
});
const filesError = (e, dir) => (["EPERM", "EACCES", "EBUSY"].includes(e.code) ? loginFilesDenied(dir) : e);
const put = (dir, entries) => {
  mkdirSync(dir, { recursive: true });
  for (const f of entries) {
    mkdirSync(dirname(join(dir, f.name)), { recursive: true });
    writeFileSync(join(dir, f.name), f.bytes);
  }
};
const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
export const winFiles = {
  async read(dir) {
    try {
      const from = !existsSync(dir) && existsSync(`${dir}.bak`) ? `${dir}.bak` : dir; // 上次换到一半断了：原来那份还叫 .bak
      const names = listFiles(from), size = names.reduce((n, name) => n + statSync(join(from, name)).size, 0);
      if (size > MAX_LOGIN_BYTES) throw new AccountError("LOGIN_FILES_INVALID", `登录记录的文件夹有 ${Math.round(size / 1024 / 1024)} MB，正常只有几十 KB，没有读它。看看里面是不是放错了东西：${dir}`);
      return names.map((name) => ({ name, bytes: readFileSync(join(from, name)) }));
    } catch (e) { throw filesError(e, dir); }
  },
  // 先在旁边写好整份新的（.stage），再把两个文件夹的名字换过来：写到一半出错或断电，原来那份都还是完整的
  async write(dir, entries) {
    const stage = `${dir}.stage`, old = `${dir}.bak`;
    try {
      if (!existsSync(dir) && existsSync(old)) renameSync(old, dir);
      for (const d of [stage, old]) removeDir(d);
      put(stage, entries);
      mkdirSync(dir, { recursive: true });
      const moved = await whileBusy(() => renameSync(dir, old)).then(() => true, () => false);
      if (moved) await whileBusy(() => renameSync(stage, dir)).catch((e) => { renameSync(old, dir); throw e; });
      else { // 有别的程序开着里面的文件，Windows 不让改文件夹的名字：只能在原处一个个写
        for (const name of listFiles(dir)) if (!entries.some((f) => f.name === name)) rmSync(join(dir, name));
        put(dir, entries);
      }
    } catch (e) { throw filesError(e, dir); } finally {
      for (const d of existsSync(dir) ? [stage, old] : [stage]) try { removeDir(d); } catch { /* 下次写之前再清 */ }
    }
  },
};

// 控制口的管道名里有当前用户的 SID
export const userSid = () => new Promise((resolve, reject) => {
  execFile(join(process.env.SystemRoot || "C:\\Windows", "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { windowsHide: true, timeout: 10_000 }, (e, out) => {
    const sid = String(out).match(/S-1-[\d-]+/)?.[0];
    if (sid) resolve(sid); else reject(e ?? new Error("查不到当前用户的 SID"));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));

// 免 UAC（可选）。文件夹名和任务名沿用早期版本的：整台电脑只有一份，以前启用过的不用重来。
// 启用后 %ProgramData%\BetterGI-MCP 里有两个专职任务用的脚本，game-control.json 记着每个区服登记的
// 游戏本体、启动参数和签名证书，只有管理员能改。任务照它做；这里只用它判断任务和当前要开的游戏对不对得上
export const UAC_FREE_DIR = join(process.env.ProgramData || "C:\\ProgramData", "BetterGI-MCP");
export const uacFreeGames = () => { try { return readJson(join(UAC_FREE_DIR, "game-control.json")).games ?? {}; } catch { return {}; } };
const taskRun = async (name) => (await quick("task-run", { name })).ok === true;
const taskStatus = (action, processName, since) => {
  try {
    const s = readJson(join(UAC_FREE_DIR, "status", `${action}-${processName}.json`));
    return Date.parse(s.at) >= since - 2000 ? s : null;
  } catch { return null; }
};

// 计划任务总是在主桌面上跑：在子会话里用它，游戏会开到主桌面去，也关不掉子会话里的。所以不在主桌面时不走任务
const onConsole = async () => (await quick("session")).console !== false;
// 子会话的桌面通常只有 1920×1080，带标题栏的游戏窗口放不下，会被压矮
export const OTHER_DESKTOP_ARGS = "-popupwindow -screen-width 1920 -screen-height 1080";

// 关游戏的任务做完了、游戏却还在时，它写下的结果是什么意思
const CLOSE_WHY = {
  none: "开着的不是启用时登记的那一份游戏，或者免 UAC 是旧版，停用再启用一次就好",
  unreadable: "Windows 没告诉它开着的游戏在哪，认不准就不关",
  graceful: "登记的那份关掉了，还有一份开着",
  forced: "登记的那份关掉了，还有一份开着",
};

/** 等关游戏的任务做完。先看结果再看进程：任务做完才写结果，写了而游戏还在，就是没关掉，不用再等 */
export async function waitTaskClosed(running, status, pause = sleep) {
  for (let i = 0; i < 40; i++) {
    await pause(1000);
    let s = status();
    if (!(await running())) {
      // 游戏退出和任务写下结果之间有一点间隔
      for (let k = 0; !s && k < 10; k++) { await pause(300); s = status(); }
      return { closed: true, method: s?.method ?? "unknown" };
    }
    if (s) return { closed: false, method: s.method };
  }
  return { closed: false };
}

export const winProcess = {
  async running(name) { return [].concat((await quick("procs", { name })).pids ?? []); },
  async elsewhere(name) { return [].concat((await quick("procs", { name })).elsewhere ?? []); },
  // 先请窗口关闭（游戏自己保存退出），15 秒没退再强制结束。启用了免 UAC 就交给专职任务；
  // 没启用、任务没了或没关掉，就自己做：游戏是管理员权限，这边不是时会弹一次权限框，等用户点
  async close(name, biz) {
    const reg = biz && await onConsole() ? uacFreeGames()[biz] : null;
    let note;
    if (reg && reg.process === name) {
      const since = Date.now();
      if (await taskRun(`GameClose-${biz}`)) {
        const r = await waitTaskClosed(async () => (await winProcess.running(name)).length > 0, () => taskStatus("Close", name, since));
        if (r.closed) return { method: r.method, via: "task" };
        note = `免 UAC 任务没能关掉游戏（${CLOSE_WHY[r.method] ?? (r.method ? "任务自己出错了" : "等了 40 秒游戏还在")}），改用权限弹窗`;
      } else note = "免 UAC 任务不可用（可能被删了），改用权限弹窗";
    }
    const r = await ps("close", { name, graceSec: 15 }, 240_000);
    if (r.cancelled) throw new AccountError("CLOSE_CANCELLED", "管理员权限弹窗被取消了，游戏没有关，号也没切");
    return { method: r.method, via: r.elevated ? "uac" : "direct", ...(note ? { note } : {}) };
  },
};

/** 从文件末尾往前，一块一块地给，每一块都从行首开始。日志可能很大，够用就停，不整个读进来 */
export function* linesBack(path, chunk = 256 << 10) {
  const fd = openSync(path, "r");
  try {
    let rest = Buffer.alloc(0);
    for (let end = fstatSync(fd).size; end > 0; end -= chunk) {
      const from = Math.max(0, end - chunk), part = Buffer.alloc(end - from);
      rest = Buffer.concat([part.subarray(0, readSync(fd, part, 0, part.length, from)), rest]);
      // 最前面那一行可能还差一截，留给下一块
      const at = from ? rest.indexOf(10) : 0;
      if (at < 0) continue;
      yield rest.subarray(at);
      rest = rest.subarray(0, at);
    }
  } finally { closeSync(fd); }
}
const cacheFile = (game, name) => join(process.env.USERPROFILE || homedir(), "AppData", "LocalLow", game.cacheDir, name);
/** 游戏日志里和登录有关的几种记录，见 uid.mjs。从末尾往前找，够下结论就停；日志读不到当没有 */
const marksOf = (file) => {
  let marks = "";
  try {
    for (const bytes of linesBack(file)) if (uidInfoOutdated(marks = loginMarks(bytes.toString("latin1")) + marks)) break;
  } catch { /* 没有这份日志 */ }
  return marks;
};

// 游戏登录时自己写的 UidInfo.txt（LocalLow 下）和它的修改时间，读不到就是 null。
// loggedOut、outdated、unproven：从同目录的游戏日志看出来的，见 uid.mjs（日志读不到当没有）
export const winUidHint = {
  async lastLogin(game) {
    if (!game.cacheDir) return null;
    let hint;
    try {
      const file = cacheFile(game, "UidInfo.txt");
      hint = { text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs };
    } catch { return null; }
    return { ...hint, ...judgeLogs(marksOf(cacheFile(game, "output_log.txt")), () => marksOf(cacheFile(game, "output_log.txt.last"))) };
  },
};

// 游戏日志 output_log.txt 新写的部分，给加号流程等“进到游戏里”用（每 1.5 秒一次，只读新增，不读全文）。
// cursor 为 null 时只返回当前末尾。游戏每次启动会重写日志：文件变小或开头变了就从头读。
// 不看创建时间：NTFS 的文件名隧道会让马上重建的同名文件沿用旧的创建时间
const LOG_HEAD = 256, LOG_MAX = 4 * 1024 * 1024;
const readAt = (fd, pos, len) => { const b = Buffer.alloc(len); return b.subarray(0, readSync(fd, b, 0, len, pos)).toString("latin1"); };
export const winGameLog = {
  async read(game, cursor) {
    let fd;
    try { fd = openSync(cacheFile(game, "output_log.txt"), "r"); } catch { return { cursor: cursor ?? { offset: 0, head: "" }, text: "" }; }
    try {
      const size = fstatSync(fd).size;
      const head = readAt(fd, 0, Math.min(LOG_HEAD, size));
      if (!cursor) return { cursor: { offset: size, head }, text: "" };
      const from = size < cursor.offset || !head.startsWith(cursor.head) ? 0 : cursor.offset;
      const start = Math.max(from, size - LOG_MAX);
      return { cursor: { offset: size, head }, text: readAt(fd, start, size - start) };
    } finally { closeSync(fd); }
  },
};

// 启用了免 UAC、而且要开的正是登记的那一份游戏（路径和启动参数都一样），就交给专职任务；
// 否则自己启动：游戏要管理员权限，会弹 UAC，等用户点，最多 3 分钟。参数是给测试换掉的
export const createStart = ({ games = uacFreeGames, run = taskRun, status = taskStatus, shell = ps, wait = sleep, console = onConsole } = {}) => async ({ exe, args: given, cwd, biz }) => {
  const main = await console(), args = main ? given : given || OTHER_DESKTOP_ARGS;
  const reg = biz && main ? games()[biz] : null;
  let note, stale = false;
  if (reg) {
    if (reg.exe.toLowerCase() === exe.toLowerCase() && (reg.args ?? "") === (args ?? "")) {
      const since = Date.now();
      if (await run(`GameStart-${biz}`)) {
        // 任务先核对签名再启动，做完写下结果，一般一两秒。最多等 15 秒，等不到就当它还在启动，由调用方看进程
        let s = null;
        for (let i = 0; !s && i < 50; i++) { await wait(300); s = status("Start", reg.process, since); }
        if (!s || ["started", "already_running"].includes(s.method)) return { via: "task" };
        stale = s.method === "signature_mismatch";
        note = stale ? "游戏的数字签名和启用免 UAC 时登记的不一样（多半是游戏更新换了签名证书），这次改用权限弹窗。请重新启用一次免 UAC，以后就不再弹框"
          : "免 UAC 任务没能启动游戏，这次改用权限弹窗";
      } else note = "免 UAC 任务不可用（可能被删了），改用权限弹窗";
    } else note = "游戏路径或启动参数和启用免 UAC 时登记的不一样，这次用权限弹窗；要免弹窗，重新启用一次免 UAC";
  }
  // uac_free_stale：切号小窗口据此提示重新启用
  const extra = { ...(note ? { note } : {}), ...(stale ? { uac_free_stale: true } : {}) };
  const r = await shell("start", { exe, args, cwd }, 180_000);
  if (r.cancelled) throw new AccountError("LAUNCH_CANCELLED", `管理员权限弹窗被取消了，游戏没有启动${stale ? `。${note}` : ""}`, stale ? extra : undefined);
  return { via: "shell", ...extra };
};

// 这个桌面上的 BetterGI 用哪几种管道名（bettergi.mjs 的 child），按顺序试。主桌面的是普通的；桌面分身里的带 .child；远程桌面里的也是普通的。
// 不在主桌面、这个桌面上又没开 BetterGI 时一个都不连：普通那个会连到主桌面那份，它看不到这边的游戏，只会一直等
export const bgiHere = async (main = onConsole, running = winProcess.running) => (await main() ? [false] : (await running("BetterGI")).length ? [true, false] : []);

export const winLauncher = {
  // 候选路径：① 游戏上次运行时日志里记的本体目录（最准）；② 官方启动器（国服米哈游启动器、国际服 HoYoPlay）安装目录下的默认游戏目录。是否存在由调用方核对
  async detect(game) {
    const out = [];
    try {
      const log = readFileSync(cacheFile(game, "output_log.txt"), "utf8");
      const hits = [...log.matchAll(new RegExp(`([A-Za-z]:[\\\\/][^\\r\\n"]*?)[\\\\/]${game.process}_Data`, "g"))];
      if (hits.length) out.push(join(hits.at(-1)[1], game.exe));
    } catch { /* 没开过游戏就没有日志 */ }
    if (game.hyp) {
      try {
        const { path } = await quick("hyp", { key: game.hyp.key });
        if (path) out.push(join(path, game.hyp.dir, game.exe));
      } catch { /* 没装这个启动器 */ }
    }
    return out;
  },
  async exists(p) { try { return statSync(p).isFile(); } catch { return false; } },
  start: createStart(),
  // 刚启动的游戏放到最前面：由后台启动时，Windows 会让它留在别的窗口后面（2026-12-19 实测）。最多等窗口 20 秒
  async toFront(game) { return (await ps("front", { name: game.process, waitSec: 20 }, 40_000)).front; },
};

// 计划任务：查询、叫醒、注册执行器、启用或卸载免 UAC。全部只动 \BetterGI-MCP\ 这个文件夹
export const winTasks = {
  // 祖先进程里有 MSIX 包身份就返回包名：这时注册表是私有副本
  async isolation() { return (await quick("isolation")).package ?? null; },
  query: (name) => quick("task-query", { name }).catch(helperFailed),
  run: taskRun,
  installRunner: (name, { node, script }) => ps("runner-install", { name, node, script }),
  uninstallRunner: (name) => ps("runner-uninstall", { name }),
  // games：[{biz, exe, args}]。会弹一次权限框；返回 {cancelled} 或 {code}
  uacFree: (mode, games = []) => ps("uacfree", { mode, games: games.length ? Buffer.from(JSON.stringify(games)).toString("base64") : "" }, 240_000),
};

// DPAPI，作用域是当前 Windows 用户：换电脑、换用户都解不开
export const dpapi = {
  async protect(bytes) { return Buffer.from((await quick("protect", { b64: bytes.toString("base64") })).b64, "base64"); },
  async unprotect(bytes) { return Buffer.from((await quick("unprotect", { b64: bytes.toString("base64") }).catch(helperFailed)).b64, "base64"); },
};

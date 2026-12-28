// 账号库：一个 JSON 文件，凭证字段只存加密后的 Base64。写入先写临时文件再改名，不会写坏一半。
// 改动都要先拿锁（同目录下的 accounts.lock），两个命令同时改时后来的直接报错，不排队。
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AccountError } from "./core.mjs";

const STALE_MS = 2 * 60 * 1000; // 锁里没有进程号（旧版留下的）
const OWNED_STALE_MS = 15 * 60 * 1000; // 有进程号、进程也还在：可能停在权限框上，多等一会儿
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 杀毒软件、备份软件会短暂占着文件，改名失败就再试几次（最多约 1 秒）
export async function whileBusy(work) {
  for (let i = 0; ; i++) {
    try { return work(); } catch (e) { if (i >= 9 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e; }
    await sleep(100);
  }
}
// 先写临时文件再改名。临时文件每次名字都不同，同一个程序里两处同时存也不会写进同一个
export async function writeAtomic(file, text, rename = renameSync) {
  const tmp = `${file}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, text, { flush: true }); // 先落盘再改名，不然断电后可能名字换了、内容是空的
    await whileBusy(() => rename(tmp, file));
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

// 锁文件里是“进程号 随机串”。释放、清残留之前都核对内容，只删自己拿的、或刚才看过确实是残留的那一把。
// 返回释放用的函数；它的 renew() 说明还在用，拿得比 OWNED_STALE_MS 久的要隔一阵调一次
const readLock = (file) => { try { return { text: readFileSync(file, "utf8"), age: Date.now() - statSync(file).mtimeMs }; } catch { return null; } };
const dropLock = (file, text) => { if (readLock(file)?.text === text) rmSync(file, { force: true }); };
// 杀毒、备份软件可能正占着锁文件：等一会儿再删。还是删不掉也不报错，要做的事已经做完了
const freeLock = (file, text) => whileBusy(() => { if (readFileSync(file, "utf8") === text) rmSync(file, { force: true }); }).catch(() => {});
const renewLock = (file, text) => { if (readLock(file)?.text === text) try { utimesSync(file, new Date(), new Date()); } catch { /* 下次再说 */ } };
export function takeLock(file, busy) {
  const mine = `${process.pid} ${randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, mine, { flag: "wx" });
      return Object.assign(() => freeLock(file, mine), { renew: () => renewLock(file, mine) });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const held = readLock(file);
      if (!held) continue; // 刚好释放了
      const pid = parseInt(held.text, 10);
      if (!(pid ? !alive(pid) || held.age > OWNED_STALE_MS : held.age > STALE_MS)) break;
      dropLock(file, held.text);
    }
  }
  throw new AccountError("SWITCH_IN_PROGRESS", busy);
}

export function fileStore(dir) {
  const file = join(dir, "accounts.json");
  const lock = (name, busy) => { mkdirSync(dir, { recursive: true }); return takeLock(join(dir, name), busy); };
  return {
    async load() {
      try {
        const data = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(data.accounts)) throw new Error("格式不对");
        return data;
      } catch (e) {
        if (e.code === "ENOENT") return { version: 1, accounts: [] };
        throw new AccountError("STORE_BROKEN", `账号库读不了（${file}）：${e.message}`);
      }
    },
    async save(data) {
      try {
        mkdirSync(dir, { recursive: true });
        await writeAtomic(file, JSON.stringify({ ...data, version: 1 }, null, 2));
      } catch (e) {
        throw new AccountError("STORE_WRITE_FAILED", `账号库存不了：${e.message}。看看磁盘是不是满了，或者文件被别的程序占着，再试一次`);
      }
    },
    async lock() { return lock("accounts.lock", "另一个切号或保存正在进行，稍后再试"); },
    // 启动锁：从关游戏、换号到看见游戏进程，全程只许一个在做，免得两边同时拉起游戏。加号要一直拿到用户登录完
    async launchLock() { return lock("launch.lock", "另一个切号、加号或启动正在进行，稍后再试。正在加号的话，关掉游戏就会取消"); },
  };
}

// 审计日志：一行一条 JSON，只有脱敏字段（core 里组好的）。记的都是已经做完的事，记不上也不能说成没做成
export const fileAudit = (dir) => (event) => {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "audit.log"), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch { /* 日志被占着、设成了只读 */ }
};

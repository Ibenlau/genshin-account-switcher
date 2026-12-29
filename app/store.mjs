// 账号库：一个 JSON 文件，凭证字段只存加密后的 Base64。写入先写临时文件再改名，不会写坏一半。
// 每次写之前，把现在这份另存成 accounts.json.bak，只留这一代。读不了时由用户用它恢复（restore.mjs），不自动换。
// 改动都要先拿锁（同目录下的 accounts.lock），两个命令同时改时后来的直接报错，不排队。
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

const parse = (text) => {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.accounts)) throw new Error("格式不对");
  return data;
};

export function fileStore(dir) {
  const file = join(dir, "accounts.json"), backup = `${file}.bak`;
  const good = (path) => { try { const text = readFileSync(path, "utf8"); return { text, data: parse(text) }; } catch { return null; } };
  // can_restore：坏了或者没了，而上一份还能用。只是被别的程序占着、读不到的不算，等一会儿就好
  const broken = (why, damaged = true) => {
    const can_restore = damaged && good(backup) !== null;
    return new AccountError("STORE_BROKEN", `账号库读不了（${file}）：${why}${can_restore ? "。有上一份可以换回去：请用户打开切号窗口按提示恢复，或者自己运行 restore" : ""}`, { can_restore });
  };
  const lock = (name, busy) => { mkdirSync(dir, { recursive: true }); return takeLock(join(dir, name), busy); };
  return {
    async load() {
      let text;
      try { text = readFileSync(file, "utf8"); } catch (e) {
        if (e.code !== "ENOENT") throw broken(e.message, false);
        // 从没存过才是空的。文件没了、上一份还在，多半是被误删或被杀毒软件隔离了：当成空的接着存，上一份也会被盖掉
        if (good(backup)) throw broken("文件不见了");
        return { version: 1, accounts: [] };
      }
      try { return parse(text); } catch (e) { throw broken(e.message); }
    },
    async save(data) {
      try {
        mkdirSync(dir, { recursive: true });
        // 现在这份是好的才留，坏的不能盖掉上一份。留不成也接着存：刚拿到的登录状态比备份要紧
        const old = good(file);
        if (old) await writeAtomic(backup, old.text).catch(() => {});
        await writeAtomic(file, JSON.stringify({ ...data, version: 1 }, null, 2));
      } catch (e) {
        throw new AccountError("STORE_WRITE_FAILED", `账号库存不了：${e.message}。看看磁盘是不是满了，或者文件被别的程序占着，再试一次`);
      }
    },
    // 用上一份换掉坏的，坏的那份改名留着。change：换上之前要改的地方
    async restore(change) {
      try { await this.load(); } catch (e) {
        if (!e.details?.can_restore) throw e;
        const { data } = good(backup), next = change(data), kept = `${file}.broken`, backup_time = statSync(backup).mtime.toISOString();
        try {
          const had = existsSync(file);
          if (had) await whileBusy(() => renameSync(file, kept)); // 断在这里也不要紧：文件没了，照样能再恢复一次
          await writeAtomic(file, JSON.stringify(next, null, 2));
          return { data: next, backup_time, ...(had && { broken_file: kept }) };
        } catch (x) { throw new AccountError("STORE_WRITE_FAILED", `账号库存不了：${x.message}。上一份还在，稍后再试一次`); }
      }
      throw new AccountError("STORE_NOT_BROKEN", "账号库是好的，不用恢复，什么也没改");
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

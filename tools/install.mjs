#!/usr/bin/env node
// 把切号器装到（或更新到）运行目录。只换程序，data/ 里的账号一概不碰。
//   node tools/install.mjs --target <运行目录> [--node <node.exe>]
//   --node  第一次装要给：官方 win-x64 的 node.exe，版本和哈希见下面的 NODE。以后更新可以不给，沿用装好的那个；换了版本会提醒重新给
// 先在旁边写好整份新程序（app.new），核对过再和旧的换名字；旧的留在 app.old，坏了能换回去。零依赖。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { oneDriveRoot } from "../app/onedrive.mjs";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** 换版本时两项一起改，哈希取自同版本 SHASUMS256.txt 里 win-x64/node.exe 那一行 */
export const NODE = { version: "v26.15.0", sha256: "833569f1bb586ea2e7547383f02b5f1fc3fb70fd9204399c40625603c3794588" };
const ENTRIES = ["切换账号.cmd", "Switch-Account.cmd"];
const MARK = "installed.json";

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const inside = (dir, parent) => { const r = relative(parent, dir); return r === "" || (!r.startsWith("..") && resolve(parent, r) === resolve(dir) && !/^[A-Za-z]:/.test(r)); };
const git = (...a) => { try { return execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };

/** nodeSha256 只给测试换 */
export function install({ target, node, env = process.env, nodeSha256 = NODE.sha256 }) {
  const no = (why) => { throw new Error(why); };
  if (!target) no("用法：node tools/install.mjs --target <运行目录> [--node <node.exe>]");
  const to = resolve(target), at = (...p) => join(to, ...p);
  if (inside(to, REPO) || inside(REPO, to)) no("运行目录不能和源码仓套在一起：真账号会混进仓库");
  if (/[\\/]AppData([\\/]|$)/i.test(to)) no("运行目录不能放在 AppData 下：商店版 AI 客户端看到的是私有副本");
  if (oneDriveRoot(to, env)) no("运行目录不能放在 OneDrive 同步文件夹里：登录记录会被传上云");
  // 第一次装到一半断了，会只剩 node\node.exe 和 app.new：是自己的，接着装
  const leftover = () => readdirSync(to).every((n) => n === "app.new" || (n === "node" && readdirSync(at(n)).every((f) => f === "node.exe")));
  if (existsSync(to) && !existsSync(at(MARK)) && !leftover()) no(`这个文件夹里已经有别的东西，不是切号器，没有动它：${to}`);

  const nodeTo = at("node", "node.exe");
  if (node && sha(node) !== nodeSha256) no(`--node 给的不是官方 ${NODE.version} win-x64 的 node.exe，哈希对不上`);
  if (!node && !existsSync(nodeTo)) no(`第一次安装要用 --node 给出官方 ${NODE.version} win-x64 的 node.exe`);
  if (!node && sha(nodeTo) !== nodeSha256) no(`这一版要用官方 ${NODE.version} win-x64 的 node.exe，装好的那个不是：重新下载一个，用 --node 给出，什么也没换`);

  const files = readdirSync(join(REPO, "app"));
  const next = at("app.new"), old = at("app.old"), app = at("app");
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  for (const f of files) {
    copyFileSync(join(REPO, "app", f), join(next, f));
    if (sha(join(next, f)) !== sha(join(REPO, "app", f))) no(`复制出来的 ${f} 和源码不一样，旧程序没有动`);
  }
  if (node && !(existsSync(nodeTo) && sha(nodeTo) === nodeSha256)) {
    mkdirSync(at("node"), { recursive: true });
    try { copyFileSync(node, nodeTo); } catch (e) { rmSync(next, { recursive: true, force: true }); no(`换不了 node.exe（${e.code}）：先关掉切号窗口和接了切号工具的 AI 客户端`); }
  }
  const had = existsSync(app);
  try {
    if (had) { rmSync(old, { recursive: true, force: true }); renameSync(app, old); }
  } catch (e) { rmSync(next, { recursive: true, force: true }); no(`旧程序正被占用（${e.code}），什么也没换：先关掉切号窗口和接了切号工具的 AI 客户端`); }
  try { renameSync(next, app); } catch (e) { if (had) renameSync(old, app); no(`换不上新程序（${e.code}），已经换回旧的`); }
  for (const f of ENTRIES) copyFileSync(join(REPO, f), at(f));
  const changes = git("status", "--porcelain"); // null：下载 ZIP 解压的，没有 git 信息
  const mark = { commit: git("rev-parse", "HEAD"), clean: changes === null ? null : changes === "", node: NODE.version, installed_at: new Date().toISOString() };
  writeFileSync(at(MARK), `${JSON.stringify(mark, null, 2)}\n`);
  return { target: to, files: files.length, updated: had, ...mark };
}

/** 装完打印的那句 */
export const said = (r) => `${r.updated ? "已更新" : "已安装"}：${r.target}（${r.files} 个程序文件${r.commit ? `，提交 ${r.commit.slice(0, 8)}` : ""}${r.clean === false ? "，源码有没提交的改动" : ""}），data/ 没有动`;

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { target: { type: "string" }, node: { type: "string" } } });
    console.log(said(install(values)));
  } catch (e) { console.error(`✗ ${e.message}`); process.exitCode = 1; }
}

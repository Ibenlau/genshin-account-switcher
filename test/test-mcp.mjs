// MCP 服务端、安装、解密核对、连 BetterGI 的测试。安装用假的 node.exe 装到临时文件夹
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { run } from "../app/accounts.mjs";
import { ControlError, attachGame, controlPipe, createBetterGi } from "../app/bettergi.mjs";
import { AccountError, createSwitcher } from "../app/core.mjs";
import { createJobs, withAttach } from "../app/mcp-tools.mjs";
import { verifyStore } from "../app/verify.mjs";
import { bgiHere } from "../app/win.mjs";
import { NODE, REPO, install, said } from "../tools/install.mjs";
import { A, B, fakeEnv, login, rejects } from "./test-fake.mjs";

/** 开一个真的服务端。env 里装作在 Claude 桌面版里：命令只会去找执行器，碰不到真的登录状态 */
function client(script) {
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "claude-desktop" } });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  let id = 0;
  return {
    raw: (line) => new Promise((r) => { waiting.set(null, r); child.stdin.write(`${line}\n`); }),
    ask: (method, params) => new Promise((r) => { waiting.set(++id, r); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); }),
    note: (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`),
    close: () => new Promise((r) => { child.on("exit", r); child.stdin.end(); }),
  };
}
const body = (m) => JSON.parse(m.result.content[0].text);

async function protocolTests(ok) {
  const c = client(join(REPO, "app", "mcp.mjs"));
  const init = (await c.ask("initialize", { protocolVersion: "2025-03-26" })).result;
  assert.deepEqual([init.serverInfo.name, init.protocolVersion, Object.keys(init.capabilities)], ["genshin-accounts", "2025-03-26", ["tools"]]);
  c.note("notifications/initialized");
  const { tools } = (await c.ask("tools/list")).result;
  assert.deepEqual(tools.map((t) => t.name), ["account_status", "account_switch", "account_add"]);
  for (const t of tools) assert.ok(t.inputSchema.type === "object" && !("run" in t) && !("noBgi" in t));
  assert.deepEqual(tools[1].inputSchema.required, ["account"]);
  for (const [name, args, want] of [["account_switch", {}, /缺少参数：account/], ["account_switch", { account: " " }, /不能为空/], ["account_switch", { account: "a", force_close: "yes" }, /类型应为 boolean/],
    ["account_status", { game: "hk4e_bili" }, /只能是/], ["account_status", [], /必须是对象/], ["no_such", {}, /未知工具/]]) {
    const { error } = await c.ask("tools/call", { name, arguments: args });
    assert.equal(error.code, -32602); assert.match(error.message, want);
  }
  assert.equal((await c.ask("no/such")).error.code, -32601);
  assert.equal((await c.raw("{")).error.code, -32700);
  // 从源码仓直接跑：什么都不做，也不建数据目录
  const said = await c.ask("tools/call", { name: "account_status", arguments: { wait_seconds: 999, extra: 1 } });
  assert.ok(said.result.isError);
  assert.equal(body(said).error.code, "NOT_INSTALLED");
  assert.equal(JSON.parse(said.result.content[1].text).warnings.length, 2, "越界的截断、不认识的忽略，都提醒");
  await c.close();
  assert.ok(!existsSync(join(REPO, "data")));
  ok("MCP：握手、三个工具、参数检查；从源码仓跑时拒绝，不碰登录状态");
}

async function installTests(ok, tmp) {
  const node = join(tmp, "node.exe"), sha = (text) => createHash("sha256").update(text).digest("hex");
  writeFileSync(node, "fake node");
  const go = (o = {}) => install({ node, env: {}, nodeSha256: sha("fake node"), ...o });
  // 系统临时文件夹就在 AppData 里，测试要先绕开那一条才能往下测
  const outside = join(REPO, "..", `switcher-test-${process.pid}`);
  try {
    for (const [o, want] of [[{ target: join(REPO, "run") }, /源码仓/], [{ target: join(REPO, "..") }, /源码仓/], [{ target: "C:\\Users\\x\\AppData\\Local\\s" }, /AppData/],
      [{ target: join(outside, "OneDrive", "s") }, /OneDrive/], [{ target: outside, node: undefined }, /--node/], [{ target: outside, nodeSha256: "0" }, /哈希/]]) assert.throws(() => go(o), want);
    assert.ok(!existsSync(outside), "拒绝时什么都没建");
    mkdirSync(outside); writeFileSync(join(outside, "别人的.txt"), "x");
    assert.throws(() => go({ target: outside }), /已经有别的东西/);
    assert.deepEqual(readdirSync(outside), ["别人的.txt"]);
    rmSync(outside, { recursive: true });

    const run = (o) => go({ target: outside, ...o }), p = (...x) => join(outside, ...x);
    assert.equal(run().updated, false);
    assert.deepEqual(readdirSync(outside).sort(), ["Switch-Account.cmd", "app", "installed.json", "node", "切换账号.cmd"].sort(), "数据目录不由安装来建");
    assert.deepEqual(readdirSync(p("app")).sort(), readdirSync(join(REPO, "app")).sort());

    // 更新：账号一个字节不动，去掉的程序文件清掉，旧程序留一份
    mkdirSync(p("data")); writeFileSync(p("data", "accounts.json"), "账号"); writeFileSync(p("app", "以前的.mjs"), "x");
    assert.equal(run({ node: undefined }).updated, true);
    assert.deepEqual([readFileSync(p("data", "accounts.json"), "utf8"), existsSync(p("app", "以前的.mjs")), existsSync(p("app.old", "以前的.mjs")), existsSync(p("app.new"))], ["账号", false, true, false]);
    if (process.platform === "win32") {
      const inUse = openSync(p("app", "core.mjs"), "r"); // 有程序开着里面的文件，Windows 不让改文件夹的名字
      try { assert.throws(() => run(), /占用/); } finally { closeSync(inUse); }
      assert.ok(existsSync(p("app", "core.mjs")) && !existsSync(p("app.new")), "占用时旧程序还在原处");

      // 装好的那份：能过安装检查，命令交给执行器。这里的执行器不归它，所以报错，不会叫醒别人的
      const c = client(p("app", "mcp.mjs"));
      assert.match(body(await c.ask("tools/call", { name: "account_status", arguments: {} })).error.code, /^RUNNER_(NOT_ENABLED|POINTS_ELSEWHERE)$/);
      await c.close();
      assert.equal(readFileSync(p("data", "accounts.json"), "utf8"), "账号");
    }
    // 换了 Node 版本：不能悄悄沿用旧的，还把它记成新的
    const old = readFileSync(p("installed.json"), "utf8");
    writeFileSync(p("node", "node.exe"), "older node");
    assert.throws(() => run({ node: undefined }), /--node/);
    assert.deepEqual([readFileSync(p("installed.json"), "utf8"), existsSync(p("app.new"))], [old, false], "什么都没换");
    assert.equal(run().updated, true);
    // 第一次装到一半断了，只剩 node 文件夹：能接着装；里面有别的东西的不算
    rmSync(outside, { recursive: true });
    mkdirSync(p("node"), { recursive: true }); mkdirSync(p("app.new"));
    writeFileSync(p("node", "npm.cmd"), "x");
    assert.throws(() => run(), /已经有别的东西/);
    rmSync(p("node", "npm.cmd"));
    assert.equal(run().updated, false);

    // 照 README 下载 ZIP 解压的，没有 git 信息：不说“有没提交的改动”
    const zip = join(outside, "zip"), dest = join(outside, "from-zip");
    for (const d of ["app", "tools", "切换账号.cmd", "Switch-Account.cmd"]) cpSync(join(REPO, d), join(zip, d), { recursive: true });
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: outside };
    const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
      `const { install, said } = await import(${JSON.stringify(pathToFileURL(join(zip, "tools", "install.mjs")).href)}); const r = install(${JSON.stringify({ target: dest, node, env: {}, nodeSha256: sha("fake node") })}); console.log(JSON.stringify({ r, text: said(r) }))`], { env, encoding: "utf8" }));
    assert.deepEqual([out.r.commit, out.r.clean, /提交/.test(out.text)], [null, null, false], out.text);
    assert.match(said({ ...out.r, commit: "0123456789", clean: false }), /提交 01234567，源码有没提交的改动/);
    for (const f of ["README.md", "README.en.md", "docs/details.md"]) {
      const versions = readFileSync(join(REPO, f), "utf8").match(/v\d+\.\d+\.\d+/g);
      assert.ok(versions?.length && versions.every((v) => v === NODE.version), `${f} 里的 Node 版本要和 install.mjs 一样`);
    }
    ok("安装：放错地方、有别的东西、node 不对都拒绝；更新时账号不动、旧程序留一份、被占用时不换；换 Node 版本要重新给；ZIP 装的不误报改动");
  } finally { rmSync(outside, { recursive: true, force: true }); }
}

async function verifyTests(ok, tmp) {
  const dir = join(tmp, "verify"), e = fakeEnv(dir), s = createSwitcher(e.deps), file = join(dir, "accounts.json");
  assert.deepEqual(await verifyStore(e.store, e.cipher), { total: 0, usable: 0, all_usable: false, accounts: [] });
  login(e, A, "100000001"); await s.capture({ alias: "甲" });
  login(e, B, "100000002"); await s.capture({ alias: "乙" });
  const before = readFileSync(file, "utf8"), writes = e.reg.writes, good = await verifyStore(e.store, e.cipher);
  assert.deepEqual([good.total, good.usable, good.all_usable], [2, 2, true]);
  const data = await e.store.load();
  data.accounts[1].payload = Buffer.from("ENC1xx").toString("base64");
  await e.store.save(data);
  const bad = await verifyStore(e.store, e.cipher);
  assert.deepEqual([bad.usable, bad.all_usable, bad.accounts.map((a) => a.usable)], [1, false, [true, false]]);
  assert.equal(e.reg.writes, writes, "不碰登录状态");
  assert.ok(!data.accounts.some((a) => JSON.stringify(bad).includes(a.fingerprint.slice(0, 8)) || JSON.stringify(bad).includes(a.payload)));
  writeFileSync(file, before);
  // 解密助手没起来：不是号坏了，不能让人把所有号重新登录一遍
  const down = { ...e.cipher, unprotect: async () => { throw new AccountError("HELPER_FAILED", "没起来"); } };
  await rejects(verifyStore(e.store, down), "HELPER_FAILED");
  await rejects(createSwitcher({ ...e.deps, cipher: down }).switchTo("甲"), "HELPER_FAILED");
  if (process.platform === "win32") { // 真命令行、真 DPAPI：假加密的内容解不开，要报出来，退出码是 1
    const cli = join(REPO, "app", "accounts.mjs");
    assert.throws(() => execFileSync(process.execPath, [cli, "verify", "--store", dir], { stdio: "pipe" }), (x) => x.status === 1 && JSON.parse(x.stdout).usable === 0);
    const noShell = ["--import", 'data:text/javascript,process.env.SystemRoot="C:/no-such-dir"']; // 从这里找 powershell.exe
    assert.throws(() => execFileSync(process.execPath, [...noShell, cli, "verify", "--store", dir], { stdio: "pipe" }), (x) => JSON.parse(x.stdout).error.code === "HELPER_FAILED", "PowerShell 起不来");
    // 别的命令先查执行器任务，也要说得清
    const query = `const { winTasks } = await import(${JSON.stringify(pathToFileURL(join(REPO, "app", "win.mjs")).href)}); await winTasks.query("x").catch((e) => console.log(e.code))`;
    assert.equal(execFileSync(process.execPath, [...noShell, "--input-type=module", "-e", query], { encoding: "utf8" }).trim(), "HELPER_FAILED");
    assert.throws(() => execFileSync(process.execPath, [cli, "verify"], { stdio: "pipe" }), (x) => JSON.parse(x.stdout).error.code === "NOT_INSTALLED");
    assert.equal(readFileSync(file, "utf8"), before);
  }
  ok("verify：解得开、解不开都说清是哪个号，只读，不输出凭证；解密助手没起来时直说，不说成号坏了");
}

async function attachTests(ok, tmp) {
  const calls = [];
  const attach = (...codes) => { calls.length = 0; return attachGame(async (op) => { calls.push(op); const c = codes.length > 1 ? codes.shift() : codes[0]; if (c) throw new ControlError(c, c); }, { waitMs: 1000, pollMs: 1, sleep: async () => {} }); };
  assert.deepEqual([await attach("game_not_running", "game_not_running", "attach_failed", null), calls], [{ attached: true }, Array(4).fill("game.attach")], "窗口还没出来就接着等");
  assert.deepEqual([await attach("unavailable"), await attach("unknown_operation")], [null, null], "BetterGI 没开、官方版、旧版不算出错");
  assert.deepEqual([await attach("stopped_by_user"), calls.length], [{ attached: false, code: "stopped_by_user", message: "stopped_by_user" }, 1], "用户停过的不反复试");
  assert.deepEqual([(await attach("attach_failed")).attached, calls.length], [false, 3]);

  let asked = 0;
  const getBgi = async () => ({ attach: async () => { asked++; return { attached: true }; } });
  assert.equal((await withAttach({ launch: { launched: true } }, getBgi)).bettergi.attached, true);
  for (const r of [{ launch: { launched: false } }, { switched: {} }, { added: false, launch: { launched: true } }, { pending: true }]) assert.equal(await withAttach(r, getBgi), r);
  assert.equal(asked, 1, "没启动游戏、加号取消时不去连");
  // 已经是这个号：游戏开着才去连，没开就没有东西可连，不能白等 45 秒
  const env = fakeEnv(join(tmp, "attach")), cli = (...argv) => run([...argv, "--by-ai"], env.deps);
  login(env, A, "100000001"); await cli("capture", "--alias", "甲");
  const idle = await cli("switch", "甲");
  assert.deepEqual([idle.already_current, await withAttach(idle, getBgi), asked], [true, idle, 1]);
  env.proc.pids = [7];
  assert.equal((await withAttach(await cli("switch", "甲", "--force-close"), getBgi)).bettergi.attached, true);
  const launched = { launch: { launched: true } };
  assert.equal(await withAttach(launched, async () => { throw new Error("没有 BetterGI"); }), launched, "连不上不影响切号结果");
  const recheck = async (attached, ...seen) => {
    let looks = 0;
    const bgi = { attach: async () => ({ attached }), inFront: async () => { looks++; const s = seen.length > 1 ? seen.shift() : seen[0]; if (s === null) throw new Error("没截到"); return s; } };
    return [(await withAttach({ launch: { launched: true, in_front: false } }, async () => bgi, 0)).launch.in_front, looks];
  };
  assert.deepEqual([await recheck(true, null, false, true), await recheck(true, false), await recheck(false, true)], [[true, 3], [false, 4], [false, 0]]);

  if (process.platform === "win32") { // 真管道，名字带后缀，连不到真的 BetterGI
    process.env.BGI_MCP_TEST_PIPE_SUFFIX = `switcher-${process.pid}`;
    const sid = "S-1-5-21-0", seen = [];
    assert.equal(await (await createBetterGi(async () => sid)).attach(), null, "没开");
    const server = createServer((s) => s.once("data", (d) => {
      const { requestId, operation, version } = JSON.parse(d.subarray(5));
      seen.push([version, operation]);
      const reply = Buffer.from(JSON.stringify({ requestId, success: true, data: operation === "frame" ? { foreground: true } : {} })), head = Buffer.alloc(5);
      head.writeUInt32LE(reply.length); head[4] = 1;
      s.end(Buffer.concat([head, reply]));
    }));
    await new Promise((r) => server.listen(controlPipe(sid), r));
    const bgi = await createBetterGi(async () => sid);
    assert.deepEqual([await bgi.attach(), await bgi.inFront(), seen], [{ attached: true }, true, [[2, "game.attach"], [2, "frame"]]]);
    await new Promise((r) => server.close(r));

    const kinds = (main, pids) => bgiHere(async () => main, async () => pids);
    assert.deepEqual([await kinds(true, [7]), await kinds(false, [7]), await kinds(false, [])], [[false], [true, false], []]);
    // 桌面分身里的 BetterGI 用自己的管道名。here：这个桌面上该连哪几份，见 win.mjs 的 bgiHere
    const open = async (child, code) => { // code：不给就是连得上
      const s = createServer((c) => c.once("data", (d) => {
        asks.push(child);
        const reply = Buffer.from(JSON.stringify({ requestId: JSON.parse(d.subarray(5)).requestId, success: !code, errorCode: code, data: {} })), head = Buffer.alloc(5);
        head.writeUInt32LE(reply.length); head[4] = 1;
        c.end(Buffer.concat([head, reply]));
      }));
      await new Promise((r) => s.listen(controlPipe(sid, false, child), r));
      return s;
    };
    const asks = [], main = await open(false, "stopped_by_user"), child = await open(true), at = async (...here) => (await createBetterGi(async () => sid, false, async () => here)).attach();
    assert.deepEqual([(await at(false)).code, await at(true, false), await at()], ["stopped_by_user", { attached: true }, null], "主桌面连主桌面那份；分身里先连分身那份；这个桌面上没开就不连别的桌面的");
    await new Promise((r) => child.close(r));
    assert.deepEqual([(await at(true, false)).code, asks], ["stopped_by_user", [false, true, false]], "远程桌面里开着的是普通那份");
    await new Promise((r) => main.close(r));
    delete process.env.BGI_MCP_TEST_PIPE_SUFFIX;
  }
  ok("连 BetterGI：窗口没出来就等、用户停过就不连、没开就不提；控制口的收发格式对得上");
}

async function jobTests(ok) {
  const queue = new Map();
  let clock = 0, finish;
  const jobs = createJobs({ now: () => clock, most: 3, find: async (id) => { if (!queue.has(id)) throw Object.assign(new Error("没有"), { code: "REQUEST_NOT_FOUND" }); return queue.get(id); } });
  const look = async (id, done) => { const { pending, request, tell_user, result, error } = await jobs.wait(id, 0.01, done); return pending ? [request, tell_user] : error?.code ?? result; };
  jobs.add("a", new Promise((r) => { finish = r; }), "请扫码");
  assert.deepEqual(await look("a"), ["a", "请扫码"]);
  finish("好了");
  assert.deepEqual([await look("a"), await look("a")], ["好了", "REQUEST_NOT_FOUND"]);
  jobs.add("b", Promise.resolve({ pending: true, request: "b", state: "running" }), "请扫码");
  assert.deepEqual(await look("b"), ["b", "请扫码"]);
  queue.set("b", { done: true, result: 1 }).set("c", { done: true, error: { code: "GAME_RUNNING" } });
  assert.deepEqual([await look("b", async (r) => r + 1), await look("c")], [2, "GAME_RUNNING"]);
  for (const id of ["d", "e", "f", "g", "h"]) { jobs.add(id, Promise.resolve(id)); await new Promise((r) => setImmediate(r)); }
  assert.deepEqual([await look("d"), await look("e")], ["REQUEST_NOT_FOUND", "e"], "最多留 3 个，先丢最早的");
  clock = 3_600_001;
  jobs.add("i", Promise.resolve("i")); await new Promise((r) => setImmediate(r));
  assert.deepEqual([await look("h"), await look("i")], ["REQUEST_NOT_FOUND", "i"], "一小时没人取就丢掉");
  ok("没等完的切号、加号：凭 request 接着查，结果只取一次，没人取的不会越积越多");
}

export async function runMcpTests(ok, tmp) {
  await protocolTests(ok);
  await installTests(ok, tmp);
  await verifyTests(ok, tmp);
  await attachTests(ok, tmp);
  await jobTests(ok);
}

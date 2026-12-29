// 账号库的上一份和恢复，由 test.mjs 调用。Linux 也能跑，只有最后的命令行在 Windows 上跑
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GAMES, createSwitcher } from "../app/core.mjs";
import { restoreStore } from "../app/restore.mjs";
import { A, B, B2, adlNow, fakeEnv, login, loginOnly, rejects } from "./test-fake.mjs";

export async function runRestoreTests(ok, tmp) {
  const make = (name) => {
    const dir = join(tmp, name), e = fakeEnv(dir), at = (x) => join(dir, `accounts.json${x}`);
    return { dir, e, s: createSwitcher(e.deps), at, read: (x) => readFileSync(at(x), "utf8"), restore: (o) => restoreStore(e.store, { audit: e.audit, now: e.deps.now, ...o }) };
  };
  const canRestore = async (store, want) => assert.rejects(store.load(), (x) => { assert.deepEqual([x.code, x.details.can_restore], ["STORE_BROKEN", want]); return true; });

  {
    const { e, at, read } = make("bak"), save = (alias) => e.store.save({ accounts: [{ alias }] });
    assert.deepEqual((await e.store.load()).accounts, [], "从没存过是空的");
    await save("一");
    assert.ok(!existsSync(at(".bak")), "第一次存，没有上一份");
    for (const alias of ["二", "三"]) { const before = read(""); await save(alias); assert.equal(read(".bak"), before); }
    writeFileSync(at(""), "{坏");
    const kept = read(".bak");
    await save("四");
    assert.equal(read(".bak"), kept, "坏的不能盖掉上一份");
    rmSync(at(".bak")); mkdirSync(at(".bak")); // 写不了上一份
    await save("五");
    assert.equal((await e.store.load()).accounts[0].alias, "五", "上一份留不成，新的照样存上");
    ok("账号库：每次写之前留一份上一代，坏的不会盖掉它，留不成也不耽误存");
  }

  {
    const { e, s, at, read, restore } = make("restore");
    login(e, A, "100000001"); await s.capture({ alias: "甲" });
    login(e, B, "100000002"); await s.capture({ alias: "乙" });
    await rejects(restore(), "STORE_NOT_BROKEN");
    await s.edit("甲", { alias: "甲2" });
    const bak = read(".bak"), writes = e.reg.writes;
    writeFileSync(at(""), "\0".repeat(200)); // 断电后常见的样子：长度在，内容全是 0
    await canRestore(e.store, true);
    await rejects(s.switchTo("甲"), "STORE_BROKEN");
    await rejects(restore({ guarded: true }), "ACCOUNT_PROTECTED");
    assert.equal(read(".bak"), bak);
    const r = await restore();
    assert.deepEqual([r.restored, r.accounts, r.broken_file], [true, 2, at(".broken")]);
    assert.equal(read(".broken"), "\0".repeat(200), "坏的那份留着");
    assert.deepEqual((await e.store.load()).accounts, JSON.parse(bak).accounts, "账号和上一份一样");
    assert.equal(e.reg.writes, writes, "不碰登录状态");
    await s.switchTo("甲");
    assert.ok(adlNow(e).equals(A), "恢复以后照样能切");
    rmSync(at(""));
    await canRestore(e.store, true); // 文件没了：不能当成空的接着存，上一份会被盖掉
    assert.equal((await restore()).broken_file, undefined);
    writeFileSync(at(""), "x"); writeFileSync(at(".bak"), "y");
    await canRestore(e.store, false);
    await rejects(restore(), "STORE_BROKEN");
    assert.deepEqual([read(""), read(".bak")], ["x", "y"], "上一份也坏了，什么都不动");
    ok("恢复账号库：坏了、没了都能换回上一份，坏的留着；没坏、AI 来做、上一份也坏了都不动");
  }

  {
    const { e, s, at, read, restore } = make("restore-marks");
    login(e, B, "100000002"); await s.capture({ alias: "乙" });
    login(e, A, "100000001"); await s.capture({ alias: "甲" });
    await s.switchTo("乙");
    loginOnly(e, B2); // 游戏自动登录，刷新了乙的登录状态，还没进大世界：UidInfo.txt 仍写着甲
    const old = read(".bak");
    writeFileSync(at(""), old);
    assert.equal((await s.current()).account?.alias, "甲", "照搬上一份就会认错，所以恢复时要改记号");
    writeFileSync(at(""), "坏"); writeFileSync(at(".bak"), old);
    await restore();
    assert.equal((await s.current()).account, undefined, "认不出就说认不出，不会把乙的登录存进甲");
    const { marks, last_switch } = await e.store.load();
    assert.deepEqual([Object.keys(marks), last_switch], [Object.keys(GAMES), {}]);
    ok("恢复账号库以后：没进大世界之前不信旧的 UID 记录，不会把号存混");
  }

  if (process.platform === "win32") {
    const { dir, e, at } = make("restore-cli"), cli = (...args) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, "..", "app", "accounts.mjs"), "restore", "--store", dir, ...args], { encoding: "utf8", stdio: "pipe" }));
    await e.store.save({ accounts: [] }); await e.store.save({ accounts: [] });
    writeFileSync(at(""), "坏");
    assert.throws(() => cli("--by-ai"), (x) => JSON.parse(x.stdout).error.code === "ACCOUNT_PROTECTED");
    assert.equal(cli().restored, true);
    assert.throws(() => cli(), (x) => x.status === 1 && JSON.parse(x.stdout).error.code === "STORE_NOT_BROKEN");
    ok("命令行 restore：能恢复，带 --by-ai 拒绝，没坏就不动");
  }
}

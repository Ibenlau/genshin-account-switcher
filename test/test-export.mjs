// 脱敏清单（export-list）和窗口文案方位的离线测试。由 test.mjs 调用，全用假环境，Linux 也能跑
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../app/accounts.mjs";
import { createSwitcher, sha256 } from "../app/core.mjs";
import { A, B, fakeEnv, login, rejects } from "./test-fake.mjs";

const KEYS = ["game_biz", "game_name", "alias", "uid", "status", "last_switched_at", "days_not_logged_in", "protected"];

export async function runExportTests(ok, tmp) {
  const dir = join(tmp, "export"), file = join(dir, "accounts.json");
  const e = fakeEnv(dir), s = createSwitcher(e.deps);
  const exe = "D:\\Games\\YuanShen.exe";
  e.launcher.files.add(exe);
  await s.profile({ exe });
  login(e, A, "100000001");
  await s.capture({ alias: "甲" });
  login(e, B, "100000002");
  await s.capture({ alias: "乙" });
  await s.edit("乙", { protect: true });
  const data = JSON.parse(readFileSync(file, "utf8"));
  const [a, b] = data.accounts;
  Object.assign(a, { created_at: "2026-01-01T00:00:00Z", last_switched_at: "2026-12-10T12:00:00Z" });
  Object.assign(b, { created_at: "2026-11-01T00:00:00Z", status: "expired", future_secret: "以后新加的字段" });
  data.accounts.push({ ...a, id: "g1", game_biz: "hk4e_global", alias: "丙", uid: undefined, last_switched_at: "2027-01-01T00:00:00Z" });
  await e.store.save(data);

  // 只给账号库：读注册表、解密、探测路径的话会直接报错
  const deps = { store: e.store, now: () => "2026-12-24T11:00:00Z" };
  const before = [readFileSync(file, "utf8"), readdirSync(dir).join()];
  const out = await run(["export-list"], deps);
  assert.deepEqual(out.accounts.map((x) => [x.alias, x.uid, x.status, x.last_switched_at, x.days_not_logged_in]), [
    ["乙", "100000002", "expired", null, 53], // 没切过，从存下来那天算
    ["甲", "100000001", "active", "2026-12-10T12:00:00Z", 13], // 不满一天不算
    ["丙", null, "active", "2027-01-01T00:00:00Z", 0], // 电脑时间往回调过，不给负数
  ]);
  assert.deepEqual(out.accounts.map((x) => x.protected), [true, false, false], "以前存的没有这一项，算没保护");
  assert.deepEqual((await run(["export-list", "--game", "hk4e_global"], deps)).accounts.map((x) => x.alias), ["丙"]);
  await rejects(run(["export-list", "--game", "hk4e_bili"], deps), "INVALID_GAME_BIZ");
  assert.deepEqual([readFileSync(file, "utf8"), readdirSync(dir).join()], before, "只读：账号库没动，也没多出文件");
  ok("export-list：放得最久的在前，天数算得对，能只看一个区服，不写任何文件");

  const leaks = (text) => [a, b].flatMap((x) => [x.payload, x.payload.slice(0, 16), x.fingerprint, x.fingerprint.slice(0, 8), x.id])
    .concat([A, B].flatMap((x) => [x.toString("base64").slice(0, 16), x.toString("hex").slice(0, 16), sha256(x).slice(0, 8)]))
    .concat(["YuanShen", "future_secret", "以后新加的字段", dir, JSON.stringify(dir).slice(1, -1)]).filter((x) => text.includes(x));
  const clean = (text) => {
    assert.deepEqual(leaks(text), []);
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]|\\\\|payload|fingerprint/);
  };
  assert.ok(leaks(before[0]).length > 10, "账号库里确实有这些内容，检查才有意义");
  for (const x of out.accounts) assert.deepEqual(Object.keys(x), KEYS);
  clean(JSON.stringify(out));
  if (process.platform === "win32") { // 真命令行，数据目录是上面的临时目录
    const text = execFileSync(process.execPath, [join(import.meta.dirname, "..", "app", "accounts.mjs"), "export-list", "--store", dir], { encoding: "utf8", env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "claude-desktop" } });
    assert.deepEqual(JSON.parse(text).accounts.map((x) => Object.keys(x)), [KEYS, KEYS, KEYS]);
    clean(text);
  }
  writeFileSync(file, `${a.payload}${a.fingerprint}`); // 账号库坏了：解析错误的原文里会带一段内容
  await assert.rejects(run(["export-list"], deps), (err) => { assert.equal(err.code, "STORE_BROKEN"); clean(JSON.stringify([err.message, err.details])); return true; });
  ok("export-list：只有约定的八个字段，没有密文、指纹、登录字节、路径；账号库坏了时的报错里也没有");

  // “加新号”按钮在账号列表上面，没有账号时的提示要说对位置
  const texts = JSON.parse(readFileSync(join(import.meta.dirname, "..", "app", "panel-lang.json"), "utf8"));
  const xaml = readFileSync(join(import.meta.dirname, "..", "app", "panel.xaml"), "utf8");
  assert.ok(xaml.indexOf('x:Name="AddBtn"') < xaml.indexOf('x:Name="List"'));
  const above = { "zh-Hans": "点上面的“{add}”", en: "Click “{add}” above" };
  assert.deepEqual(Object.keys(texts).sort(), Object.keys(above).sort());
  for (const [lang, want] of Object.entries(above)) assert.ok(texts[lang].empty.includes(want.replace("{add}", texts[lang].add)), lang);
  ok("切号窗口：两种语言都说“加新号”在上面，按钮名字也对得上");
}

// 假的 accounts.mjs，只给切号窗口的测试（test-panel.ps1）用：状态放在旁边的 state.json，不碰注册表和游戏。
// 每次调用把参数记进 calls.log，测试据此核对窗口发出的命令。
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const file = join(here, "state.json");
const s = JSON.parse(readFileSync(file, "utf8"));
const argv = process.argv.slice(2);
appendFileSync(join(here, "calls.log"), `${JSON.stringify(argv)}\n`);

const [cmd, ref] = argv;
const has = (f) => argv.includes(f);
const val = (f) => (has(f) ? argv[argv.indexOf(f) + 1] : undefined);
const biz = val("--game") ?? "hk4e_cn";
const find = (id) => s.accounts.find((a) => a.id === id);
// 整份替换：窗口会同时跑两条命令，不能让另一条读到写了一半的文件
const save = () => { const tmp = `${file}.${process.pid}`; writeFileSync(tmp, JSON.stringify(s)); renameSync(tmp, file); };
const fail = (code, details) => { console.log(JSON.stringify({ error: { code, message: code, details } })); process.exit(1); };
const guard = () => {
  if (["unsaved", "unsure"].includes(s.current) && !has("--discard-unsaved")) fail("UNSAVED_LOGIN", { unsure: s.current === "unsure" });
  if ((s.running || s.other) && !has("--force-close")) fail("GAME_RUNNING");
  s.other = null; // 两个区服只开一个
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let out;
if (cmd === "overview") {
  if (s.storeBroken) fail("STORE_BROKEN", { can_restore: true });
  const a = find(s.current);
  const current = a ? { state: s.entered === false ? "not_entered" : "matched", [s.entered === false ? "expected" : "account"]: a } : { state: s.current ?? "empty" };
  out = { current: { ...current, is_game_running: s.running, other_running: s.other ? [s.other] : [] }, accounts: s.accounts.filter((x) => x.game_biz === biz) };
} else if (cmd === "switch") {
  guard();
  if (find(ref).broken) fail("CREDENTIAL_DECRYPT_FAILED");
  Object.assign(s, { current: ref, running: !s.noLaunch, entered: false });
  save();
  out = { switched: find(ref), launch: s.noLaunch ? { launched: false, error: { code: "LAUNCH_CANCELLED" } } : { launched: true, ...(s.uacStale && { uac_free_stale: true }) } };
} else if (cmd === "add") {
  guard();
  for (const stage of ["launching", ...(biz === "hk4e_global" ? ["waitingKeep", "waitingOther"] : ["waiting"])]) process.stderr.write(`progress:${stage}\n`);
  while (!existsSync(join(here, "entered"))) await sleep(50); // 测试放这个文件，代表用户登录进了游戏
  if (s.wrongUid) fail("UID_MISMATCH", { logged_in_uid: s.wrongUid });
  const a = find(val("--update")) ?? { id: "new", alias: val("--alias"), uid: "100000009", game_biz: biz, status: "active" };
  if (!find(a.id)) s.accounts.push(a);
  Object.assign(s, { current: a.id, running: true, entered: true });
  save();
  out = { added: true, account: a };
} else if (cmd === "capture") {
  const a = { id: "saved", alias: val("--alias"), uid: "100000008", game_biz: biz, status: "active" };
  s.accounts.push(a);
  s.current = a.id;
  save();
  out = { action: "created", account: a, warnings: [] };
} else if (cmd === "edit") {
  if (has("--lab") && find(ref).protected) fail("ACCOUNT_PROTECTED");
  if (has("--alias")) find(ref).alias = val("--alias");
  if (has("--protect") || has("--unprotect")) find(ref).protected = has("--protect");
  save();
  out = find(ref);
} else if (cmd === "remove") {
  s.accounts = s.accounts.filter((a) => a.id !== ref);
  save();
  out = { removed: { id: ref } };
} else if (cmd === "unsaved") {
  out = { unsaved: s.found ?? [] };
} else if (cmd === "save-unsaved") {
  const saved = argv.slice(1).filter(() => !s.foundGone).map((p) => { const [game_biz, uid] = p.split(":"); return { id: p, alias: uid, uid, game_biz, status: "active" }; });
  s.accounts.push(...saved);
  save();
  out = { saved, skipped: [] };
} else if (cmd === "restore") {
  s.storeBroken = false;
  save();
  out = { restored: true };
} else if (cmd === "attach") {
  out = { bettergi: s.attach ?? null }; // 默认当作 BetterGI 没开
} else if (cmd === "uac-free") {
  if (ref === "plan") out = s.badArgs ? { games: [], skipped: [{ game_biz: "hk4e_cn", launch_args: "-logFile x" }] } : { games: [{ biz: "hk4e_cn", exe: "D:\\Games\\Genshin Impact\\Genshin Impact Game\\YuanShen.exe", args: "-popupwindow -screen-width 1920" }, { biz: "hk4e_global", exe: "D:\\Games\\GenshinImpact.exe", args: "" }], skipped: [] };
  else {
    if (ref === "on" && s.denyUac) fail("UAC_CANCELLED");
    if (ref !== "status") { s.uac = ref === "on"; save(); }
    out = { enabled: Boolean(s.uac), games: s.uac ? { hk4e_cn: { exe_path: "D:\\Games\\YuanShen.exe", tasks_present: true, ...(s.uacOld && { outdated: true }) } } : {} };
  }
}
console.log(JSON.stringify(out, null, 2));

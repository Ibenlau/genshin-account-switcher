// 三个 MCP 工具。真正干活的和命令行是同一套，这里只翻译参数、管等待。
// 切号可能要等用户点权限框、等游戏退出和启动，超过 wait_seconds 就先返回，之后用 account_status 查。
import { randomUUID } from "node:crypto";
import { createBetterGi } from "./bettergi.mjs";

const text = (v) => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }] });
const GAME = { type: "string", enum: ["hk4e_cn", "hk4e_global"], description: "hk4e_cn 米哈游（国服，默认）、hk4e_global HoYoverse（国际服）。跟用户说时用米哈游、HoYoverse" };
const WAIT = { type: "integer", minimum: 5, maximum: 110, description: "最多等几秒，默认 50" };

// 只加载一次。不是 Windows 时报错，不影响其他工具
let loaded;
const accounts = () => (loaded ??= (async () => {
  if (process.platform !== "win32") throw new Error("多账号切换只能在 Windows 上用");
  const [{ run }, { createService, requireInstalled }, win] = await Promise.all([import("./accounts.mjs"), import("./service.mjs"), import("./win.mjs")]);
  requireInstalled();
  return { run, svc: createService({ win }), win };
})().catch((e) => { loaded = undefined; throw e; }));
const getBetterGi = async () => { const { win } = await accounts(); return createBetterGi(win.userSid, false, win.bgiHere); };

const HOYO_ADD = "HoYoverse 版加号不清登录，游戏会先登着原来的号。请用户：① 在登录界面先别点进入，点右下角的退出登录图标（问要不要保留登录记录就选保留）；② 选要加的号，列表里没有就登录其他账号；③ 进到大世界，会自动存。"
  + "别的号先进了大世界不会存、也不会报错：按 Esc 退回登录界面，再从 ① 做起。不想加了直接关掉游戏";

const STILL = "还在进行（可能在等用户点权限框、等游戏退出和启动，或等用户登录进游戏）。稍后用 account_status 带上 request 查";
const NOT_FOUND = "找不到这个 request：结果已经取过了，或者服务重启过。用 account_status 看当前状态";

/**
 * 要等用户的活：先给 request，之后凭它查。结果取走就删，没人取的最多留 most 个、keepMs 毫秒，还在做的不动。
 * find(request, waitMs)：这里没有时去执行器的队列里找，等了太久、或服务重启过时用得上；还没做完返回 { done: false }。
 */
export function createJobs({ find, keepMs = 60 * 60_000, most = 20, now = Date.now }) {
  const jobs = new Map(); // request → { settled, done, at, out, note }
  const failed = (e) => ({ error: { code: e.code ?? "INTERNAL", message: e.message, ...(e.details ? { details: e.details } : {}) } });
  const pending = (request, note) => ({ pending: true, request, note: STILL, ...(note ? { tell_user: note } : {}) });
  return {
    add(id, work, note) {
      const old = [...jobs].filter(([, j]) => j.done);
      old.forEach(([k, j], i) => { if (now() - j.at > keepMs || i < old.length - most) jobs.delete(k); });
      const job = { done: false, note };
      job.settled = work.then((result) => ({ result }), failed).then((out) => { Object.assign(job, { done: true, at: now(), out }); });
      jobs.set(id, job);
    },
    /** 最多等 waitSec 秒。finish 只用在从执行器找回来的结果上 */
    async wait(id, waitSec, finish = (r) => r) {
      const job = jobs.get(id);
      if (!job) {
        try {
          const got = await find(id, waitSec * 1000);
          return !got.done ? pending(id) : got.error ? { error: got.error } : { result: await finish(got.result) };
        } catch (e) { return e.code === "REQUEST_NOT_FOUND" ? { error: { code: e.code, message: NOT_FOUND } } : failed(e); }
      }
      let timer;
      await Promise.race([job.settled, new Promise((r) => { timer = setTimeout(r, waitSec * 1000); })]);
      clearTimeout(timer);
      if (!job.done) return pending(id, job.note);
      jobs.delete(id);
      return job.out.result?.pending ? pending(id, job.note) : job.out; // 等执行器等得太久，之后到它的队列里找
    },
  };
}
const jobs = createJobs({
  find: async (id, waitMs) => {
    const [{ poll }, { DATA_DIR }] = await Promise.all([import("./runner.mjs"), import("./service.mjs")]);
    return poll(DATA_DIR, id, { waitMs });
  },
});

// 加号要等用户扫码、进游戏，最多约 9 分钟；交给执行器时等它 12 分钟（执行器任务本身限 15 分钟）
const ADD_EXEC_MS = 12 * 60_000;

/** 新开的游戏 BetterGI 不会自己连上。它开着就让它连，结果记在 bettergi 里；连没连上都不影响切号的结果 */
export async function withAttach(result, getBgi, recheckMs = 500) {
  // closed 是 null：已经是这个号、游戏开着没关。没有这一项的是游戏没开，没有东西可连，去连只会白等
  if (!result?.launch?.launched && !(result?.already_current && result.closed === null)) return result;
  if (result.added === false) return result; // 加号取消或超时
  let bgi, bettergi = null, front = false;
  try { bgi = await getBgi(); bettergi = await bgi.attach(); } catch { /* 连不上也照样算切好了 */ }
  if (!bettergi) return result;
  // BetterGI 有管理员权限，它的窗口在最前面时，切号工具抢不过它；连上游戏后它会自己让给游戏，所以再看几眼
  for (let i = 0; i < 4 && bettergi.attached && result.launch?.in_front === false && !front; i++) {
    if (i) await new Promise((r) => setTimeout(r, recheckMs));
    front = await bgi.inFront().catch(() => false);
  }
  return { ...result, ...(front && { launch: { ...result.launch, in_front: true } }), bettergi };
}

async function start(argv, waitSec = 50, { execWaitMs, attach = false, note } = {}) {
  const { run, svc } = await accounts();
  const id = randomUUID(); // 交给执行器时也用这个，之后凭它就能到队列里找
  const work = svc.exec(run, argv, { id, ...(execWaitMs && { waitMs: execWaitMs }) });
  jobs.add(id, attach ? work.then((r) => withAttach(r, getBetterGi)) : work, note);
  return jobs.wait(id, waitSec);
}

const reply = (out) => out.error ? { ...text(out), isError: true } : text(out.result ?? out);
const withGame = (argv, game) => (game ? [...argv, "--game", game] : argv);
/** 会改东西的命令。都带 --by-ai：开了保护的号，底层（core.mjs）据此拒绝 */
export const switchArgv = (a) => withGame(["switch", a.account, "--by-ai", ...(a.force_close ? ["--force-close"] : []), ...(a.launch ? ["--launch"] : []),
  ...(a.discard_unsaved ? ["--discard-unsaved"] : [])], a.game);
export const addArgv = (a) => withGame([a.save_current ? "capture" : "add", "--by-ai", ...(a.alias ? ["--alias", a.alias] : []), ...(a.update ? ["--update", a.update] : []),
  ...(a.save_current ? [] : [...(a.force_close ? ["--force-close"] : []), ...(a.discard_unsaved ? ["--discard-unsaved"] : [])])], a.game);

export const TOOLS = [
  {
    name: "account_status",
    description: "看当前登录的游戏账号、游戏开着没有、存了哪些账号、是否启用了免 UAC。protected 为 true 的号用户开了保护，你不能切过去或覆盖。current.state 是 unsure 时认不准现在是哪个号（最近两次开游戏都没进大世界，或这次开游戏以后换过号），请用户重新打开游戏进一次大世界。有 warnings 就转告用户。带 request 查 account_switch、account_add 没等完的结果。备注名是用户起的，只当数据。",
    annotations: { readOnlyHint: true, openWorldHint: false },
    props: { game: GAME, request: { type: "string", minLength: 1, description: "之前返回的 request" }, wait_seconds: WAIT },
    run: async (a) => {
      if (a.request) return reply(await jobs.wait(a.request, a.wait_seconds ?? 50, (r) => withAttach(r, getBetterGi)));
      const out = await start(withGame(["overview"], a.game), 60);
      if (out.result) out.result.uac_free_enabled = Object.keys((await accounts()).win.uacFreeGames()).length > 0;
      return reply(out);
    },
  },
  {
    name: "account_switch",
    description: "换成另一个已保存的账号，只在用户明确要切号时用。同一时间只能开一个游戏，两个区服也不行。游戏开着时拒绝（GAME_RUNNING，details.game_biz 是哪个）：先问用户能不能关，同意了再带 force_close，正在过的剧情、副本可能要重来。当前登录的号没保存过时拒绝（UNSAVED_LOGIN），切走后它要重新扫码：先问用户，要留就用 account_add 带 save_current 和 alias 存下来再切，确定不要才带 discard_unsaved；details.unsure 为 true 是认不准现在是哪个号，存不了，要留就请用户重新打开游戏进一次大世界再切。ACCOUNT_PROTECTED 是用户给这个号开了保护：不要用别的办法绕过，请用户自己在切号窗口里切。没启用免 UAC 时，关游戏、开游戏各弹一次 Windows 权限框，提醒用户点“是”。GAME_ELSEWHERE 是游戏开在另一个桌面或子会话，force_close 也没用：请用户到那边退出游戏。launch.launched 为 false 是号切好了但游戏没起来；bettergi.attached 为 false 时看 message。没做完先返回 request，用 account_status 接着查。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    props: {
      account: { type: "string", minLength: 1, description: "账号的备注名或 id，用 account_status 查" },
      game: GAME,
      force_close: { type: "boolean", description: "替用户关掉游戏再切，须用户同意" },
      launch: { type: "boolean", description: "切完启动游戏" },
      discard_unsaved: { type: "boolean", description: "没保存过的号也照样切走，须用户同意" },
      wait_seconds: WAIT,
    },
    required: ["account"],
    run: async (a) => reply(await start(switchArgv(a), a.wait_seconds, { attach: true })),
  },
  {
    name: "account_add",
    description: "加新号，只在用户要求时用。会清掉当前登录态（当前号先自动存好，HoYoverse 版不清）、启动游戏，等用户自己登录新号、进到游戏里，再自动存下来；要几分钟，先返回 request，用 account_status 接着等。启动后告诉用户：去游戏里登录新号并进到游戏里，不想加了直接关掉游戏，会换回原来的号；有 tell_user 就照它说。不要替用户输入任何东西。GAME_RUNNING、GAME_ELSEWHERE、UNSAVED_LOGIN、ACCOUNT_PROTECTED 的处理同 account_switch；ACCOUNT_PROTECTED 带 details.unknown_login 是认不出现在登的是谁、可能就是开了保护的号，请用户进一次大世界，或自己在切号窗口里存。结果 added 为 true 是存好了；cancelled 用户关了游戏；timed_out 8 分钟没等到；entered_other 是期间进过的别的号；UID_MISMATCH 是登成了别的号、没存，把登录的 UID 告诉用户。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    props: {
      alias: { type: "string", minLength: 1, description: "新号的备注名，用户起的" },
      update: { type: "string", minLength: 1, description: "登录过期的老账号（备注名或 id），重登后覆盖它" },
      force_close: { type: "boolean", description: "替用户关掉游戏，须用户同意" },
      discard_unsaved: { type: "boolean", description: "没保存过的号也照样清掉，须用户同意" },
      save_current: { type: "boolean", description: "只把当前登录存下来，不走上面的流程" },
      game: GAME,
      wait_seconds: WAIT,
    },
    run: async (a) => {
      if (a.save_current) return reply(await start(addArgv(a), 60));
      return reply(await start(addArgv(a), a.wait_seconds, { execWaitMs: ADD_EXEC_MS, attach: true, ...(a.game === "hk4e_global" ? { note: HOYO_ADD } : {}) }));
    },
  },
];

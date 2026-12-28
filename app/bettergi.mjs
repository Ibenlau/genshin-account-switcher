// 游戏是切号器新开的，BetterGI 不会自己发现。它开着就叫它连上；没开、是官方版或旧版时什么也不做，不影响切号。
// 走 BetterGI-MCP 的控制口：当前用户的命名管道，普通权限就能连。
// 帧格式：4 字节小端长度 + 1 字节类型（1 为 JSON）+ 内容。协议以 BetterGI-MCP 的 server/control.mjs 为准，那边升了 VERSION，这里跟着改。
import { randomUUID } from "node:crypto";
import { connect } from "node:net";

const VERSION = 2;
/** 和 BetterGI 那边一样。不放宽：图转成 Base64 后就是答复的大头，AI 客户端也只收 1 MB 以内的工具结果，再大反而整个看不到 */
const MAX_PAYLOAD = 1 << 20;
const HEAD = 5;

/** 管道不存在时为 "unavailable"；其余为 BetterGI 返回的错误码或 "timeout"、"denied"、"protocol"。 */
export class ControlError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** 只给自动测试用：设了 BGI_MCP_TEST_PIPE_SUFFIX，管道名后面加上它，几份测试同时跑也不会连到别人的假控制口，更连不到真的 BetterGI */
const testSuffix = () => (process.env.BGI_MCP_TEST_PIPE_SUFFIX ? `.${process.env.BGI_MCP_TEST_PIPE_SUFFIX}` : "");

/** child：桌面分身里那份 BetterGI 的 */
export const controlPipe = (sid, lab, child = false) => `\\\\.\\pipe\\BetterGI${lab ? ".Lab" : ""}.v2.user-${sid}.control${child ? ".child" : ""}${testSuffix()}`;

function once(pipe, operation, data, timeout, signal) {
  return new Promise((ok, fail) => {
    if (signal?.aborted) return fail(new ControlError("aborted", "操作已取消"));
    const requestId = randomUUID();
    const socket = connect(pipe);
    const chunks = [];
    let got = 0, total = 0; // total：收到头部才知道一共有多少
    const end = (error, value) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); socket.destroy(); error ? fail(error) : ok(value); };
    const timer = setTimeout(() => end(new ControlError("timeout", `BetterGI 在 ${timeout / 1000} 秒内没有答复，操作结果未知`)), timeout);
    const abort = () => end(new ControlError("aborted", "操作已取消")); // 断开后 BetterGI 会立即停下动作并抬键
    signal?.addEventListener("abort", abort);
    socket.once("connect", () => {
      const payload = Buffer.from(JSON.stringify({ version: VERSION, requestId, operation, ...(data && { data }) }));
      const head = Buffer.alloc(HEAD);
      head.writeUInt32LE(payload.length);
      head[4] = 1;
      socket.write(Buffer.concat([head, payload]));
    });
    // 一张图会分成好多段来，收齐了才拼，只拼一次
    socket.on("data", (chunk) => {
      chunks.push(chunk);
      got += chunk.length;
      if (!total && got >= HEAD) {
        const head = Buffer.concat(chunks, HEAD), length = head.readUInt32LE();
        if (length > MAX_PAYLOAD || head[4] !== 1) return end(new ControlError("protocol", "控制口答复格式不正确"));
        total = HEAD + length;
      }
      if (!total || got < total) return;
      let reply;
      try { reply = JSON.parse(Buffer.concat(chunks, total).toString("utf8", HEAD)); } catch { return end(new ControlError("protocol", "控制口答复不是有效的 JSON")); }
      if (reply.requestId !== requestId) return end(new ControlError("protocol", "控制口答复与请求不匹配"));
      if (reply.success !== true) return end(new ControlError(reply.errorCode || "failed", reply.errorMessage || "BetterGI 拒绝了请求"));
      end(null, reply.data ?? {});
    });
    socket.once("error", (e) => end(
      e.code === "ENOENT" ? new ControlError("unavailable", "没有找到 BetterGI 控制口")
        : e.code === "EBUSY" ? new ControlError("busy_pipe", "BetterGI 控制口正忙")
          : e.code === "EACCES" || e.code === "EPERM" ? new ControlError("denied", "Windows 拒绝连接 BetterGI 控制口")
            : new ControlError("protocol", `控制口连接中断（${e.code}）`)));
    socket.once("close", () => end(new ControlError("protocol", "控制口没有答复就断开了")));
  });
}

/** 发送一个请求。只在请求还没送出时重试（管道正忙），不会重复执行操作。 */
export async function controlRequest(pipe, operation, data, timeout = 5000, signal = undefined) {
  for (let attempt = 0; ; attempt++) {
    try { return await once(pipe, operation, data, timeout, signal); }
    catch (e) {
      if (e.code !== "busy_pipe" || attempt >= 10) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// 游戏窗口要过几秒到十几秒才出来；刚出来时大小还在变，也可能一次没连上
const RETRY = { game_not_running: Infinity, attach_failed: 3 };

/**
 * request(operation, data, timeout) 向 BetterGI 的控制口发请求。
 * 返回 {attached:true}；{attached:false, code, message} 是没连上和原因；BetterGI 没开、是官方版或旧版时返回 null，不用告诉用户。
 */
export async function attachGame(request, { waitMs = 45000, pollMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const deadline = Date.now() + waitMs, seen = {};
  for (;;) {
    try {
      await request("game.attach", undefined, 30000);
      return { attached: true };
    } catch (e) {
      const code = e instanceof ControlError ? e.code : "failed";
      if (code === "unavailable" || code === "unknown_operation") return null;
      seen[code] = (seen[code] ?? 0) + 1;
      if (!(seen[code] < RETRY[code]) || Date.now() + pollMs > deadline) return { attached: false, code, message: e.message };
    }
    await sleep(pollMs);
  }
}

/** here：这个桌面上该连哪几份，按顺序试（win.mjs 的 bgiHere）。attach：结果见 attachGame。inFront：游戏现在是不是在最前面 */
export async function createBetterGi(userSid, lab = false, here = async () => [false]) {
  const [sid, kinds] = [await userSid(), await here()];
  const ask = async (operation, data, timeout) => {
    for (const child of kinds) {
      try { return await controlRequest(controlPipe(sid, lab, child), operation, data, timeout); } catch (e) { if (e.code !== "unavailable") throw e; }
    }
    throw new ControlError("unavailable", "没有找到 BetterGI 控制口");
  };
  return { attach: () => attachGame(ask), inFront: async () => (await ask("frame", { grid: false, maxWidth: 320 }, 10000)).foreground };
}

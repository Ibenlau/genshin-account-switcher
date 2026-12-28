export class AccountError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}

// 开了保护的号：AI（MCP 工具带 --by-ai）和 --lab 不能切过去、覆盖、修改或删除，只有用户自己能动
export const accountProtected = (a) => new AccountError("ACCOUNT_PROTECTED",
  `“${a.alias}”已开启保护，禁止 AI 或测试模式自动切换、修改，请由用户在切号窗口手动操作`, { id: a.id, alias: a.alias });
// 分不清登录的是不是开了保护的号，不能一口咬定就是，也不说是哪几个号开了保护。noUid：其中有没记 UID 的，这时候进多少次大世界都分不清
export const maybeProtected = (noUid) => new AccountError("ACCOUNT_PROTECTED", noUid
  ? "这个区服有开了保护、但没记下 UID 的号，分不清登录的是不是它，所以 AI 或测试模式不能在这里存号，什么也没改；"
    + "请用户在切号窗口里点那个号的“⋯”→“重新登录”，进一次大世界，记下 UID 再来；或者用户自己在窗口里加号、存号"
  : "认不出现在登录的是哪个号，而这个区服有开了保护的号，可能就是它，所以 AI 或测试模式不能存，什么也没改；"
    + "先在游戏里进一次大世界，认得出来了再存；还是不行，就请用户自己在切号窗口里存", { unknown_login: true, protected_without_uid: noUid });

// HoYoverse 版的登录记录在游戏目录的 HoYoPass 文件夹里。装在 Program Files 这类目录时，不管关没关游戏，普通权限都写不进去。
// 不能教用户用管理员身份跑这些工具，或放开整个游戏目录的权限：那样普通程序就能借它们拿到管理员权限
const SYSTEM_DIR = /[\\/](Program Files( \(x86\))?|Windows|WindowsApps)[\\/]/i;
export const loginFilesDenied = (dir) => {
  const system = SYSTEM_DIR.test(dir);
  return new AccountError("LOGIN_FILES_DENIED", (system
    ? "写不了游戏目录里的登录记录（HoYoPass 文件夹）：游戏装在受系统保护的目录（如 C:\\Program Files），普通权限的程序改不了里面的文件。"
      + "关掉游戏和 HoYoPlay，把整个游戏文件夹挪到普通目录（如 D:\\Games），在 HoYoPlay 里重新定位游戏，再打开一次游戏，然后重试。"
    : "读写不了游戏目录里的登录记录（HoYoPass 文件夹）：多半是游戏或 HoYoPlay 还占着它，先把两个都关掉再试；"
      + "还不行，就看看游戏是不是装在普通权限改不了的目录，是的话挪到普通目录（如 D:\\Games）。")
    + "不要用管理员身份运行切号工具或 AI 客户端，也不要放开整个游戏目录的权限", { system_dir: system });
};

// 认不准现在是哪个号的两种原因，见 uid.mjs。不分开说：做法一样
const UNSURE = "最近两次开游戏都没进大世界，或者这次开游戏以后换过号，认不准现在是哪个号";
export const uidUnsure = () => new AccountError("UID_UNSURE", `${UNSURE}，没有存；关掉游戏，重新打开并进到大世界，再存一次`);
// 当前登录的号没存过，先问用户。why：继续的话它会怎样。unsure：认不准是哪个号，这时候存也会被拒，要先重开游戏；
// 也写进 details，切号窗口据此不给“先存下来”
export const unsavedLogin = (why, unsure, details) => new AccountError("UNSAVED_LOGIN", unsure
  ? `${UNSURE}，${why}要留就关掉游戏，重新打开并进到大世界，认出来以后再来一次；确定不要它再加 --discard-unsaved`
  : `当前登录的号还没保存过（多半是在游戏里新登的号），${why}要留就先存下来（capture）；确定不要它再加 --discard-unsaved`, { ...details, unsure });

// 免 UAC 的离线测试，由 test.mjs 调用。开头两段 Linux 也能跑，其余只在 Windows 上跑：
// 不提权，计划任务命令是假的，文件夹建在临时目录里，不碰真的 %ProgramData%
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GAMES } from "../app/core.mjs";
import { SAFE_ARGS, createService } from "../app/service.mjs";
import { fileStore } from "../app/store.mjs";
import { checkArgv } from "../app/runner.mjs";
import { rejects } from "./test-fake.mjs";
import { waitTaskClosed, winLauncher } from "../app/win.mjs";

const read = (name) => readFileSync(join(import.meta.dirname, "..", "app", name), "utf8").replaceAll("\r\n", "\n");
const accountsScript = read("win-accounts.ps1"), uacFree = read("uac-free.ps1");
const swap = (text, from, to) => { assert.equal(text.split(from).length, 2, from); return text.replace(from, () => to); };
const pack = (games) => Buffer.from(JSON.stringify(games)).toString("base64");
// 跑一个脚本，返回 {code, out}。各段同时跑，所以都不能用会卡住的 execFileSync
const ps = (args, input = "") => new Promise((resolve) => {
  execFile("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ...args], { windowsHide: true, timeout: 60_000 }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })).stdin.end(input);
});

// 登记哪些游戏：启动参数不收的那个区服跳过，一个都不剩时说清是参数的问题
async function planTests(ok, tmp) {
  const inScript = uacFree.match(/^\$SafeArgs = '(.+)\\z'$/m)[1];
  assert.equal(`${inScript}$`, SAFE_ARGS.source, "service.mjs 和 uac-free.ps1 的白名单要一样");
  for (const a of ["", "-popupwindow", "-screen-width 1920 -screen-height 1080 -screen-fullscreen 0", " -Window-Mode exclusive  -monitor 2 "]) assert.ok(SAFE_ARGS.test(a), a);
  for (const a of ["-logFile C:\\x.txt", "-popupwindow -logFile x", "-popupwindow\n-logFile x", "-popupwindowx", '-screen-width 1920"', "x", "/c calc"]) assert.ok(!SAFE_ARGS.test(a), a);

  const store = fileStore(join(tmp, "uac-plan")), sent = [];
  let code = 0;
  const win = {
    winLauncher: { detect: async (g) => [`D:\\Games\\${g.exe}`], exists: async () => true },
    winTasks: { uacFree: async (mode, games) => { sent.push(games); return { cancelled: false, code }; } },
    uacFreeGames: () => ({}),
  };
  const svc = createService({ win, dir: join(tmp, "uac-plan"), env: {} });
  const setArgs = async (cn, gl) => store.save({ ...(await store.load()), profiles: { hk4e_cn: { launch_args: cn }, hk4e_global: { launch_args: gl } } });
  await setArgs("-logFile x", "-popupwindow");
  assert.equal((await svc.uacFreePlan()).skipped[0].launch_args, "-logFile x");
  await svc.uacFree("on");
  assert.deepEqual(sent.pop(), [{ biz: "hk4e_global", exe: "D:\\Games\\GenshinImpact.exe", args: "-popupwindow" }]);
  await setArgs("-logFile x", "-logFile y");
  await rejects(svc.uacFree("on"), "UAC_FREE_ARGS");
  await setArgs("", "");
  win.uacFreeGames = () => ({ hk4e_cn: { exe: "a", args: "", signer: "x", version: 2 }, hk4e_global: { exe: "b", args: "", signer: "x" } });
  win.winTasks.query = async () => ({ exists: true });
  const { games } = await svc.uacFree("status");
  assert.deepEqual([games.hk4e_cn.outdated, games.hk4e_global.outdated], [undefined, true], "旧版装的要说出来，不然关游戏一直弹框");
  code = 6;
  await assert.rejects(svc.uacFree("on"), /不是这里建的/);
  await assert.rejects(svc.uacFree("off"), /不是这里建的/);
  for (const argv of [Array(33).fill("list"), ["switch", "x".repeat(1025)], ["edit", "a\nb"], ["edit", "a\0b"]]) assert.throws(() => checkArgv(argv), { code: "BAD_ARGS" });
  checkArgv(["profile", "--exe", "D:\\原神\\YuanShen.exe", "--args", "-popupwindow -monitor 1"]);

  // 等关游戏的任务：第 gone 秒游戏退出，第 done 秒任务写下结果
  const wait = async (gone, done, method = "graceful") => {
    let t = 0;
    const r = await waitTaskClosed(async () => t < gone, () => (t >= done ? { method } : null), async (ms) => { t += ms / 1000; });
    return [r.closed, r.method, Math.round(t)];
  };
  assert.deepEqual(await Promise.all([wait(3, 3), wait(3, 4), wait(3, 99), wait(99, 2, "none"), wait(99, 99)]),
    [[true, "graceful", 3], [true, "graceful", 4], [true, "unknown", 6], [false, "none", 2], [false, undefined, 40]], "任务说没关成就马上换办法，不等满 40 秒");
  ok("免 UAC 关游戏：游戏退了就继续，任务没关成马上改用权限弹窗，不干等");

  // 任务先跑的那个 .cmd：在 PowerShell 起来之前把用户能改的环境变量摆正。只核对写法，不真的设那些变量
  const lines = uacFree.split("$Launcher = @'\n")[1].split("\n'@\n")[0].split("\n");
  assert.match(lines.at(-1), /^"\{system\}\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile .*-Action %1 -Game %2$/, "最后一行才启动 PowerShell");
  assert.equal(lines[1], 'set "COR_ENABLE_PROFILING=0"', "要写成 0：留空等于没设");
  const cleared = lines[2].match(/^for %%v in \((.+)\) do set "%%v="$/)[1].split(" ");
  for (const name of ["COR_PROFILER", "COR_PROFILER_PATH", "COR_PROFILER_PATH_32", "COR_PROFILER_PATH_64", "COMPLUS_ApplicationMigrationRuntimeActivationConfigPath", "DEVPATH"]) assert.ok(cleared.includes(name), name);
  for (const name of ["SystemRoot", "windir", "ComSpec", "PATH", "PATHEXT", "PSModulePath"]) assert.ok(lines.some((l) => l.startsWith(`set "${name}=`)), name);
  assert.doesNotMatch(lines.join("\n").replaceAll("%%v", ""), /for \/f|%(?!~dp0|[12]\b)/i, "不另开 cmd，也不展开别的变量");
  assert.match(uacFree, /cmd\.exe" \/d \/c "/, "/d 不能少：不然会先跑用户注册表里的 AutoRun");
  assert.doesNotMatch(uacFree.replace(/^\s*#.*$/gm, ""), /Start-Process|UseShellExecute = \$true/, "经过外壳启动会去查用户注册表里的打开方式");
  ok("免 UAC 登记：启动参数只收窗口和显示器这几个，别的跳过并说明");
}

// 把“官方游戏”换成微软签名的 cmd.exe，没装游戏的电脑上也能跑；other 是同一个文件，要求的公司不同
const withCmd = () => swap(uacFree, "@{ hk4e_cn = 'YuanShen', 'miHoYo Co.,Ltd.'; hk4e_global = 'GenshinImpact', 'COGNOSPHERE PTE. LTD.' }",
  "@{ a = 'bgi_mcp_test_game', 'Microsoft Corporation'; b = 'bgi_mcp_test_game', 'Microsoft Corporation'; unsigned = 'bgi_mcp_unsigned', 'Microsoft Corporation'; other = 'bgi_mcp_test_game', 'miHoYo Co.,Ltd.' }");
const copyCmd = (to) => { copyFileSync(join(process.env.SystemRoot, "System32", "cmd.exe"), to); return to; };

// Check 只检查，不要管理员，什么都不改
async function checkTests(ok, tmp) {
  const dir = join(tmp, "uac-check"), official = join(import.meta.dirname, "..", "app", "uac-free.ps1"), mine = join(dir, "uac-free.ps1");
  mkdirSync(dir);
  writeFileSync(mine, withCmd());
  const game = copyCmd(join(dir, "bgi_mcp_test_game.exe")), renamed = copyCmd(join(dir, "YuanShen.exe")), unsigned = join(dir, "bgi_mcp_unsigned.exe");
  symlinkSync(dir, `${dir}-link`, "junction");
  writeFileSync(unsigned, "x");
  const check = async (script, ...games) => (await ps([script, "-Mode", "Check", "-Games", pack(games)])).code;
  // 本机装了哪个区服，就拿真的游戏本体试：只读，不启动
  const installed = [];
  for (const biz of ["hk4e_cn", "hk4e_global"]) for (const exe of (await winLauncher.detect(GAMES[biz])).slice(0, 1)) if (await winLauncher.exists(exe)) installed.push({ biz, exe, args: "-popupwindow" });
  assert.deepEqual(await Promise.all([
    check(mine, { biz: "a", exe: game, args: "" }, { biz: "b", exe: game, args: "-monitor 1" }),
    check(mine, { biz: "other", exe: game }),
    check(mine, { biz: "unsigned", exe: unsigned }),
    check(mine, { biz: "a", exe: renamed }),
    check(mine, { biz: "a", exe: game, args: "-logFile x" }),
    check(official, { biz: "hk4e_cn", exe: renamed }),
    check(official, { biz: "a", exe: game }),
    installed.length ? check(official, ...installed) : 0,
    check(mine, { biz: "a", exe: join(`${dir}-link`, "bgi_mcp_test_game.exe") }),
    check(mine, { biz: "a", exe: "\\\\127.0.0.1\\x\\bgi_mcp_test_game.exe" }),
    check(mine, { biz: "a", exe: `${game}:x` }),
  ]), [0, 4, 4, 4, 4, 4, 4, 0, 7, 7, 7]);
  ok(`免 UAC 的输入检查：路径里有链接的、网络位置都不收；只收官方签名的游戏，别的公司签名的、改了名的、没签名的、参数不收的都拒绝（真游戏试了 ${installed.length} 个）`);
}

// 同样的传法，去掉提权（不弹权限框），并多放行一个只检查的 Check：脚本完整到达、参数和退出码都对
async function sendTests(ok, tmp) {
  assert.equal(accountsScript.split("$si.Verb = 'runas'").length, 2);
  assert.doesNotMatch(accountsScript, /-File\b|PSCommandPath/, "整段脚本放在命令里传，不运行文件");
  const plain = swap(swap(accountsScript, "$si.Verb = 'runas'", "[IO.File]::WriteAllText($PSScriptRoot + '\\command.txt', $si.Arguments)"), "-notin 'Install', 'Uninstall'", "-notin 'Check'");
  const setup = (name, script) => {
    const dir = join(tmp, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "win-accounts.ps1"), plain);
    writeFileSync(join(dir, "uac-free.ps1"), script);
    const runPlain = async (action, input) => JSON.parse((await ps([join(dir, "win-accounts.ps1"), action], JSON.stringify(input))).out);
    return { dir, runPlain, send: async (...games) => (await runPlain("uacfree", { mode: "Check", games: pack(games) })).code };
  };
  const mine = setup("uac-send", withCmd()), official = setup("uac-send-official", uacFree);
  const game = copyCmd(join(mine.dir, "bgi_mcp_test_game.exe")), renamed = copyCmd(join(mine.dir, "YuanShen.exe"));
  assert.deepEqual(await Promise.all([mine.send({ biz: "a", exe: game, args: "" }), official.send({ biz: "hk4e_cn", exe: renamed, args: "" })]), [0, 4]);
  const command = readFileSync(join(official.dir, "command.txt"), "utf8");
  assert.ok(command.length < 16_000, `整条命令 ${command.length} 字符，最多 32767`);
  assert.ok(command.includes("function Get-Mine") && !/DeflateStream|EncodedCommand/.test(command), "明文传：压缩、编码过的会被杀毒软件当成木马，用户也看不懂");

  const dummy = join(mine.dir, "bgi_mcp_test_close.exe"); // 按名字关，所以不和别的测试重名
  copyFileSync(process.execPath, dummy);
  const child = spawn(dummy, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
  try {
    await new Promise((r, e) => child.once("spawn", r).once("error", e));
    assert.equal((await mine.runPlain("close", { name: "bgi_mcp_test_close", graceSec: 1 })).method, "forced");
  } finally { child.kill(); }
  ok(`要管理员权限的步骤：整段脚本明文放在命令里传（${command.length} 字符），能完整到达，参数和退出码都对，能关掉指定的程序`);
}

// uac-free.ps1 真跑一遍，计划任务命令换成假的，%ProgramData% 换成临时目录，“只有管理员能改”换成“只有自己能改”
async function installTests(ok, tmp) {
  const dir = join(tmp, "uac"), ctl = join(dir, "ctl");
  mkdirSync(join(ctl, "status"), { recursive: true });
  mkdirSync(join(dir, "pd"));
  mkdirSync(join(dir, "game"));
  writeFileSync(join(ctl, "game-control.ps1"), swap(uacFree.split("$ControlScript = @'\n")[1].split("\n'@\n")[0], "[void][Diagnostics.Process]::Start($si)", "Start-Test $si"));
  assert.doesNotMatch(uacFree.replace(/^\s*#.*$/gm, ""), /\$env:(ProgramData|SystemRoot|windir)/i, "用户自己的环境变量也会带进提权的程序，不能拿来定位置");
  const make = "    [void][IO.Directory]::CreateDirectory($Root, $Rights)\n";
  writeFileSync(join(dir, "install.ps1"), [
    ["(New-Object Security.Principal.WindowsPrincipal $me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)", "$true"],
    ["            Lock-Task $name\n", "            if ($global:failAt -eq $name) { throw 'simulated' }\n"],
    ["[Environment]::GetFolderPath('CommonApplicationData')", "$global:data"],
    ["'O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)'", "('O:' + $global:sid + 'D:P(A;OICI;FA;;;' + $global:sid + ')')"],
    [make, `    if ($global:racer) { Add-Foreign }\n${make}`],
  ].reduce((text, [from, to]) => swap(text, from, to), withCmd()));
  copyCmd(join(dir, "bgi_mcp_test_game.exe"));
  copyCmd(join(dir, "game", "bgi_mcp_test_game.exe"));
  symlinkSync(join(dir, "game"), join(dir, "game-link"), "junction");
  writeFileSync(join(dir, "bgi_mcp_unsigned.exe"), "x");
  writeFileSync(join(dir, "drive.ps1"), `param([string]$Dir)
$ErrorActionPreference = 'Stop'
$global:data = Join-Path $Dir 'pd'
$global:sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$root = Join-Path $data 'BetterGI-MCP'
$keep = Join-Path $root 'keep.txt'
$global:tasks = @()
function Get-ScheduledTask { $global:tasks | ForEach-Object { [pscustomobject]@{ TaskName = $_ } } }
function Unregister-ScheduledTask { param($TaskPath, $TaskName, [switch]$Confirm) $global:tasks = @($global:tasks | Where-Object { $_ -ne $TaskName }) }
function Register-ScheduledTask { param($TaskPath, $TaskName, $Action, $Principal, $Settings, $Description, [switch]$Force) $global:tasks += $TaskName }
$global:actions = @()
function New-ScheduledTaskAction { param($Execute, $Argument) $global:actions += [pscustomobject]@{ exe = $Execute; line = $Argument } }
function New-ScheduledTaskPrincipal {}
function New-ScheduledTaskSettingsSet {}
function Add-Foreign { [void][IO.Directory]::CreateDirectory($root); [IO.File]::WriteAllText($keep, 'x') }
function Try-It([string]$Mode, [string]$Biz = 'a', [string]$Sid = $global:sid, [string]$FailAt = '') {
    $global:failAt = $FailAt
    $exe = Join-Path $Dir $(if ($Biz -eq 'unsigned') { 'bgi_mcp_unsigned.exe' } else { 'bgi_mcp_test_game.exe' })
    $list = ConvertTo-Json @(@{ biz = $Biz; exe = $exe; args = '' })
    & (Join-Path $Dir 'install.ps1') -Mode $Mode -UserSid $Sid -Games ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($list)))
    @{ code = $LASTEXITCODE; tasks = ($global:tasks -join ','); folder = (Test-Path -LiteralPath (Join-Path $root 'game-control.json')); root = (Test-Path -LiteralPath $root) }
}
$out = [ordered]@{}
$out.first = Try-It 'Install'
$out.rights = [IO.Directory]::GetAccessControl($root).GetSecurityDescriptorSddlForm('Access').Replace($sid, 'me')

# Exactly what the task would run, with a script that only writes down what reaches it, and one harmless made-up variable to clear
$out.lines = @($global:actions | ForEach-Object { $_.line.Replace($root, 'ROOT') })
$launcher = Join-Path $root 'game-control.cmd'
$out.left = [IO.File]::ReadAllText($launcher).Contains('{')
[IO.File]::WriteAllText($launcher, [IO.File]::ReadAllText($launcher).Replace(' DEVPATH)', ' DEVPATH BGI_MCP_TEST_VAR)'))
[IO.File]::WriteAllText((Join-Path $root 'game-control.ps1'), 'param($Action, $Game) [IO.File]::WriteAllText($PSScriptRoot + "\\seen.txt", (@($Action, $Game, "[$env:BGI_MCP_TEST_VAR]", $env:PATH, $env:ComSpec, $env:windir) -join "|"))')
$env:BGI_MCP_TEST_VAR = 'x'
$si = New-Object Diagnostics.ProcessStartInfo $global:actions[1].exe, $global:actions[1].line
$si.WindowStyle = 'Hidden' # through the shell: no pipes, as in a task. conhost stops at once when its input is a closed pipe
$p = [Diagnostics.Process]::Start($si)
$out.ended = $p.WaitForExit(20000)
$env:BGI_MCP_TEST_VAR = $null
$out.seen = [IO.File]::ReadAllText((Join-Path $root 'seen.txt'))
$out.system = [Environment]::SystemDirectory

$out.unsigned = Try-It 'Install' 'unsigned'
$out.otherUser = Try-It 'Install' 'a' 'S-1-5-21-1'
$out.again = Try-It 'Install'
$out.halfway = Try-It 'Install' 'a' $sid 'GameStart-a'
$out.back = Try-It 'Install'
$out.off = Try-It 'Uninstall'

# Something else is already there
$target = Join-Path $Dir 'target'
[void][IO.Directory]::CreateDirectory($target)
[IO.File]::WriteAllText((Join-Path $target 'keep.txt'), 'x')
[void](New-Item -ItemType Junction -Path $root -Target $target)
$out.link = Try-It 'Install'
$out.linkKept = @((Test-Path -LiteralPath (Join-Path $target 'keep.txt')), (Test-Path -LiteralPath $keep), @([IO.Directory]::GetFileSystemEntries($target)).Count)
$out.linkOff = Try-It 'Uninstall'
Add-Foreign
$out.foreign = Try-It 'Install'
$out.foreignOff = Try-It 'Uninstall'
$out.foreignKept = Test-Path -LiteralPath $keep
[IO.File]::Delete($keep)
$out.empty = Try-It 'Install'
$global:racer = $true
$out.race = Try-It 'Install'
$out.raceKept = Test-Path -LiteralPath $keep
$global:racer = $false
[IO.Directory]::Delete($root, $true)

# The way earlier versions made it: rights set afterwards
$who = New-Object Security.Principal.SecurityIdentifier $sid
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetOwner($who)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $who, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
[void][IO.Directory]::CreateDirectory($root)
Set-Acl -LiteralPath $root -AclObject $acl
[IO.File]::WriteAllText($keep, 'x')
$out.oldRights = [IO.Directory]::GetAccessControl($root).GetSecurityDescriptorSddlForm('Access').Replace($sid, 'me')
$out.old = Try-It 'Install'
$out.oldKept = Test-Path -LiteralPath $keep

# The control script itself, with a real but hidden start of a copy of cmd.exe that ends at once
$exe = Join-Path $Dir 'game\\bgi_mcp_test_game.exe'
$signer = (Get-AuthenticodeSignature -LiteralPath $exe).SignerCertificate.Thumbprint
$status = Join-Path $Dir 'ctl\\status\\Start-bgi_mcp_test_game.json'
$global:held = $null
function Start-Test($si) {
    $global:held = $false
    try { [IO.File]::Open($si.FileName, 'Open', 'ReadWrite', 'ReadWrite').Dispose() } catch { $global:held = $true }
    $global:folderHeld = $false
    try { [IO.Directory]::Move((Join-Path $Dir 'game'), (Join-Path $Dir 'game-moved')) } catch { $global:folderHeld = $true }
    $global:direct = -not $si.UseShellExecute
    $si.CreateNoWindow = $true
    $p = [Diagnostics.Process]::Start($si)
    $p.WaitForExit()
    $global:exit = $p.ExitCode
}
function Start-Fixed([string]$With, [string]$At = $exe) {
    $json = @{ games = @{ a = @{ process = 'bgi_mcp_test_game'; exe = $At; args = '/c exit 7'; signer = $With } } } | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText((Join-Path $Dir 'ctl\\game-control.json'), $json)
    & (Join-Path $Dir 'ctl\\game-control.ps1') -Action Start -Game a
    ([IO.File]::ReadAllText($status) | ConvertFrom-Json).method
}
$out.mismatch = Start-Fixed ('0' * 40)
$out.linked = Start-Fixed $signer (Join-Path $Dir 'game-link\\bgi_mcp_test_game.exe')
$out.notStarted = $null -eq $global:held
& (Join-Path $Dir 'ctl\\game-control.ps1') -Action Start -Game b
$out.unknown = $LASTEXITCODE
$out.started = Start-Fixed $signer
$out.held = @($global:held, $global:folderHeld, $global:direct)
$out.exit = $global:exit
[IO.File]::Open($exe, 'Open', 'ReadWrite', 'None').Dispose() # let go afterwards
$busy = [IO.File]::Open($exe, 'Open', 'ReadWrite', 'ReadWrite')
$out.busy = Start-Fixed $signer
$busy.Dispose()

# Close, with a stand-in for the list of processes. Only what is registered here is closed
function Get-CimInstance([string]$ClassName, [string]$Filter) {
    if ($global:broken) { throw 'simulated' }
    if ($Filter -ne "Name='bgi_mcp_test_game.exe' AND SessionId=$([Diagnostics.Process]::GetCurrentProcess().SessionId)") { throw $Filter }
    foreach ($x in $global:list) { if ($global:closed -notcontains $x.id) { [pscustomobject]@{ ProcessId = $x.id; ExecutablePath = $x.path } } }
}
function Get-Process([int]$Id, $ErrorAction) {
    New-Object Text.StringBuilder | Add-Member -PassThru NoteProperty Id $Id | Add-Member -PassThru ScriptMethod CloseMainWindow { $global:closed += $this.Id; $true }
}
function Close-Fixed($list) {
    $global:list = @($list | ForEach-Object { @{ id = $_[0]; path = $_[1] } })
    $global:closed = @()
    & (Join-Path $Dir 'ctl\\game-control.ps1') -Action Close -Game a
    ([IO.File]::ReadAllText($status.Replace('Start-', 'Close-')) | ConvertFrom-Json).method + ':' + ($global:closed -join ',')
}
$out.close = @((Close-Fixed @()), (Close-Fixed @(, @(1, $exe))), (Close-Fixed @(, @(1, 'D:\\other.exe'))), (Close-Fixed @(, @(1, $null))),
    (Close-Fixed @(@(1, $exe), @(2, $null))))
$global:broken = $true
$out.close += Close-Fixed @(, @(1, $exe))
[Console]::Out.WriteLine(($out | ConvertTo-Json -Depth 4 -Compress))
`);
  const ran = await ps([join(dir, "drive.ps1"), "-Dir", dir]);
  assert.equal(ran.code, 0, ran.err);
  const out = JSON.parse(ran.out.trim().split(/\r?\n/).pop());
  const on = (code) => ({ code, tasks: "GameClose-a,GameStart-a", folder: true, root: true }), off = (code, root = false) => ({ code, tasks: "", folder: false, root });
  assert.deepEqual([out.first, out.unsigned, out.otherUser, out.again], [on(0), on(4), on(3), on(0)], "检查没通过时，原来启用的还能用");
  assert.deepEqual([out.halfway, out.back, out.off], [off(5), on(0), off(0)], "装到一半出错，不留下任务");
  ok("免 UAC 重新启用：先检查完再换掉旧的；中途出错清理干净");
  assert.equal(out.rights, "D:P(A;OICI;FA;;;me)", "文件夹一建出来就只有指定的权限");
  assert.deepEqual([out.link, out.linkKept, out.linkOff], [on(0), [true, false, 1], off(0)], "是链接就只删链接，指向的地方一个文件都不动");
  assert.deepEqual([out.foreign, out.foreignOff, out.foreignKept, out.empty], [off(6, true), off(6, true), true, on(0)], "不是这里建的文件夹，里面有东西就不动");
  assert.deepEqual([out.race, out.raceKept], [off(6, true), true], "刚删完就被别人抢先建了同名文件夹，要看得出来，不往里放东西");
  assert.deepEqual([out.oldRights, out.old, out.oldKept], ["D:PAI(A;OICI;FA;;;me)", on(0), false], "以前的版本装过的照样能重新启用");
  ok("免 UAC 的文件夹：建出来就带权限；换成链接、换成别人的文件夹、抢先建一个，都不会误删，也不会往里放脚本");
  assert.deepEqual(out.lines, ["Close", "Start"].map((x) => `--headless "${out.system}\\cmd.exe" /d /c "ROOT\\game-control.cmd" ${x} a`), "任务里只有两个固定的词，没有路径和参数");
  const windows = out.system.replace(/\\[^\\]+$/, "");
  assert.deepEqual([out.left, out.ended, out.seen], [false, true, ["Start", "a", "[]", `${out.system};${windows};${out.system}\\Wbem`, `${out.system}\\cmd.exe`, windows].join("|")]);
  ok("免 UAC 的任务：先经过 .cmd 摆正环境变量，再启动 PowerShell，动作和区服带得到");
  assert.deepEqual([out.mismatch, out.linked, out.notStarted, out.unknown], ["signature_mismatch", "failed", true, 4], "证书不对、路径里有链接、没登记的区服都不启动");
  assert.deepEqual([out.started, out.held, out.exit], ["started", [true, true, true], 7], "从验签到启动，别的程序写不了游戏文件，也换不掉它所在的文件夹；直接启动，不经过外壳");
  assert.equal(out.busy, "failed", "有程序正开着它写，就不启动");
  ok("免 UAC 启动：验签到启动之间占住游戏文件，别的程序换不掉");
  assert.deepEqual(out.close, ["none:", "graceful:1", "none:", "unreadable:", "graceful:1", "failed:"], "只关登记的那一份；读不到在哪的不关，也不说成没在跑；出错也写结果");
  ok("免 UAC 关游戏：只关登记的那一份，读不到游戏在哪时照实说，不按名字关");
}

export async function runUacTests(ok, tmp) {
  await planTests(ok, tmp);
  if (process.platform !== "win32") return;
  await Promise.all([checkTests(ok, tmp), sendTests(ok, tmp), installTests(ok, tmp)]);
}

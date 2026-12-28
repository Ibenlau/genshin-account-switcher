# 详细说明

安装和日常用法看 [README](../README.md)，这里写原理、边界、命令行和错误码

- 只在 Windows 上用；支持米哈游版（`hk4e_cn`）和 HoYoverse 版（`hk4e_global`）；B 服不支持
- 不读写游戏内存，不注入进程，不联网；登录状态只存在本机，用 Windows 自带的 DPAPI 加密，换电脑或换 Windows 用户都解不开
- 账号密码、扫码都由你自己在游戏里完成，这里从不输入密码

## 文件夹

源码和装好的程序是两个地方；真账号只在装好的那份的 `data/` 里，源码仓里不放；直接从源码跑会拒绝（`NOT_INSTALLED`），除非用 `--store` 指定测试用的数据目录

| 装好的那份里 | 内容 |
|---|---|
| `切换账号.cmd`、`Switch-Account.cmd` | 双击入口 |
| `app\` | 程序；更新时整个换掉，上一版留在 `app.old\` |
| `node\` | 自带的 Node |
| `data\` | 账号库、日志、窗口记住的选择、执行器队列；安装和更新都不碰 |
| `installed.json` | 装的是哪个提交 |

## 安装和更新

```powershell
# 第一次：--node 给官方 v26.15.0 win-x64 的 node.exe，哈希对不上会停
node tools/install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher" --node <node.exe>
# 以后更新：先关掉切号窗口和接了切号工具的 AI 客户端
node tools/install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher"
```

- 不能装在 AppData、OneDrive 或源码仓里，也不会往有别的东西的文件夹里装
- 新版有问题要退回：把 `app` 改成别的名字，再把 `app.old` 改回 `app`
- 换过位置后，用 `verify` 看存过的号还解不解得开，再重新启用一次执行器；**同一批号只能有一份账号库在用**：登录状态会更新，两份各存各的，旧的那份就会失效

## 切号小窗口

双击 `切换账号.cmd`（英文名 `Switch-Account.cmd`，同一个窗口），里面列出存过的号，标出当前是哪个

- 点“切换”就换好号并启动游戏，游戏开着会先问你再关：先请游戏自己退出，15 秒没退再强制结束
- 点“⋯”可以重新登录、改名、开启保护、删除
- 左上角选 HoYoverse 还是米哈游，右上角换语言（简中和英文），下次打开还是你上次选的
- 最下面一行开关“免 UAC”（见下）
- **同一时间只开一个游戏**；两个区服也不能同时开（游戏官方的限制）：另一个区服开着时，切号、启动、加号都会先问你，同意了才关掉它再继续；重复点、和 AI 同时操作，也只有第一个能启动，后来的会提示稍等
- **第一次打开时**，有已经登录、还没存过的号会列出来问你一次，点“存下来”就全存好，名字先用 UID，之后可以改；不点就不存，也不再问，以后想存就点横幅上的“存下来”；没登录、已经退出、登录了却没进过游戏的号不会提示
- 电脑上开着带 MCP 控制口的 BetterGI 时，游戏启动后会自动让它连上（命令行是 `accounts.mjs attach`）；你在那边点过“停止”就不连；没有它也不影响切号，什么也不提示
- 小窗口也只开一个：已经开着时再双击，会把它调到最前面（最小化了也会弹出来）
- 窗口（`app/panel*`）只负责显示和提问，每个操作都是调一次 `accounts.mjs`，看不到登录状态的内容，也不问密码；深浅色跟 Windows 走；语言和区服记在 `data/panel.json`
- 从 Claude 桌面版这类应用商店版客户端里打开它，也要先启用“账号执行器”；自己双击打开不用

## 原理

游戏把自动登录的凭证存在 `HKCU` 下一个二进制值里（米哈游版是 `Software\miHoYo\原神` 的 `MIHOYOSDK_ADL_PROD_CN_h3123967166`）；保存账号就是把这串字节原样读出来、加密存下；切号就是原样写回去，同时把记录上次 UID 的值改成这个号的 UID

HoYoverse 版不在注册表里，而在游戏目录的 `GenshinImpact_Data\SDKCaches\HoYoPass` 文件夹，保存和切换的是整个文件夹，其余做法一样；同一个通行证在几个服务器都有角色时，见“四条做不到的边界”

- 全程按原始字节处理，不转成文本，凭证不会因为编码问题损坏
- 加密后才写进 `data/accounts.json`；用字节的 SHA-256 识别是哪个号、去重；对外只显示指纹前 8 位
- 游戏会定期刷新登录状态，同一个号的字节也会变；指纹对不上时，再按游戏登录时写的 `LocalLow\miHoYo\原神\UidInfo.txt` 认号：认出是同一个号，`current` 照样报 `matched`，另带 `snapshot_outdated: true`；切走之前会先把当前号更新成最新的登录状态
- `UidInfo.txt` 要进到游戏里才会更新，所以这几种情况不用它认号，免得把新号认成旧号、覆盖掉旧号的凭证：
  - `clear` 或切号改了注册表，游戏还没重写它
  - 在游戏里退出登录，之后没再进游戏（看同目录的游戏日志 `output_log.txt`）
- `capture` 时只靠 UID 认出某个号、给的备注名却是另一个，会报 `UID_MATCHES_OTHER`，不静默覆盖
- 同一局里退出登录、换号再进，游戏不会再更新 `UidInfo.txt`；从游戏日志看出换过号时就不信它：HoYoverse 版改看注册表的 Last UID（和旧的不同才信），米哈游版直接当认不准
- 最近两次开游戏都没进大世界，也当认不准：`UidInfo.txt` 可能停在好几局之前，中间在登录界面换过号也看不出来
- 认不准时 `current` 报 `unsure`，切号、加号会先问，不会存进任何一个号；要留着现在这个号，就重新打开游戏进一次大世界再来

## 和游戏里的“切换账号”一起用

游戏自己也会在这台电脑上记住登录过的号（退出登录时选“退出并保留登录记录”），下次在账号选择框里点一下就能进

- **用这个工具切号后，游戏的账号选择框里只剩当前这个号**，因为写回的是这个号保存时的整份登录状态；号本身不受影响，要换就用这个工具切，游戏里的“登录其他账号”照常能用
- 官方脚本库里靠账号选择框切号的脚本（如 `SwitchAccountMultipleMode` 的下拉列表模式），要求目标号在选择框里；用这个工具切过号后，它会找不到别的号；两种办法选一种用
- **加新号用切号小窗口上面的“加新号”按钮**，不用游戏里的“退出登录”
- 在游戏里退出登录后没再进游戏就关了（`current` 报 `logged_out`），工具认不出是哪个号，切号时直接换掉，不拦；用“登录其他账号”登了号却没进游戏的，也会被换掉，要重新扫码
- 用工具切号后，游戏停在登录界面时会自动登录、改写登录状态；这时还没进游戏（`current` 报 `not_entered`，`expected` 是切到的那个号），切号、加号也直接换掉，不拦；那个号的存档不动，还能用
- 新登的号进过游戏、还没存时，`switch` 会拒绝（`UNSAVED_LOGIN`），因为切走后它的登录记录就没了；先 `capture` 存下来；确定不要它，加 `--discard-unsaved` 再切

## 四条做不到的边界

这几条是游戏和 Windows 决定的，工具绕不过去：

1. **游戏目录普通程序也能写时，免 UAC 挡不住 DLL 侧载**：签名只核对游戏本体，不核对旁边的 DLL，恶意程序往游戏目录放一个 DLL，就能跟着游戏拿到管理员权限；HoYoverse 版切号必须能写游戏目录，这个风险去不掉，介意就别启用，详见“免 UAC”
2. **HoYoverse 版只换通行证，不换服务器**；同一个通行证在亚服、美服、欧服、港澳台服都有角色时，它们共用一份登录，工具不会替你选服务器；切号后，进游戏前先看登录界面上的服务器对不对，不对就自己换
3. **米哈游版的账号选择框和这个工具二选一**；切号换掉的是整份登录记录，切过以后选择框里只剩当前这个号；靠选择框切号的脚本会找不到别的号，见“和游戏里的‘切换账号’一起用”
4. **认号靠游戏自己写的文件，不读游戏内存**：用的是 `UidInfo.txt` 和游戏日志 `output_log.txt`、`output_log.txt.last`（上一局的），HoYoverse 版还看注册表的 Last UID
   - 号要进过大世界才认得出 UID，认不准就报 `unsure` 或 `unsaved` 先问你
   - 日志没了会先问你，不会乱认；只删了其中一份，或者游戏改了日志的写法，还是可能认错，所以别清理 `LocalLow` 下的这几个文件
   - 在游戏里换过号的，关掉游戏重新进一次再存

## 账号保护

主力号不想让 AI 碰，就在小窗口里点“⋯”→“开启保护”（命令行 `edit <账号> --protect`，取消用 `--unprotect`）；开了以后，卡片上有锁和“已保护”

- **你自己照常用**：小窗口和普通命令行切换、重新登录、改名、删除都不受影响
- **AI（MCP 工具）和 `--lab` 会被拒绝**，报 `ACCOUNT_PROTECTED`：不能切到这个号，不能覆盖它的登录记录，不能改、不能删，也不能取消保护；在关游戏、动登录状态之前就拦下
- 登着这个号时，AI 可以切走；切走之前照常把它的存档更新成最新的，不然存的那份会过期；AI 加新号、中途取消时，也会换回这个号
- 拦的是走 MCP 工具（内部都带 `--by-ai`）和 `--lab` 的操作；能在你电脑上随意跑命令的 AI，不带这两个参数就和你自己敲命令没有区别，这里认不出来：不要让它跑切号命令
- 以前存的号都是没开保护的，账号库不用转换

## 接进 AI 客户端

MCP 名字用 `genshin-accounts`，只管换号和开游戏，不看画面、不操控角色；Claude Desktop 在“设置 → 开发者 → 编辑配置”里，往 `mcpServers` 里加一项，存好后完全退出再打开：

```json
"genshin-accounts": {
  "command": "<装好的位置>\\node\\node.exe",
  "args": ["<装好的位置>\\app\\mcp.mjs"]
}
```

- 只有三个工具：`account_status` 看有哪些号、现在是哪个；`account_switch` 换号；`account_add` 加号或存下当前的号
- **接上就等于允许 AI 切号**，没有另外的开关；不想让它切，删掉这一项；主力号另外开保护
- 商店版 Claude Desktop 还要启用“账号执行器”，见下

## 加新号

一次做完：`accounts add --alias 新号名`（小窗口点“加新号”；AI 用 `account_add`）

1. 游戏开着时先问你（命令行要加 `--force-close`），再替你关掉；当前的号先自动存好
2. 米哈游版：清掉当前登录状态，启动游戏；HoYoverse 版：不清，直接启动游戏
3. 你在游戏里扫码（或输密码）登录新号，进到游戏里；工具每 1.5 秒看一次游戏日志里新写的部分，看到进了游戏就存下来，UID 自动读出来
4. 不想加了，直接关掉游戏：工具马上结束，换回原来的号；8 分钟还没进游戏就不等了，游戏不关

HoYoverse 版不清登录，是因为清了以后游戏的账号列表也会空，原来记住的号都要重新输密码；所以打开游戏时会先登着原来的号，要自己换：

1. 在登录界面先别点进入，点右下角的退出登录图标；如果问要不要保留登录记录，选保留
2. 选要加的号；列表里没有，就登录其他账号
3. 进到大世界，自动存下来

原来的号先进了大世界也没关系：不会存，也不报错，按 Esc 退回登录界面再从第 1 步做起；`add --update` 也一样，登成别的号就继续等；当前登录的号还没存过时，仍要先存下来或者确认不要它，不然分不清它是不是要加的号

登录过期的老号，重新登录后用 `add --update 老号名` 覆盖那一条

## 应用商店版 AI 客户端：先启用“账号执行器”

Claude 桌面版这类从微软商店安装的（MSIX）客户端，它启动的程序看到的是一份私有的注册表副本：切号写进去，游戏看不到；所以在这类客户端里，账号命令会交给“账号执行器”去做；它是任务计划程序里的一个普通权限任务（`\BetterGI-MCP\AccountsRunner`），不提权，只接受账号命令

- 没启用时，工具会报 `RUNNER_NOT_ENABLED` 并说明怎么启用；别的客户端（直接安装的 Cursor、终端里跑等）不需要它
- 启用：在自己打开的 PowerShell 里，用装好的那份自带的 Node 运行 `accounts.mjs runner on`
- 请求和结果放在 `data/queue/` 里，不放 AppData（商店版客户端也会把 AppData 换成私有副本）；所以整个文件夹别放在 AppData 下面
- 移动过文件夹要重新启用一次
- **电脑上有两份切号器时，执行器只能归一份用**：指向另一份、那一份还能用时，这里报 `RUNNER_POINTS_ELSEWHERE` 并写明是哪个文件夹，到那边切号就行；`runner on`、`runner off` 也会拒绝，确定要改成用这里的才运行 `accounts runner on --force`
- **也别放在 OneDrive 同步文件夹里**（包括被 OneDrive 接管的桌面、文档）：加密的登录记录和锁文件会被传上云，还可能冒出冲突副本、占住文件；安装时会拦下；已经在里面的，启用执行器、看账号状态时会提醒

## 免 UAC（可选）

原神要用管理员权限运行；默认情况下，替你关游戏、开游戏时，Windows 会各弹一次权限框，要你点“是”；启用免 UAC 后不再弹：

- 在任务计划程序里为每个区服加两个以管理员身份运行的任务：`GameClose-<区服>` 只关闭登记的那一份游戏，`GameStart-<区服>` 只启动它；游戏路径和启动参数在启用时写死在任务里，运行时不接受任何外部传入的程序或命令
- 任务文件夹 `\BetterGI-MCP\` 和下面这个目录的名字是为了兼容早期版本，整台电脑只有一份，以前启用过的不用重来；卸载 v0.4–v0.6 的 BetterGI-MCP 时会把它们一起撤掉，切号不受影响，重新启用一次就行
- 任务用的脚本放在 `%ProgramData%\BetterGI-MCP`，从建出来那一刻起就只有管理员能改，普通用户只能读和执行；任务本身也只允许你运行、不允许修改；那里已经有同名的、不是这里建的文件夹时：是链接就只删链接，里面有东西就不启用，也不动它
- 只收官方的游戏：文件名要对，数字签名要有效，签名的公司要是 `miHoYo Co.,Ltd.`（米哈游）或 `COGNOSPHERE PTE. LTD.`（HoYoverse），而且这张证书要能追溯到这台电脑本来就信任的机构，只在当前用户下信任的不算；别的正规程序改名成 `YuanShen.exe` 不收
- 启用时记下签名证书，启动前再核对，从核对到启动这段时间占住游戏文件，别的程序改不了它；游戏文件被换掉就不启动
- 启动参数只收窗口和显示器这几个：`-popupwindow`、`-screen-width`、`-screen-height`、`-screen-fullscreen`、`-window-mode`、`-monitor`；设置了别的（比如能指定往哪写文件的 `-logFile`），那个区服就不登记，照常弹权限框
- 游戏更新后换了签名证书，免 UAC 就启动不了它：这次会改用权限弹窗，并提示你重新启用一次（小窗口里先停用、再启用；命令行 `uac-free on`）；结果里 `launch.uac_free_stale` 是 `true`
- 只认登记的那一份：开着的游戏路径对不上、游戏换了位置或启动参数改了，就自动回到弹权限框的方式，并在结果里说明；重新启用一次就行
- 启用、卸载各弹一次权限框；启用：切号小窗口最下面点“不再弹框”，或 `accounts uac-free on`；卸载：小窗口里点“停用”，或 `uac-free off`
- 启用前，小窗口会写出要登记的是哪个游戏文件、带什么启动参数，看清楚再点；命令行用 `accounts uac-free plan` 看
- 须知：启用后，你这个 Windows 用户下的程序都可以不弹框地让游戏以管理员身份关闭或启动；任务本身只做这两件事，但如果介意，就不要启用
- **游戏目录谁都能写时的风险**：游戏一般装在 `D:\Games` 这类普通程序也能写的目录
  - 签名只核对 `YuanShen.exe` 这一个文件，恶意程序在旁边放一个 DLL 再叫醒启动任务，就能不弹框地以管理员身份运行；没启用时，至少还要你点一次“是”
  - 介意就别启用，或者把游戏装在只有管理员能写的目录（HoYoverse 版不行，切号要改游戏目录里的登录记录）

## 命令行

下面的 `accounts` 指装好的那份：先运行这一句，之后就能照着打

```powershell
function accounts { & "$env:USERPROFILE\Apps\GenshinAccountSwitcher\node\node.exe" "$env:USERPROFILE\Apps\GenshinAccountSwitcher\app\accounts.mjs" @args }

# 当前登录的是哪个号（matched：已经存过；unsaved：没存过；unsure：认不准；logged_out：在游戏里退出登录了；not_entered：切号后还没进过游戏；empty：没登录）
accounts current

# 第一个号：在游戏里登录 A 号、进到游戏里，存下来（UID 会自动读出来，也可以用 --uid 指定）
accounts capture --alias A号

# 加 B 号：见上面的“加新号”
accounts add --alias B号

# 切到 A（游戏开着、当前登录的号没存过，都会拒绝）
accounts switch A号

# 切到 A 并直接启动游戏；游戏开着也要切，就加 --force-close 先替你关掉
accounts switch A号 --launch
accounts switch A号 --force-close --launch
accounts launch

# 游戏路径：不带参数是查看（含自动探测到的路径）；探测不到或想换一份游戏时手动设置
accounts profile
accounts profile --exe "D:\Games\Genshin Impact Game\YuanShen.exe" --args "-screen-width 1920 -screen-height 1080 -screen-fullscreen 0"

accounts list
accounts verify                        # 逐个试着解密，看还能不能用。只读
accounts export-list                   # 脱敏清单，看哪几个号很久没登、可能快过期
accounts edit B号 --status expired     # 标记登录失效
accounts add --update B号              # 重新登录 B，覆盖旧的登录状态
accounts remove B号                    # 只删记录，不动注册表
accounts edit A号 --protect            # 开启保护，AI 和 --lab 动不了它；--unprotect 取消

accounts runner on|off|status          # 账号执行器
accounts uac-free on|off|status        # 免 UAC
```

`export-list` 只读，列出每个号的区服、备注名、UID、状态、最后切换时间、多少天没登录（`days_not_logged_in`）、开没开保护（`protected`），放得最久的在前，加 `--game` 只看一个区服

天数从最后一次用这个工具切到它算起，没切过的从存下来那天算，所以一直在用没切过的、用 `--update` 重新登录过的会偏大；清单里有 UID 和备注名，发给别人前先看一眼

HoYoverse 版加 `--game hk4e_global`，`<账号>` 写 id 或备注名都行；输出都是 JSON，出错时输出 `{"error":{code,message}}`，退出码是 1

| 错误码 | 什么情况 |
|---|---|
| `NOT_INSTALLED` | 直接从源码跑，什么也没做；装好以后到那边用 |
| `GAME_RUNNING` | 游戏开着（要启动游戏时，另一个区服开着也算，`details.game_biz` 是开着的那个），先退出游戏再切换，或者加 `--force-close`；加了还报，说明游戏没关掉 |
| `GAME_ELSEWHERE` | 原神开在同一个 Windows 用户的另一个桌面或子会话里；登录状态是共用的，换了会把号存混，所以什么也没改；`--force-close` 也关不了那边的，请到那边退出 |
| `CLOSE_CANCELLED` | 关游戏的权限框被取消，游戏没关，号也没切 |
| `REGISTRY_EMPTY` | 没有找到登录状态，先在游戏里登录一次；HoYoverse 版还要找得到游戏路径（用 `profile` 看） |
| `LOGIN_FILES_DENIED` | HoYoverse 版：读写不了游戏目录里的登录记录（`HoYoPass` 文件夹），号没有切；原因和修法见下面“游戏装在 Program Files 里” |
| `LOGIN_FILES_INVALID` | HoYoverse 版：登录记录的文件夹不对劲（有不能用的文件名，或者超过 10 MB，正常只有几十 KB），没有继续 |
| `SWITCH_IN_PROGRESS` | 另一条保存、切换、加号或启动命令正在跑（包括停在权限框上的、加号时等你登录的），等它做完再试；不想加了，关掉游戏就会取消 |
| `CREDENTIAL_DECRYPT_FAILED` | 解不开，或者解出来校验不过（多半是换了电脑或 Windows 用户），重新登录后用 `--update` 覆盖 |
| `REGISTRY_WRITE_FAILED` | 写注册表失败，`details.rolled_back` 说明有没有恢复成切换前的样子 |
| `STORE_WRITE_FAILED` | 账号库存不了（磁盘满、文件被占用），登录状态没有改动 |
| `ACCOUNT_PROTECTED` | 这个号开了保护，AI 或 `--lab` 不能动它，什么也没改；请你自己在切号窗口里操作 |
| `RUNNER_POINTS_ELSEWHERE` | 账号执行器归另一个文件夹里的切号器用（`details.points_to`），请到那边切号，见上面 |
| `RUNNER_NOT_ENABLED` | 应用商店版客户端里没启用账号执行器，或者它指向的位置不对，见上面 |
| `REQUEST_INTERRUPTED` | 账号执行器做到一半被打断（超过 15 分钟时限、关机），不确定做完没有；先用 `current` 看现在是哪个号 |
| `RUNNER_NOT_RESPONDING` | 账号执行器任务没有响应（被删了或被禁用了），重新启用一次 |
| `UNSAVED_LOGIN` | `switch`、`add`、`clear` 时当前登录的号还没保存，先 `capture`；`details.unsure` 是 `true` 时是认不准，存不了，做法同 `UID_UNSURE`；确定不要它，可以加 `--discard-unsaved` |
| `UID_MISMATCH` | `add --update` 或 `capture --update` 时，游戏记下的 UID 不是要覆盖的那个号（登错号了），没有存 |
| `UID_UNSURE` | 最近两次开游戏都没进大世界，或者这次开游戏以后换过号，认不准现在是哪个，没有存；关掉游戏、重新打开进一次大世界再存 |
| `UID_MATCHES_OTHER` | `capture` 时这份登录状态没存过，但 UID 是另一个已存的号，备注名又对不上；是那个号就去掉 `--alias`，是新号就先进游戏再存，确实要覆盖就用 `--update` |
| `INVALID_EXE_PATH` | 游戏路径不是完整路径、不是游戏本体（比如选了启动器），或者文件不存在 |
| `GAME_PATH_UNKNOWN` | 没设置游戏路径，也探测不到，用 `profile --exe` 设置 |
| `LAUNCH_CANCELLED` | 启动游戏的权限框被取消，游戏没启动 |
| `LAUNCH_UNCONFIRMED` | 发出了启动，但 20 秒内没看到游戏进程 |
| `UAC_CANCELLED`、`UAC_FREE_FAILED` | 启用或卸载免 UAC 时权限框被取消，或者没成功（原因写在信息里） |
| `UAC_FREE_ARGS` | 设置的启动参数免 UAC 不收，用 `profile --args` 换掉 |

`switch --launch` 时号已经切好、只是游戏没启动成功，不算失败：结果里 `launch.launched` 是 `false`，`launch.error` 写原因，命令行的退出码是 1

### 游戏装在 Program Files 里（`LOGIN_FILES_DENIED`）

HoYoverse 版切号要改游戏目录里的 `GenshinImpact_Data\SDKCaches\HoYoPass`，而 `C:\Program Files` 受 Windows 保护，普通权限写不进去，关掉游戏也一样

看 `details.system_dir`：`true` 就是这种情况，`false` 多半是游戏或 HoYoPlay 还占着文件，先把两个都关掉再试

修法是把游戏挪到普通目录：

1. 关掉游戏和 HoYoPlay
2. 把整个游戏文件夹挪到别的盘，比如 `D:\Games`；只有一个盘时，用复制，确认能玩了再删旧的：同一个盘里直接移动，会把原来的权限一起带过去
3. 打开 HoYoPlay，用“定位游戏”（Locate Game）选新位置，不用重新下载；菜单的写法各版本可能不一样
4. 打开一次游戏，工具就能找到新位置；用 `profile --exe` 设置过路径的，要重新设置；启用过免 UAC 的，也要重新启用一次

不要这样做：

- 不要用管理员身份运行切号工具或 AI 客户端：它们启动的所有程序都会跟着有管理员权限
- 不要放开 `Program Files` 或整个游戏目录的权限：游戏以管理员身份运行，放开后别的程序就能换掉它的文件

挪到普通目录后，游戏目录普通程序也能写，这和绝大多数人装在 `D:\Games` 是一样的；如果还启用了免 UAC，要知道上面“四条做不到的边界”里的第 1 条

## 启动游戏

- 只认游戏本体（米哈游版 `YuanShen.exe`、HoYoverse 版 `GenshinImpact.exe`）；选了启动器会停在启动器界面，所以直接拒绝
- 没设置路径时自动探测：先看游戏日志 `LocalLow\miHoYo\原神\output_log.txt` 里记的游戏目录（开过一次游戏就有），再看官方启动器（“米哈游启动器”或 HoYoPlay）安装目录下的默认游戏目录；只用确实存在的文件
- 以看到游戏进程为准：20 秒内没看到就报“未确认”；结果里 `via` 是 `task`（免 UAC 任务）或 `shell`（按 Windows 正常方式启动，可能弹权限框）
- 启动后会等游戏窗口出来，把它放到最前面，最多等 20 秒；没放成不算启动失败，结果里 `in_front` 是 `false`，点一下游戏窗口就行；最前面是以管理员身份运行的程序时，这一步可能抢不过它

## 在多桌面 / Windows 子会话环境中使用

同一个 Windows 用户可以有几个桌面，比如主桌面和子会话（Child Session）；它们的**登录状态是共用的**，在哪边切号都一样；别的 Windows 用户的桌面互不影响

- 原神开在另一边时，切号、加号、启动都会拒绝（`GAME_ELSEWHERE`），免得把号存混；先到那边退出游戏
- 想在子会话里玩：在子会话里双击 `切换账号.cmd` 切号，游戏就开在那里，用无边框 1920×1080（设过启动参数的照你设的）；也可以在主桌面只换号、不启动，再到子会话里打开游戏
- 子会话里不走“免 UAC”：计划任务总是在主桌面上跑，会把游戏开错地方；所以那里会照常弹权限框
- 在主桌面的 AI 客户端里切号，游戏总是开在主桌面

## 替你关游戏（`--force-close`）

- 先请游戏窗口自己关闭（正常保存退出），15 秒还没退再强制结束
- 只关当前桌面上的游戏，开在别的桌面的见 `GAME_ELSEWHERE`
- 要启动游戏时，另一个区服开着也一起关（结果里 `closed.game_biz` 是它），只换号不启动就不管它
- 游戏以管理员权限运行，普通权限的程序关不掉它，所以没启用免 UAC 时会弹一次权限框
- 关游戏之前先把目标号解密校验一遍，校验不过就不关；要切的号就是当前号时不关，结果里 `already_current` 是 `true`
- 等游戏完全退出后才读登录状态，所以当前号退出时写下的最新登录状态会先存好（结果里的 `refreshed`）
- 结果里 `closed.method`：`graceful` 是游戏自己退出的，`forced` 是强制结束的

## 安全

- 换登录状态之前，先在账号库里记下“改过了”，存不了就不动登录状态；再在内存里备份原来的值，写完立刻读回核对，任何一步失败都会写回原值；这样中途断电也不会把一个号的登录存进另一个号
- 账号库只有加密后的载荷；输出、错误信息、`data/audit.log` 里只有 id、备注名、区服、UID 和指纹前 8 位
- 同一时间只允许一条命令改账号库或注册表，用 `data/accounts.lock` 加锁，锁里记着进程号和随机串，只有拿锁的那条命令能释放它；那个进程已经不在，或者锁超过 15 分钟，才当成残留清掉
- 账号执行器是普通权限，只接受账号命令（不接受换数据目录、启用卸载这类设置命令）；只有免 UAC 的两个专职任务是管理员权限，且只做关、开登记的那一份游戏

## 测试

```powershell
node test/test.mjs
```

- 核心逻辑：用假的注册表、进程、加密和任务跑，Linux 上也能跑
- Windows 部分：调用真的 PowerShell 和 DPAPI，只写临时键 `HKCU\Software\bgi-mcp-test-*`，跑完就删，不碰游戏的键，不建任务，不提权
- 安装测试：用假的 node.exe 装到源码旁边的临时文件夹，跑完删掉
- MCP 测试：装作在 Claude 桌面版里，只会去找执行器，碰不到真的登录状态

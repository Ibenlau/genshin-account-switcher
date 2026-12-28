# 原神账号切换器

**[English](README.en.md)**

Windows 上的原神多账号切换工具。把每个号的登录状态各存一份，点一下就换号，不用每次重新扫码、输密码。

三种用法：双击打开小窗口、命令行、接进支持 MCP 的 AI 客户端。

- 支持米哈游版（国服官服）和 HoYoverse 版（国际服）。**不支持 B 服。**
- 登录状态只存在你自己的电脑上，用 Windows 自带的方式加密，换电脑或换 Windows 用户都解不开。
- 不联网，不问你的密码，不读写游戏内存，不注入游戏。

> [!WARNING]
> **有账号风险，由你自己承担。** 这不是官方工具，用第三方工具可能违反游戏的用户协议，严重的可能封号。
>
> 能用你这个 Windows 用户运行的程序，也能解开存下的登录状态。电脑中了毒，或给别人用同一个 Windows 用户，都有被盗号的可能。

本项目与米哈游、HoYoverse 官方无关。

## 安装

从源码安装，在 PowerShell 里敲几行命令就行。

1. 点本页右上角的 **Code → Download ZIP**，解压到一个文件夹。
2. 在解压出来的文件夹里（能看到 `tools` 的那一层），按住 Shift 点右键，选“在终端中打开”。
3. 下载官方的 Node.js 程序文件。版本要一样，安装时会核对：

   ```powershell
   Invoke-WebRequest https://nodejs.org/dist/v26.15.0/win-x64/node.exe -OutFile node.exe
   ```

4. 安装：

   ```powershell
   .\node.exe tools\install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher" --node node.exe
   ```

5. 打开 `Apps\GenshinAccountSwitcher` 文件夹，双击 **`切换账号.cmd`**。

不要装在 AppData、OneDrive 或源码文件夹里，安装时会拦下。解压出来的源码装好后可以删掉。

**更新**：关掉切号窗口，下载新的源码，再做一遍 1 到 4 步。存过的号不会动。

## 使用

- **存第一个号**：先在游戏里登录，进到大世界，再打开切号窗口。它会问要不要存下来。
- **加新号**：点“加新号”，照提示在游戏里登录，进到大世界后自动存好。不想加了，直接关掉游戏。
- **切号**：点那个号的“切换”。游戏开着会先问你，同意了才关。
- **不想让 AI 碰的号**：点“⋯ → 开启保护”。

用这个工具切号后，游戏自己的账号选择框里只剩当前这个号。号没有丢，用这个工具切就行。

**HoYoverse 版的游戏别装在 `C:\Program Files`**，那里的文件改不了，切不了号。同一个通行证在几个服务器都有角色的，进游戏前自己看一眼服务器对不对。

### 每次都弹权限框？

原神要用管理员权限运行，所以关游戏、开游戏时 Windows 会问你。窗口最下面的“不再弹框”可以省掉这一步，但会多一点安全风险，启用前请先看[这一节](docs/details.md#免-uac可选)。

### 在多桌面 / Windows 子会话环境中使用

同一个 Windows 用户的几个桌面共用登录状态。原神开在另一个桌面时，切号会把两个号存混，工具会拦下，先到那边退出游戏。细节见[详细说明](docs/details.md#在多桌面--windows-子会话环境中使用)。

### 命令行和 AI 客户端

命令见[命令行](docs/details.md#命令行)。接进支持 MCP 的 AI 客户端，写法见[详细说明](docs/details.md#接进-ai-客户端)。接上就等于允许 AI 切号。

## 删掉它

先在切号窗口最下面停用“不再弹框”；启用过账号执行器的，再运行 `accounts runner off`（见[命令行](docs/details.md#命令行)）。然后删掉整个 `GenshinAccountSwitcher` 文件夹，存过的登录状态也会一起删掉。

## 反馈

到 [Issues](https://github.com/Ibenlau/genshin-account-switcher/issues) 写清遇到了什么，所有人都能看到。**不要贴 `data` 文件夹里的任何文件**，也不要贴 UID、手机号、邮箱。

国服切号用得最多；国际服和加新号在真游戏里试得较少，多桌面检测只做过离线测试，遇到问题尤其欢迎反馈。

原理、错误码、命令行和测试方法都在[详细说明](docs/details.md)里。

## 许可证

[GPL-3.0](LICENSE)

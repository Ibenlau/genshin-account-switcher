# 原神账号切换器

**[English](README.en.md)**

Windows 上的原神多账号切换工具，每个号的登录状态各存一份，点一下就换号，不用反复扫码、输密码

三种用法：双击打开小窗口、敲命令行、接进支持 MCP 的 AI 客户端

- 支持米哈游版（国服官服）和 HoYoverse 版（国际服），**B 服不支持**
- 登录状态只存在你自己电脑上，用 Windows 自带的方式加密，换电脑或换 Windows 用户都解不开
- 不联网，不问密码，不读写游戏内存，不注入游戏

> [!WARNING]
> **有封号风险，自己承担**：这不是官方工具，用第三方工具可能违反游戏的用户协议
>
> 同一个 Windows 用户下的程序都能解开存好的登录状态，所以电脑中毒、和别人共用同一个 Windows 用户，都有被盗号的可能

本项目与米哈游、HoYoverse 官方无关

## 安装

在 PowerShell 里敲几行命令就行

1. 点本页右上角的 **Code → Download ZIP**，解压
2. 进到能看到 `tools` 的那一层，按住 Shift 点右键，选“在终端中打开”
3. 下载官方的 Node.js 程序文件，版本要一样，安装时会核对：

   ```powershell
   curl.exe -Lo node.exe https://nodejs.org/dist/v26.15.0/win-x64/node.exe
   ```

4. 安装：

   ```powershell
   .\node.exe tools\install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher" --node node.exe
   ```

5. 打开 `Apps\GenshinAccountSwitcher` 文件夹，双击 **`切换账号.cmd`**

别装在 AppData、OneDrive 或源码文件夹里，装好后解压出来的源码可以删掉

**更新**：关掉切号窗口和接了切号工具的 AI 客户端，照 1、2 步下载新源码、打开终端，运行这一句，存过的号不会动：

```powershell
& "$env:USERPROFILE\Apps\GenshinAccountSwitcher\node\node.exe" tools\install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher"
```

它说 node.exe 版本不对时，再做一遍第 3、4 步

## 使用

- **存第一个号**：先在游戏里登录，进到大世界，再打开切号窗口，它会问你要不要存
- **加新号**：点“加新号”，照提示在游戏里登录，进到大世界就自动存好，不想加了直接关掉游戏
- **切号**：点那个号的“切换”，游戏开着会先问你，同意了才关
- **不想让 AI 碰的号**：点“⋯ → 开启保护”

切号后，游戏自己的账号选择框里只剩当前这个号，别慌，号没丢，用这个工具切就行

**HoYoverse 版别装在 `C:\Program Files`**，那里的文件改不了，切不了号；同一个通行证在几个服务器都有角色的，进游戏前看一眼服务器对不对；几个 Windows 用户别共用一份 HoYoverse 版游戏，会把号存混，要各装一份

### 每次都弹权限框？

原神要管理员权限，所以关游戏、开游戏时 Windows 会问你；点窗口最下面的“不再弹框”就能省掉，但会多一点安全风险，开之前先看[这一节](docs/details.md#免-uac可选)

### 在多桌面 / Windows 子会话环境中使用

同一个 Windows 用户的几个桌面共用登录状态，原神开在另一个桌面时会先拦下，免得把两个号存混，去那边退出游戏再切就行，细节看[详细说明](docs/details.md#在多桌面--windows-子会话环境中使用)

### 命令行和 AI 客户端

命令看[这里](docs/details.md#命令行)，接 AI 客户端看[这里](docs/details.md#接进-ai-客户端)，接上就等于允许 AI 切号

## 卸载

先在切号窗口最下面停用“不再弹框”；启用过账号执行器的，再运行 `accounts runner off`（见[命令行](docs/details.md#命令行)）；最后删掉整个 `GenshinAccountSwitcher` 文件夹，存过的登录状态也会一起删掉

## 反馈

直接提 [Issues](https://github.com/Ibenlau/genshin-account-switcher/issues)，写清遇到了什么，国际服和多桌面的问题也一样提；内容是公开的，**别贴 `data` 文件夹里的任何文件**，也别贴 UID、手机号、邮箱

原理、错误码和测试方法都在[详细说明](docs/details.md)里

## 许可证

[GPL-3.0](LICENSE)

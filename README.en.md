# Genshin Account Switcher

**[简体中文](README.md)**

A Genshin Impact account switcher for Windows. It saves the sign-in state of each account, so you can switch with one click instead of signing in again.

Use it as a small window, from the command line, or from an AI client that supports MCP.

- Works with the miHoYo version (mainland China) and the HoYoverse version (global). **The Bilibili version is not supported.**
- Sign-in states stay on your PC, encrypted by Windows. They can't be decrypted on another PC or by another Windows user.
- It doesn't go online, never asks for your password, doesn't read or write game memory, and doesn't inject into the game.

> [!WARNING]
> **There is a risk to your account, and you take it yourself.** This is not an official tool. Using third-party tools may break the game's terms of service, and your account could be banned.
>
> Any program running as your Windows user can also decrypt the saved sign-in states. Malware, or someone sharing your Windows user, could take over your accounts.

This project is not affiliated with miHoYo or HoYoverse.

## Install

A few commands in PowerShell will do.

1. Click **Code → Download ZIP** at the top right of this page and extract it.
2. In the extracted folder (the one that contains `tools`), hold Shift, right-click and choose “Open in Terminal”.
3. Download the official Node.js executable. It has to be this version; the setup checks it:

   ```powershell
   curl.exe -Lo node.exe https://nodejs.org/dist/v26.15.0/win-x64/node.exe
   ```

4. Install:

   ```powershell
   .\node.exe tools\install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher" --node node.exe
   ```

5. Open the `Apps\GenshinAccountSwitcher` folder and double-click **`Switch-Account.cmd`**.

Don't install it in AppData, OneDrive or the source folder; the setup refuses that. You can delete the extracted source afterwards.

**To update**, close the switcher window and any AI client connected to it. Download the new source and open a terminal there (steps 1 and 2), then run this. Your saved accounts are not touched.

```powershell
& "$env:USERPROFILE\Apps\GenshinAccountSwitcher\node\node.exe" tools\install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher"
```

If it says node.exe is the wrong version, do steps 3 and 4 again.

## Use

- **Save your first account**: sign in to the game and enter the open world, then open the switcher. It offers to save the account.
- **Add an account**: click “Add account” and sign in to the game as told. It is saved once you are in the open world. To cancel, just close the game.
- **Switch**: click “Switch” on an account. If the game is running, it asks before closing it.
- **Keep AI away from an account**: click “⋯” → “Protect”.

After switching with this tool, the game's own account list only shows the current account. Nothing is lost; use this tool to switch back.

**Don't install the HoYoverse version in `C:\Program Files`.** Files there can't be changed, so switching won't work. If one HoYoverse account has characters on several servers, check the server before you enter the game. Windows users on the same PC must not share one copy of the HoYoverse version, or their accounts get mixed up; install one copy for each.

### Multiple desktops and Windows child sessions

Desktops of the same Windows user share the sign-in state. If Genshin Impact is open on another one, the tool refuses to switch, because the two accounts would get mixed up. Quit the game there first.

### More

Details, command line, error codes, the option to skip Windows permission prompts, and how to connect an AI client are in [docs/details.md](docs/details.md) (Chinese only).

## Remove it

Turn off the option that skips permission prompts at the bottom of the switcher window. If you enabled the account runner, run `accounts runner off` too (see the details). Then delete the `GenshinAccountSwitcher` folder. This also deletes all saved sign-in states.

## Feedback

Open an [issue](https://github.com/Ibenlau/genshin-account-switcher/issues); everyone can read it. **Never post any file from the `data` folder**, and don't post UIDs, phone numbers or email addresses.

Reports about the global version and multiple desktops are just as welcome.

## License

[GPL-3.0](LICENSE)

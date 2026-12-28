# Genshin Account Switcher

**[简体中文](README.md)**

Do you take turns between several Genshin Impact accounts? This tool saves the sign-in state of each account, so you can switch with one click instead of signing in again.

- Works with the miHoYo version (mainland China) and the HoYoverse version (global). **The Bilibili version is not supported.**
- Windows only.
- Sign-in states stay on your PC, encrypted by Windows. They can't be decrypted on another PC or by another Windows user.
- It doesn't go online, never asks for your password, doesn't read or write game memory, and doesn't inject into the game.

> [!WARNING]
> **There is a risk to your account, and you take it yourself.** This is not an official tool. Using third-party tools may break the game's terms of service, and your account could be banned.
>
> Any program running as your Windows user can also decrypt the saved sign-in states. Malware, or someone sharing your Windows user, could take over your accounts.

This project is not affiliated with miHoYo, HoYoverse or the official BetterGI project.

## Install

There is only source code for now, no installer, so you need to run a few commands in PowerShell.

1. Click **Code → Download ZIP** at the top right of this page and extract it.
2. In the extracted folder (the one that contains `tools`), hold Shift, right-click and choose “Open in Terminal”.
3. Download the official Node.js executable. It has to be this version; the setup checks it:

   ```powershell
   Invoke-WebRequest https://nodejs.org/dist/v26.15.0/win-x64/node.exe -OutFile node.exe
   ```

4. Install:

   ```powershell
   .\node.exe tools\install.mjs --target "$env:USERPROFILE\Apps\GenshinAccountSwitcher" --node node.exe
   ```

5. Open the `Apps\GenshinAccountSwitcher` folder and double-click **`Switch-Account.cmd`**.

Don't install it in AppData, OneDrive or the source folder; the setup refuses that. You can delete the extracted source afterwards.

**To update**, close the switcher window, download the new source and repeat steps 1 to 4. Your saved accounts are not touched.

## Use

- **Save your first account**: sign in to the game and enter the open world, then open the switcher. It offers to save the account.
- **Add an account**: click “Add account” and sign in to the game as told. It is saved once you are in the open world. To cancel, just close the game.
- **Switch**: click “Switch” on an account. If the game is running, it asks before closing it.
- **Keep AI away from an account**: click “⋯” → “Protect”.

After switching with this tool, the game's own account list only shows the current account. Nothing is lost; use this tool to switch back.

**Don't install the HoYoverse version in `C:\Program Files`.** Files there can't be changed, so switching won't work. If one HoYoverse account has characters on several servers, check the server before you enter the game.

If Genshin Impact is open in BetterGI's virtual desktop, the tool refuses to switch on the main desktop, because the two accounts would get mixed up. Quit the game there first.

Details, command line, error codes, the option to skip Windows permission prompts, and how to connect an AI client are in [docs/details.md](docs/details.md) (Chinese only).

## How far it has been tested

- Switching on the miHoYo version has been used the most in the real game.
- The global version and adding accounts have been tried less, and not again since the tool was split from BetterGI-MCP.
- Detecting the game in the virtual desktop has only been tested offline.

## Remove it

Turn off the option that skips permission prompts at the bottom of the switcher window. If you enabled the account runner, run `accounts runner off` too (see the details). Then delete the `GenshinAccountSwitcher` folder. This also deletes all saved sign-in states.

## Feedback

Open an [issue](https://github.com/Ibenlau/genshin-account-switcher/issues); everyone can read it. **Never post any file from the `data` folder**, and don't post UIDs, phone numbers or email addresses.

## License

[GPL-3.0](LICENSE). It started as part of [BetterGI-MCP](https://github.com/Ibenlau/BetterGI-MCP).

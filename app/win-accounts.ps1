# Windows helper for the account switcher. Reads one JSON object from stdin, prints exactly one JSON line.
# serve: stay open and answer one JSON request per line, until stdin closes (see ps.mjs). Only for steps that never wait.
# Secrets travel only through stdin/stdout as Base64, never on the command line.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 scripts without a BOM. Node escapes non-ASCII in stdin as \uXXXX.
# Steps that need admin rights go through Invoke-Elevated and answer by exit code.
param(
    [Parameter(Mandatory)][ValidateSet('serve', 'read', 'write', 'procs', 'session', 'protect', 'unprotect', 'hyp', 'start', 'front', 'close',
        'isolation', 'task-query', 'task-run', 'runner-install', 'runner-uninstall', 'uacfree')][string] $Action
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

function Write-Result($Object) { [Console]::Out.WriteLine(($Object | ConvertTo-Json -Depth 5 -Compress)) }

function Get-Game([string] $ProcessName) {
    $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session })
}

# Sessions of this Windows user. Another desktop of the same user (a child session, for example) shares HKCU and the game files,
# so a game there uses the same login. A session of another user has its own HKCU, which is enough for the miHoYo version. The HoYoverse version
# keeps its login in the game folder: users who share one copy of the game do get mixed up, and nothing here can tell. docs/details.md says so.
function Initialize-Sessions {
    if ('BgiWts' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BgiWts {
  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WTSQuerySessionInformation(IntPtr server, int session, int info, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
  [DllImport("kernel32.dll")] public static extern int WTSGetActiveConsoleSessionId();
  static string Query(int session, int info) {
    IntPtr buffer; int bytes;
    if (!WTSQuerySessionInformation(IntPtr.Zero, session, info, out buffer, out bytes)) return null;
    try { return Marshal.PtrToStringUni(buffer); } finally { WTSFreeMemory(buffer); }
  }
  // 7: domain, 5: user name. Null when Windows does not tell
  public static string User(int session) {
    string domain = Query(session, 7), name = Query(session, 5);
    return domain == null || name == null ? null : domain + "\\" + name;
  }
}
'@
}
# Games this user has open on another desktop. When Windows does not say whose session it is, count it: refusing is safe, mixing up logins is not
function Get-GameElsewhere([string] $ProcessName) {
    $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $others = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -ne $session })
    if ($others.Count -eq 0) { return }
    Initialize-Sessions
    $me = [BgiWts]::User($session)
    foreach ($p in $others) {
        $owner = [BgiWts]::User($p.SessionId)
        if ($null -eq $me -or $null -eq $owner -or $owner -ieq $me) { $p }
    }
}

# Ask the window to close (the game saves and quits), wait, then force. Returns none / graceful / forced.
function Close-Game([string] $ProcessName, [int] $Grace) {
    $procs = Get-Game $ProcessName
    if ($procs.Count -eq 0) { return 'none' }
    foreach ($p in $procs) { try { [void]$p.CloseMainWindow() } catch {} }
    $deadline = (Get-Date).AddSeconds($Grace)
    while ((Get-Date) -lt $deadline -and (Get-Game $ProcessName).Count -gt 0) { Start-Sleep -Milliseconds 500 }
    $left = Get-Game $ProcessName
    if ($left.Count -eq 0) { return 'graceful' }
    foreach ($p in $left) { try { $p.Kill() } catch {} }
    foreach ($p in $left) { try { [void]$p.WaitForExit(10000) } catch {} }
    if ((Get-Game $ProcessName).Count -gt 0) { throw 'game still running after kill' }
    return 'forced'
}

$CloseCodes = @{ none = 10; graceful = 11; forced = 12 }
$TaskFolder = '\BetterGI-MCP\' # name used by early versions; kept, so tasks set up then still work

# Run a piece of script elevated via the UAC prompt and wait. Returns the exit code, or $null when the user cancels (Win32 1223).
# The whole script travels in the command itself, no file is run. Comment lines and indents are left out and the rest is compressed:
# a command line can have 32,767 characters. PowerShell and its modules come from Windows only.
function Invoke-Elevated([string] $Script, [string] $Arguments = '') {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($Script -replace '(?m)^[ \t]*(#.*)?\r?\n|^[ \t]+', ''))
    $packed = New-Object IO.MemoryStream
    $deflate = New-Object IO.Compression.DeflateStream $packed, ([IO.Compression.CompressionLevel]::Optimal)
    $deflate.Write($bytes, 0, $bytes.Length)
    $deflate.Dispose()
    # In double quotes on the command line, so only single quotes inside
    $command = '$env:PSModulePath = $PSHOME + ''\Modules''; $ErrorActionPreference = ''Stop''; $s = [IO.MemoryStream][Convert]::FromBase64String(''' + [Convert]::ToBase64String($packed.ToArray()) +
        '''); & ([scriptblock]::Create((New-Object IO.StreamReader (New-Object IO.Compression.DeflateStream $s, ([IO.Compression.CompressionMode]''Decompress''))).ReadToEnd())) ' + $Arguments
    $si = New-Object System.Diagnostics.ProcessStartInfo
    $si.FileName = [Environment]::SystemDirectory + '\WindowsPowerShell\v1.0\powershell.exe'
    $si.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "' + $command + '"'
    $si.Verb = 'runas'
    $si.UseShellExecute = $true
    $si.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    try { $p = [System.Diagnostics.Process]::Start($si) } catch {
        $e = $_.Exception
        while ($null -ne $e -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException }
        if ($null -ne $e -and $e.NativeErrorCode -eq 1223) { return $null }
        throw
    }
    $p.WaitForExit()
    return $p.ExitCode
}

# Returns the result as a hashtable. Messages of the errors it throws come from the registry/DPAPI APIs and never contain the payload.
function Invoke-Action([string] $Name, $in) {
    # Never change this text: every saved account was encrypted with it
    $entropy = [Text.Encoding]::UTF8.GetBytes('BetterGI-MCP/accounts/v1')
    switch ($Name) {
        'read' {
            # HKCU only. Missing key or value -> null. Binary comes back as raw bytes, never as text.
            $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($in.key)
            if ($null -eq $key) { return @{ entry = $null } }
            try {
                if ($key.GetValueNames() -notcontains $in.name) { return @{ entry = $null } }
                $kind = $key.GetValueKind($in.name)
                $value = $key.GetValue($in.name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                if ($kind -eq [Microsoft.Win32.RegistryValueKind]::Binary) {
                    return @{ entry = @{ kind = 'binary'; b64 = [Convert]::ToBase64String([byte[]]$value) } }
                } elseif ($kind -eq [Microsoft.Win32.RegistryValueKind]::DWord) {
                    return @{ entry = @{ kind = 'dword'; value = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$value), 0) } }
                } else {
                    return @{ entry = @{ kind = 'other' } }
                }
            } finally { $key.Close() }
        }
        'write' {
            $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($in.key)
            try {
                if ($null -eq $in.entry) {
                    $key.DeleteValue($in.name, $false)
                } elseif ($in.entry.kind -eq 'binary') {
                    $key.SetValue($in.name, [byte[]][Convert]::FromBase64String($in.entry.b64), [Microsoft.Win32.RegistryValueKind]::Binary)
                } elseif ($in.entry.kind -eq 'dword') {
                    $key.SetValue($in.name, [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$in.entry.value), 0), [Microsoft.Win32.RegistryValueKind]::DWord)
                } else { throw "unsupported kind: $($in.entry.kind)" }
            } finally { $key.Close() }
            return @{ ok = $true }
        }
        'procs' {
            # pids: on this desktop, the ones close can close. elsewhere: this user's, on another desktop
            $pids = @(Get-Game $in.name | ForEach-Object { $_.Id })
            return @{ pids = $pids; elsewhere = @(Get-GameElsewhere $in.name | ForEach-Object { $_.Id }) }
        }
        'session' {
            Initialize-Sessions
            return @{ console = ([System.Diagnostics.Process]::GetCurrentProcess().SessionId -eq [BgiWts]::WTSGetActiveConsoleSessionId()) }
        }
        { $_ -in 'protect', 'unprotect' } {
            Add-Type -AssemblyName System.Security
            $bytes = [Convert]::FromBase64String($in.b64)
            $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
            $out = if ($Name -eq 'protect') { [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope) }
                   else { [Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope) }
            return @{ b64 = [Convert]::ToBase64String($out) }
        }
        'hyp' {
            # Official launcher (CN: miHoYo Launcher, global: HoYoPlay) install folder from its uninstall entry (HKLM, read only). Missing -> null.
            $path = $null
            foreach ($view in 'Registry64', 'Registry32') {
                $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', $view)
                $k = $base.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\' + $in.key)
                if ($null -ne $k) { $path = $k.GetValue('InstallPath'); $k.Close() }
                $base.Close()
                if ($path) { break }
            }
            return @{ path = $path }
        }
        'start' {
            # ShellExecute, so the game's UAC manifest is honoured. User cancelling UAC is Win32 error 1223.
            $si = New-Object System.Diagnostics.ProcessStartInfo
            $si.FileName = $in.exe
            $si.WorkingDirectory = $in.cwd
            $si.UseShellExecute = $true
            if ($in.args) { $si.Arguments = $in.args }
            $cancelled = $false
            $started = $null
            try { $started = [System.Diagnostics.Process]::Start($si) } catch {
                $e = $_.Exception
                while ($null -ne $e -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException }
                if ($null -ne $e -and $e.NativeErrorCode -eq 1223) { $cancelled = $true } else { throw }
            }
            $id = $null
            if ($null -ne $started) { $id = $started.Id }
            return @{ cancelled = $cancelled; id = $id }
        }
        'front' {
            # Right after we launched the game: wait for its window and bring it to the front.
            # Windows refuses SetForegroundWindow from a background process, unless that process made the last input,
            # hence the tap of 0xE8, a key code that is assigned to nothing.
            if ($in.name -notmatch '^[A-Za-z0-9_]+$') { throw 'bad process name' }
            Add-Type -Namespace BgiAccounts -Name Front -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
'@
            $front = $false
            $tries = 0
            $deadline = (Get-Date).AddSeconds([int]$in.waitSec)
            while ((Get-Date) -lt $deadline -and $tries -lt 3) {
                $h = [IntPtr]::Zero
                foreach ($p in (Get-Game $in.name)) { if ($p.MainWindowHandle -ne [IntPtr]::Zero) { $h = $p.MainWindowHandle } }
                if ($h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 300; continue }
                if ([BgiAccounts.Front]::GetForegroundWindow() -ne $h) {
                    $tries++
                    [BgiAccounts.Front]::keybd_event(0xE8, 0, 0, [UIntPtr]::Zero)
                    [BgiAccounts.Front]::keybd_event(0xE8, 0, 2, [UIntPtr]::Zero)
                    [void][BgiAccounts.Front]::SetForegroundWindow($h)
                }
                # Other windows may still take the focus back while the game starts
                Start-Sleep -Milliseconds 1000
                if ([BgiAccounts.Front]::GetForegroundWindow() -eq $h) { $front = $true; break }
            }
            return @{ front = $front }
        }
        'close' {
            # The game runs elevated: from normal rights its close message is dropped and Kill is denied.
            # So unless we are already admin, do just this step elevated (one UAC prompt).
            if ($in.name -notmatch '^[A-Za-z0-9_]+$') { throw 'bad process name' }
            $grace = [int]$in.graceSec
            if ((Get-Game $in.name).Count -eq 0) { return @{ cancelled = $false; method = 'none'; elevated = $false } }
            $principal = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
            if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
                return @{ cancelled = $false; method = (Close-Game $in.name $grace); elevated = $false }
            }
            $codes = ($CloseCodes.Keys | ForEach-Object { $_ + ' = ' + $CloseCodes[$_] }) -join '; '
            $code = Invoke-Elevated @"
function Get-Game { ${function:Get-Game} }
function Close-Game { ${function:Close-Game} }
try { exit @{ $codes }[(Close-Game '$($in.name)' $grace)] } catch { exit 20 }
"@
            if ($null -eq $code) { return @{ cancelled = $true } }
            $method = $null
            foreach ($k in $CloseCodes.Keys) { if ($CloseCodes[$k] -eq $code) { $method = $k } }
            if ($null -eq $method) { throw ('closing helper failed, exit code ' + $code) }
            return @{ cancelled = $false; method = $method; elevated = $true }
        }
        'isolation' {
            # MSIX clients (e.g. Claude desktop) give their child processes a private copy of HKCU.
            # The child itself may report no package identity, so walk up the ancestors and look for one that has it.
            if (-not ('BgiPkg' -as [type])) { Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class BgiPkg {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetPackageFullName(IntPtr h, ref uint len, StringBuilder name);
  public static string Of(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return null;
    try { uint len = 256; var sb = new StringBuilder(256); return GetPackageFullName(h, ref len, sb) == 0 ? sb.ToString() : null; }
    finally { CloseHandle(h); }
  }
}
'@ }
            # One process snapshot, walked in memory. A parent created after its child means the PID was reused: stop there.
            $all = @{}
            foreach ($p in Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate) { $all[[int]$p.ProcessId] = $p }
            $id = $PID
            $found = $null
            for ($i = 0; $i -lt 32 -and $all.ContainsKey($id); $i++) {
                $found = [BgiPkg]::Of($id)
                if ($found) { break }
                $parent = [int]$all[$id].ParentProcessId
                if (-not $all.ContainsKey($parent) -or $all[$parent].CreationDate -gt $all[$id].CreationDate) { break }
                $id = $parent
            }
            return @{ package = $found }
        }
        'task-query' {
            # Our own task folder only. Missing or unreadable -> exists false.
            if ($in.name -notmatch '^[A-Za-z0-9_-]+$') { throw 'bad task name' }
            $t = Get-ScheduledTask -TaskPath $TaskFolder -TaskName $in.name -ErrorAction SilentlyContinue
            if ($null -eq $t) { return @{ exists = $false } }
            $a = @($t.Actions)[0]
            return @{ exists = $true; execute = $a.Execute; arguments = $a.Arguments; runLevel = [string]$t.Principal.RunLevel; state = [string]$t.State }
        }
        'task-run' {
            if ($in.name -notmatch '^[A-Za-z0-9_-]+$') { throw 'bad task name' }
            $ok = $true
            try { Start-ScheduledTask -TaskPath $TaskFolder -TaskName $in.name } catch { $ok = $false }
            return @{ ok = $ok }
        }
        'runner-install' {
            # Normal rights (Limited), current user, interactive session. Runs node + runner.mjs; conhost --headless keeps the console hidden.
            foreach ($p in $in.node, $in.script) {
                if (-not [IO.Path]::IsPathRooted($p) -or -not (Test-Path -LiteralPath $p -PathType Leaf) -or $p.Contains('"')) { throw "bad path: $p" }
            }
            $taskAction = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument ('--headless "' + $in.node + '" "' + $in.script + '" serve-queue') -WorkingDirectory (Split-Path -Parent $in.script)
            $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
            $settings = New-ScheduledTaskSettingsSet -MultipleInstances Parallel -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
            Register-ScheduledTask -TaskPath $TaskFolder -TaskName $in.name -Action $taskAction -Principal $principal -Settings $settings -Description 'BetterGI-MCP: runs account switching outside MSIX clients. Normal rights.' -Force | Out-Null
            return @{ ok = $true }
        }
        'runner-uninstall' {
            if ($in.name -notmatch '^[A-Za-z0-9_-]+$') { throw 'bad task name' }
            $t = Get-ScheduledTask -TaskPath $TaskFolder -TaskName $in.name -ErrorAction SilentlyContinue
            if ($null -ne $t) { Unregister-ScheduledTask -TaskPath $TaskFolder -TaskName $in.name -Confirm:$false }
            return @{ removed = ($null -ne $t) }
        }
        'uacfree' {
            # Install or remove the optional no-UAC tasks: run the content of uac-free.ps1 elevated (one UAC prompt). Inputs are re-validated there.
            if ($in.mode -notin 'Install', 'Uninstall') { throw 'bad mode' }
            if ($in.games -notmatch '^[A-Za-z0-9+/=]*$') { throw 'bad games' }
            $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            $arguments = "-Mode $($in.mode) -UserSid '$sid'"
            if ($in.games) { $arguments += " -Games '$($in.games)'" }
            $code = Invoke-Elevated ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'uac-free.ps1'))) $arguments
            if ($null -eq $code) { return @{ cancelled = $true } }
            return @{ cancelled = $false; code = $code }
        }
        default { throw "unknown action: $Name" }
    }
}

# Nothing but the last object counts, in case a cmdlet prints something on the way
function Get-Answer([string] $Name, $in) {
    try { return @(Invoke-Action $Name $in)[-1] } catch { return @{ error = $_.Exception.Message } }
}

if ($Action -eq 'serve') {
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        $request = $line | ConvertFrom-Json
        $result = Get-Answer $request.action $request.input
        $result.id = $request.id
        Write-Result $result
    }
} else {
    $result = Get-Answer $Action ([Console]::In.ReadToEnd() | ConvertFrom-Json)
    Write-Result $result
    if ($result.error) { exit 1 }
}

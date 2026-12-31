# Optional "no UAC prompt" mode for closing and starting the game. Runs elevated (one UAC prompt), started by win-accounts.ps1 'uacfree',
# which passes this whole file inside the command.
# Install: for each game, two scheduled tasks under \BetterGI-MCP\ with RunLevel Highest, each doing ONE fixed thing:
#   GameClose-<biz>  close the game exe registered here (matched by full path, current session only)
#   GameStart-<biz>  start the game exe registered here, with the launch arguments registered here
# A task passes two fixed words, the action and the game. The exe path, arguments and certificate are read from game-control.json,
# written at install time.
# Only the official games are accepted: file name, valid signature, and the company named in the certificate ($Official).
# Launch arguments: only the window and display options ($SafeArgs). Unity's -logFile, for one, writes any file it is told to.
# Start also checks the exe's Authenticode signature against the certificate recorded at install, so a replaced
# game file is not started elevated. The exe is held open (others may only read) from the check until it has started.
# DLLs next to the exe are not checked, see docs/details.md.
# Paths with a link in them are refused: whoever owns the link could point it elsewhere between the check and the start.
# The user's own environment variables reach the tasks, and .NET reads some of them before the first line of a script runs. So a task
# starts game-control.cmd ($Launcher), which is not .NET: it puts them right, then starts PowerShell. See docs/details.md for what is left.
# The control files live in %ProgramData%\BetterGI-MCP, writable only by Administrators and SYSTEM (users: read and execute).
# Everyone may create things in %ProgramData%, so the folder is made together with its permissions, and only a folder that has
# exactly those is emptied. A link in its place is removed without touching what it points to; anything else is left alone.
# The tasks' security descriptors allow the user to read and run them, not to change them.
# Uninstall removes the Game* tasks and that folder. The normal-rights AccountsRunner task is not touched here.
# Check only validates the game list (no admin needed, changes nothing); used by the tests.
# Exit codes: 0 ok, 2 not elevated, 3 elevated as a different user, 4 game or arguments not accepted, 5 failed,
# 6 the folder has something in it and was not made by this script, 7 the game is not on a local drive or a link is in its path.
# ASCII only (Windows PowerShell 5.1).
param(
    [Parameter(Mandatory)][ValidateSet('Install', 'Uninstall', 'Check')][string] $Mode,
    [string] $UserSid,
    [string] $Games
)
$ErrorActionPreference = 'Stop'
# Paths come from Windows: the user's own environment variables also reach elevated programs. Looking up ProgramData uses SystemDrive
$System = [Environment]::SystemDirectory
$env:SystemDrive = $System.Substring(0, 2)
$Root = [Environment]::GetFolderPath('CommonApplicationData') + '\BetterGI-MCP'
$Folder = '\BetterGI-MCP\'
# Process name, and the organization in the signing certificate
$Official = @{ hk4e_cn = 'YuanShen', 'miHoYo Co.,Ltd.'; hk4e_global = 'GenshinImpact', 'COGNOSPHERE PTE. LTD.' }
# Same list as SAFE_ARGS in service.mjs
$SafeArgs = '^( *-(popupwindow|screen-(width|height) [0-9]{3,5}|screen-fullscreen [01]|window-mode (exclusive|borderless)|monitor [0-9]{1,2})(?= |$))* *\z'
# The folder: owner Administrators, nothing inherited; Administrators and SYSTEM full, Users read and execute
$Rights = New-Object Security.AccessControl.DirectorySecurity
$Rights.SetSecurityDescriptorSddlForm('O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)')

# First line of defence of the tasks. "/d" on the task's cmd skips the AutoRun commands from the user's registry.
# Never run a command inside for /f here: that starts another cmd, without /d.
# 0 instead of empty: .NET only loads a profiler when this is 1, and an empty one counts as not set.
$Launcher = @'
@echo off
set "COR_ENABLE_PROFILING=0"
for %%v in (COR_PROFILER COR_PROFILER_PATH COR_PROFILER_PATH_32 COR_PROFILER_PATH_64 COMPLUS_ProfAPI_ProfilerCompatibilitySetting COMPLUS_Version COMPLUS_InstallRoot COMPLUS_DefaultVersion COMPLUS_ApplicationMigrationRuntimeActivationConfigPath DEVPATH) do set "%%v="
set "SystemDrive={drive}"
set "SystemRoot={windows}"
set "windir={windows}"
set "ComSpec={system}\cmd.exe"
set "PATH={system};{windows};{system}\Wbem"
set "PATHEXT=.COM;.EXE;.BAT;.CMD"
set "PSModulePath={system}\WindowsPowerShell\v1.0\Modules"
set "PSModuleAnalysisCachePath=nul"
"{system}\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0game-control.ps1" -Action %1 -Game %2
'@

$ControlScript = @'
# Installed by BetterGI-MCP (no-UAC mode). Runs elevated from a scheduled task. Does one of two fixed things to one fixed exe.
param(
    [Parameter(Mandatory)][ValidateSet('Close', 'Start')][string] $Action,
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9_]{1,20}\z')][string] $Game
)
$env:PSModulePath = $PSHOME + '\Modules'
$ErrorActionPreference = 'Stop'
$g = ([IO.File]::ReadAllText($PSScriptRoot + '\game-control.json') | ConvertFrom-Json).games.$Game
if (-not $g) { exit 4 }
$Process = $g.process
$Exe = $g.exe
if ($Exe -notmatch '^[A-Za-z]:[\\/]' -or -not (Test-Path -LiteralPath $Exe -PathType Leaf) -or ([IO.Path]::GetFileName($Exe) -ine ($Process + '.exe'))) { exit 4 }
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
# Asked through WMI: for a running game Get-Process gives an empty Path, even to an administrator
function Get-Here { @(Get-CimInstance Win32_Process -Filter ("Name='" + $Process + ".exe' AND SessionId=" + $session)) }
function Get-Mine { @(Get-Here | Where-Object { $_.ExecutablePath -ieq $Exe } | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }) }
$method = 'none'
if ($Action -eq 'Close') {
    try {
        $procs = Get-Mine
        if ($procs.Count -gt 0) {
            foreach ($p in $procs) { try { [void]$p.CloseMainWindow() } catch {} }
            $deadline = (Get-Date).AddSeconds(15)
            while ((Get-Date) -lt $deadline -and (Get-Mine).Count -gt 0) { Start-Sleep -Milliseconds 500 }
            $left = Get-Mine
            $method = 'graceful'
            if ($left.Count -gt 0) {
                foreach ($p in $left) { try { $p.Kill() } catch {} }
                foreach ($p in $left) { try { [void]$p.WaitForExit(10000) } catch {} }
                $method = 'forced'
            }
        } elseif (@(Get-Here | Where-Object { -not $_.ExecutablePath }).Count -gt 0) {
            # Something with this name runs here and Windows does not say from where. Not closed: the name alone proves nothing
            $method = 'unreadable'
        }
    } catch { $method = 'failed' }
} else {
    $method = 'failed'
    $hold = $null
    try {
        # Nobody can write, rename or delete the exe while this is open
        $hold = [IO.File]::Open($Exe, 'Open', 'Read', 'Read')
        # While it is open the folders above it cannot be renamed either. Only a link could still change where the path leads
        for ($d = $Exe; $d; $d = [IO.Path]::GetDirectoryName($d)) { if ([IO.File]::GetAttributes($d) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' } }
        $sig = Get-AuthenticodeSignature -LiteralPath $Exe
        if (-not $g.signer -or $sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $g.signer) { $method = 'signature_mismatch' }
        elseif ((Get-Mine).Count -gt 0) { $method = 'already_running' }
        else {
            # Exactly this file. Through the shell, what opens an .exe would be looked up in the user's own registry
            $si = New-Object Diagnostics.ProcessStartInfo $Exe, ([string]$g.args)
            $si.WorkingDirectory = [IO.Path]::GetDirectoryName($Exe)
            $si.UseShellExecute = $false
            [void][Diagnostics.Process]::Start($si)
            $method = 'started'
        }
    } catch {} finally { if ($hold) { $hold.Dispose() } }
}
$status = @{ action = $Action; process = $Process; method = $method; at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress
Set-Content -LiteralPath (Join-Path $PSScriptRoot ('status\' + $Action + '-' + $Process + '.json')) -Value $status -Encoding ASCII
'@

function Lock-Task([string] $Name) {
    # Administrators and SYSTEM: full. The user: read and run (FRFX), no write.
    $svc = New-Object -ComObject 'Schedule.Service'
    $svc.Connect()
    $task = $svc.GetFolder($Folder.TrimEnd('\')).GetTask($Name)
    $task.SetSecurityDescriptor('D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;FRFX;;;' + $UserSid + ')', 0)
}

# Made by this script: a real folder, not a link, with exactly those rights. Only administrators can make or change one like that
function Test-Ours {
    if ([IO.File]::GetAttributes($Root) -band [IO.FileAttributes]::ReparsePoint) { return $false }
    # Earlier versions set the rights afterwards, which adds "AI" and changes nothing else
    $now = [IO.Directory]::GetAccessControl($Root).GetSecurityDescriptorSddlForm('Owner, Access').Replace('D:PAI(', 'D:P(')
    return $now -eq $Rights.GetSecurityDescriptorSddlForm('Owner, Access')
}

# Tasks first: if one cannot be removed this throws and the protected folder stays, so nobody else can put a script there
function Remove-Installed {
    $old = @(Get-ScheduledTask -TaskPath $Folder -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like 'Game*' })
    foreach ($t in $old) { Unregister-ScheduledTask -TaskPath $Folder -TaskName $t.TaskName -Confirm:$false }
    if (-not (Test-Path -LiteralPath $Root)) { return }
    if (Test-Ours) { [IO.Directory]::Delete($Root, $true); return }
    # Not recursive: takes a link or an empty folder away, fails if there is anything in it
    try { [IO.Directory]::Delete($Root) } catch { exit 6 }
}

# Thumbprint of the signing certificate if the signature is valid and by $Company, otherwise nothing
function Get-Signer([string] $Exe, [string] $Company) {
    $sig = Get-AuthenticodeSignature -LiteralPath $Exe
    if ($sig.Status -ne 'Valid') { return }
    $cert = $sig.SignerCertificate
    # One part of the name per line: a comma inside a part cannot pass for the next one
    $org = @($cert.SubjectName.Decode('UseNewLines, DoNotUseQuotes') -split '\r?\n' -like 'O=*')
    if ($org.Count -ne 1 -or $org[0] -cne ('O=' + $Company)) { return }
    # The user can make Windows trust a certificate for their account without being administrator. Here only the machine's list counts
    $chain = New-Object Security.Cryptography.X509Certificates.X509Chain $true
    $chain.ChainPolicy.RevocationMode = 'NoCheck'
    $chain.ChainPolicy.VerificationFlags = 'IgnoreNotTimeValid'
    try { $chain.ChainPolicy.ExtraStore.Import($Exe) } catch {}
    if ($chain.Build($cert)) { $cert.Thumbprint }
}

$changing = $false
try {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($Mode -ne 'Check' -and -not (New-Object Security.Principal.WindowsPrincipal $me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 2 }
    # Windows PowerShell 5.1 returns a JSON array as one object: pipe it through to get the elements
    $list = @()
    if ($Games) { $list = @([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Games)) | ConvertFrom-Json | ForEach-Object { $_ }) }
    if ($Mode -eq 'Check') { $UserSid = $me.User.Value }

    if ($Mode -eq 'Uninstall') { Remove-Installed; exit 0 }

    # Elevated as someone else (e.g. a standard user typed an admin password): the tasks would run as the wrong user.
    if ($me.User.Value -ne $UserSid) { exit 3 }
    if ($list.Count -eq 0) { exit 4 }
    foreach ($g in $list) {
        $known = $Official[[string]$g.biz]
        if (-not $known) { exit 4 }
        if ([string]$g.exe -notmatch '^[A-Za-z]:[\\/][^":*?<>|\x00-\x1f]+\z') { exit 7 }
        if (-not (Test-Path -LiteralPath $g.exe -PathType Leaf)) { exit 4 }
        if ([IO.Path]::GetFileName($g.exe) -ine ($known[0] + '.exe')) { exit 4 }
        if ([string]$g.args -notmatch $SafeArgs) { exit 4 }
        for ($d = $g.exe; $d; $d = [IO.Path]::GetDirectoryName($d)) { if ([IO.File]::GetAttributes($d) -band [IO.FileAttributes]::ReparsePoint) { exit 7 } }
        $signer = Get-Signer $g.exe $known[1]
        if (-not $signer) { exit 4 }
        $g | Add-Member -NotePropertyMembers @{ process = $known[0]; signer = $signer } -Force
    }
    if ($Mode -eq 'Check') { exit 0 }

    # Everything is checked: only now replace what was installed before
    $changing = $true
    Remove-Installed

    # The folder has its rights from the moment it exists. If somebody made one just now, this leaves theirs without an error: look again
    [void][IO.Directory]::CreateDirectory($Root, $Rights)
    if (-not (Test-Ours)) { throw 'not our folder' }
    [void][IO.Directory]::CreateDirectory($Root + '\status')
    Set-Content -LiteralPath ($Root + '\game-control.ps1') -Value $ControlScript -Encoding ASCII
    $cmd = $Root + '\game-control.cmd'
    $text = $Launcher.Replace('{system}', $System).Replace('{windows}', [IO.Path]::GetDirectoryName($System)).Replace('{drive}', $env:SystemDrive)
    Set-Content -LiteralPath $cmd -Value ($text -replace '\r?\n', "`r`n") -Encoding ASCII
    # Also read by win.mjs, to see whether the tasks fit the current game path. Written before the tasks, which need it
    $info = @{}
    foreach ($g in $list) { $info[$g.biz] = @{ process = $g.process; exe = $g.exe; args = [string]$g.args; signer = $g.signer; version = 2 } }
    $json = @{ games = $info; installed_at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Depth 4 -Compress
    Set-Content -LiteralPath ($Root + '\game-control.json') -Value $json -Encoding UTF8

    # conhost --headless: no console window flashes up
    $conhost = $System + '\conhost.exe'
    $principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    foreach ($g in $list) {
        foreach ($do in 'Close', 'Start') {
            $name = 'Game' + $do + '-' + $g.biz
            $action = New-ScheduledTaskAction -Execute $conhost -Argument ('--headless "' + $System + '\cmd.exe" /d /c "' + $cmd + '" ' + $do + ' ' + $g.biz)
            Register-ScheduledTask -TaskPath $Folder -TaskName $name -Action $action -Principal $principal -Settings $settings -Description 'BetterGI-MCP no-UAC mode: one fixed action on the registered game exe.' -Force | Out-Null
            Lock-Task $name
        }
    }
    exit 0
} catch {
    # Do not leave half of it behind
    if ($changing) { try { Remove-Installed } catch {} }
    exit 5
}

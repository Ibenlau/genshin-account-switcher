# Optional "no UAC prompt" mode for closing and starting the game. Runs elevated (one UAC prompt), started by win-accounts.ps1 'uacfree',
# which passes this whole file inside the command.
# Install: for each game, two scheduled tasks under \BetterGI-MCP\ with RunLevel Highest, each doing ONE fixed thing:
#   GameClose-<biz>  close the game exe registered here (matched by full path, current session only)
#   GameStart-<biz>  start the game exe registered here, with the launch arguments registered here
# Nothing is passed in when a task runs: the exe path and arguments are fixed in the task definition at install time.
# Only the official games are accepted: file name, valid signature, and the company named in the certificate ($Official).
# Launch arguments: only the window and display options ($SafeArgs). Unity's -logFile, for one, writes any file it is told to.
# Start also checks the exe's Authenticode signature against the certificate recorded at install, so a replaced
# game file is not started elevated. The exe is held open (others may only read) from the check until it has started.
# DLLs next to the exe are not checked, see docs/details.md.
# The control script lives in %ProgramData%\BetterGI-MCP, writable only by Administrators and SYSTEM (users: read and execute).
# Everyone may create things in %ProgramData%, so the folder is made together with its permissions, and only a folder that has
# exactly those is emptied. A link in its place is removed without touching what it points to; anything else is left alone.
# The tasks' security descriptors allow the user to read and run them, not to change them.
# Uninstall removes the Game* tasks and that folder. The normal-rights AccountsRunner task is not touched here.
# Check only validates the game list (no admin needed, changes nothing); used by the tests.
# Exit codes: 0 ok, 2 not elevated, 3 elevated as a different user, 4 game or arguments not accepted, 5 failed,
# 6 the folder has something in it and was not made by this script.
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

$ControlScript = @'
# Installed by BetterGI-MCP (no-UAC mode). Runs elevated from a scheduled task. Does one of two fixed things to one fixed exe.
param(
    [Parameter(Mandatory)][ValidateSet('Close', 'Start')][string] $Action,
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_]+$')][string] $Process,
    [Parameter(Mandatory)][string] $Exe,
    [string] $GameArgs = '',
    [ValidatePattern('^[0-9A-F]{40}$')][string] $Signer = ''
)
$env:PSModulePath = $PSHOME + '\Modules'
$ErrorActionPreference = 'Stop'
if (-not [IO.Path]::IsPathRooted($Exe) -or -not (Test-Path -LiteralPath $Exe -PathType Leaf) -or ([IO.Path]::GetFileName($Exe) -ine ($Process + '.exe'))) { exit 4 }
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
function Get-Mine { @(Get-Process -Name $Process -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session -and $_.Path -and ($_.Path -ieq $Exe) }) }
$method = 'none'
if ($Action -eq 'Close') {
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
    }
} else {
    $method = 'failed'
    $hold = $null
    try {
        # Nobody can write, rename or delete the exe while this is open
        $hold = [IO.File]::Open($Exe, 'Open', 'Read', 'Read')
        $sig = Get-AuthenticodeSignature -LiteralPath $Exe
        if (-not $Signer -or $sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $Signer) { $method = 'signature_mismatch' }
        elseif ((Get-Mine).Count -gt 0) { $method = 'already_running' }
        else {
            $start = @{ FilePath = $Exe; WorkingDirectory = (Split-Path -Parent $Exe) }
            if ($GameArgs) { $start.ArgumentList = $GameArgs }
            Start-Process @start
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
        if (-not [IO.Path]::IsPathRooted($g.exe) -or $g.exe.Contains('"') -or -not (Test-Path -LiteralPath $g.exe -PathType Leaf)) { exit 4 }
        if ([IO.Path]::GetFileName($g.exe) -ine ($known[0] + '.exe')) { exit 4 }
        if ([string]$g.args -notmatch $SafeArgs) { exit 4 }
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
    $script = $Root + '\game-control.ps1'
    Set-Content -LiteralPath $script -Value $ControlScript -Encoding ASCII

    # conhost --headless: no console window flashes up
    $conhost = $System + '\conhost.exe'
    $ps = $System + '\WindowsPowerShell\v1.0\powershell.exe'
    $principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $info = @{}
    foreach ($g in $list) {
        $common = '--headless "' + $ps + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $script + '" -Process ' + $g.process + ' -Exe "' + $g.exe + '"'
        $startArgs = $common + ' -Action Start -Signer ' + $g.signer
        if ($g.args) { $startArgs += ' -GameArgs "' + $g.args + '"' }
        foreach ($pair in @(@(('GameClose-' + $g.biz), ($common + ' -Action Close')), @(('GameStart-' + $g.biz), $startArgs))) {
            $action = New-ScheduledTaskAction -Execute $conhost -Argument $pair[1]
            Register-ScheduledTask -TaskPath $Folder -TaskName $pair[0] -Action $action -Principal $principal -Settings $settings -Description 'BetterGI-MCP no-UAC mode: one fixed action on the registered game exe.' -Force | Out-Null
            Lock-Task $pair[0]
        }
        $info[$g.biz] = @{ process = $g.process; exe = $g.exe; args = [string]$g.args }
    }
    # For display and for deciding whether the tasks fit the current game path. The tasks themselves do not read it.
    $json = @{ games = $info; installed_at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Depth 4 -Compress
    Set-Content -LiteralPath ($Root + '\game-control.json') -Value $json -Encoding UTF8
    exit 0
} catch {
    # Do not leave half of it behind
    if ($changing) { try { Remove-Installed } catch {} }
    exit 5
}

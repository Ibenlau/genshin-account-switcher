# Account panel: a small WPF window on top of accounts.mjs. Opened by the two .cmd entries.
# ASCII only: PowerShell 5.1 reads files without a BOM in the system code page. All texts are in panel-lang.json.
# It never sees credentials: every action is one "node accounts.mjs <command>" call,
# the result is JSON on stdout and "progress:<stage>" lines on stderr.
# -NoShow only defines everything; test-panel.ps1 uses it to drive the window.
param([string]$Node, [string]$Cli, [string]$Lang, [string]$DataDir, [switch]$NoShow, [switch]$Lab) # -Lab: development only, talk to a BetterGI started with --lab
$ErrorActionPreference = 'Stop'

if (-not $Cli) { $Cli = Join-Path $PSScriptRoot 'accounts.mjs' }
if (-not $DataDir) { $DataDir = Join-Path $PSScriptRoot '..\data' }
if (-not $Node) {
    $Node = Join-Path $PSScriptRoot '..\node\node.exe'
    if (-not (Test-Path -LiteralPath $Node)) { $Node = 'node' }
}

. (Join-Path $PSScriptRoot 'panel-common.ps1')

# ---------- one window per folder ----------
if (-not $NoShow) {
    Set-AppId 'GenshinAccountSwitcher'
    if (-not (Enter-Single)) { exit 0 }
}

# ---------- texts and saved choices ----------
$script:texts = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'panel-lang.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$script:prefFile = Join-Path $DataDir 'panel.json'
$script:tabs = [ordered]@{ hk4e_global = 'TabGlobal'; hk4e_cn = 'TabCn' } # in the order shown; the first one opens until the user picks
function Read-Pref {
    $pref = @{ lang = ''; game = @($script:tabs.Keys)[0]; askedSave = $false }
    try {
        $saved = [IO.File]::ReadAllText($script:prefFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($script:langs -contains $saved.lang) { $pref.lang = $saved.lang }
        if (@($script:tabs.Keys) -contains $saved.game) { $pref.game = $saved.game }
        $pref.askedSave = $saved.askedSave -eq $true
    } catch { }
    return $pref
}
$script:pref = Read-Pref

if ($script:langs -contains $Lang) { $script:lang = $Lang }
elseif ($script:pref.lang) { $script:lang = $script:pref.lang }
else { $script:lang = Get-DefaultLang ([Globalization.CultureInfo]::CurrentCulture.Name) }

function Save-Pref {
    try {
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $script:prefFile))
        $json = @{ lang = $script:lang; game = $script:pref.game; askedSave = $script:pref.askedSave } | ConvertTo-Json -Compress
        [IO.File]::WriteAllText($script:prefFile, $json, (New-Object Text.UTF8Encoding $false))
    } catch { }
}

# ---------- window ----------
# Layout and styles: panel.xaml (window) and panel-card.xaml (one account)
$xaml = Read-Xaml (Join-Path $PSScriptRoot 'panel.xaml')
$cardXaml = Read-Xaml (Join-Path $PSScriptRoot 'panel-card.xaml')
$window = [Windows.Markup.XamlReader]::Parse($xaml)
Set-WindowLook
$ui = @{}
foreach ($n in 'Main', 'TabCn', 'TabGlobal', 'LangBox', 'Banner', 'BannerText', 'BannerBtn', 'List', 'AddBtn', 'Bar', 'Status', 'Hint', 'UacRow', 'UacText', 'UacBtn', 'Overlay', 'AskTitle', 'AskText', 'AskInput', 'AskButtons') {
    $ui[$n] = $window.FindName($n)
}
$script:avatarColors = '#2B63B8', '#2E7D5B', '#A8562A', '#7A4BB0', '#A33A63', '#2B7A8C'
$script:data = $null       # last overview
$script:uac = $null        # last "uac-free status"
$script:busy = $false
$script:gameOn = $false     # the region shown is running
$script:otherOn = ''       # another region that is running: the game allows only one at a time
$script:lastRefresh = [DateTime]::MinValue
$script:closeWarned = $false
$script:lookedUnsaved = $false
$script:askedRestore = $false
$script:labArg = @(if ($Lab) { '--lab' }) # in lab mode accounts.mjs refuses to touch protected accounts

# ---------- state shown in the window ----------
function Set-Busy([bool]$On, [string]$Text = '') {
    $script:busy = $On
    $script:closeWarned = $false
    $ui.List.IsEnabled = -not $On
    foreach ($n in 'AddBtn', 'TabCn', 'TabGlobal', 'BannerBtn', 'LangBox', 'UacBtn') { $ui[$n].IsEnabled = -not $On }
    $ui.Bar.Visibility = $(if ($On) { 'Visible' } else { 'Collapsed' })
    if ($On) { Set-Status $Text }
}
function Get-ErrorText($e) {
    $s = T ('err.' + $e.code)
    if ($s -eq ('err.' + $e.code)) { return T 'err.other' @{ msg = $e.message; code = $e.code } }
    return $s.Replace('{uid}', [string]$e.details.logged_in_uid).Replace('{args}', [string]$e.details.launch_args).Replace('{dir}', [string]$e.details.points_to)
}
# No-UAC tasks are there for the region shown
function Test-NoUac { $g = $script:uac.games.($script:pref.game); return [bool]($g -and $g.tasks_present) }
function Get-StageText([string]$Stage) {
    $s = T "stage.$Stage"
    if (@('switch', 'closeAndSwitch', 'closing', 'launching') -contains $Stage -and -not (Test-NoUac)) { $s += T 'uacHint' }
    return $s
}
# HoYoverse keeps every remembered sign-in when adding, so its steps differ
function Get-AddText([string]$Key, [hashtable]$Vars = @{}) { T $(if ($script:pref.game -eq 'hk4e_global') { "${Key}Keep" } else { $Key }) $Vars }
function Get-CurrentId {
    $c = $script:data.current
    if ($c.state -eq 'matched') { return $c.account.id }
    if ($c.state -eq 'not_entered') { return $c.expected.id }
    return $null
}

function Show-Accounts {
    $ui.List.Children.Clear()
    $ui.Banner.Visibility = 'Collapsed'
    if ($null -eq $script:data) { return }
    $currentId = Get-CurrentId
    $accounts = @($script:data.accounts)
    $i = 0
    foreach ($a in $accounts) {
        $card = [Windows.Markup.XamlReader]::Parse($cardXaml)
        $f = { param($n) $card.FindName($n) }
        (& $f 'Avatar').Background = Get-Brush $script:avatarColors[$i % $script:avatarColors.Count]
        (& $f 'Letter').Text = [Globalization.StringInfo]::GetNextTextElement([string]$a.alias).ToUpper()
        (& $f 'Alias').Text = $a.alias
        (& $f 'Alias').ToolTip = $a.alias
        (& $f 'Uid').Text = $(if ($a.uid) { "UID $($a.uid)" } else { T 'noUid' })
        if ($a.last_switched_at) {
            (& $f 'Used').Text = T 'lastUsed' @{ time = ([DateTime]$a.last_switched_at).ToLocalTime().ToString('MM-dd HH:mm') }
        } else { (& $f 'Used').Visibility = 'Collapsed' }
        $isCurrent = $a.id -eq $currentId
        $badge = & $f 'Badge'
        if ($isCurrent) {
            (& $f 'BadgeText').Text = T 'current'; (& $f 'BadgeText').Foreground = Get-Brush '#0F7B0F'; $badge.Background = Get-Brush '#DFF6DD'
        } elseif ($a.status -eq 'expired') {
            (& $f 'BadgeText').Text = T 'expired'; (& $f 'BadgeText').Foreground = Get-Brush '#9D5D00'; $badge.Background = Get-Brush '#FFF4CE'
        } else { $badge.Visibility = 'Collapsed' }
        $lock = & $f 'Lock'
        if ($a.protected) { (& $f 'LockText').Text = T 'protected'; $lock.ToolTip = T 'protectTip' } else { $lock.Visibility = 'Collapsed' }
        $go = & $f 'Go'
        $go.Tag = $a
        $go.Style = $window.FindResource($(if ($isCurrent) { 'Btn' } else { 'Primary' }))
        $go.Content = $(if (-not $isCurrent) { T 'switch' } elseif ($script:gameOn) { T 'inUse' } else { T 'start' })
        $go.IsEnabled = -not ($isCurrent -and $script:gameOn)
        $go.Add_Click({ Start-Switch $this.Tag @() })
        $more = & $f 'More'
        $more.Content = [string][char]0xE712
        $more.Style = $window.FindResource('Flat')
        $more.ToolTip = T 'more'
        [Windows.Automation.AutomationProperties]::SetName($more, (T 'more'))
        $menu = New-Object Windows.Controls.ContextMenu
        $menu.Style = $window.FindResource('Menu')
        foreach ($m in @(@('rename', { Show-Rename $this.Tag }), @('relogin', { Show-Relogin $this.Tag }), @($(if ($a.protected) { 'unprotect' } else { 'protect' }), { Set-Protected $this.Tag }), @('remove', { Show-Remove $this.Tag }))) {
            $item = New-Object Windows.Controls.MenuItem
            $item.Header = T $m[0]
            $item.Style = $window.FindResource('MenuRow')
            $item.Tag = $a
            if ($m[0] -eq 'protect') { $item.ToolTip = T 'protectTip' }
            $item.Add_Click($m[1])
            [void]$menu.Items.Add($item)
        }
        $more.ContextMenu = $menu
        $more.Add_Click({ $this.ContextMenu.PlacementTarget = $this; $this.ContextMenu.IsOpen = $true })
        [void]$ui.List.Children.Add($card)
        $i++
    }
    if (-not $accounts.Count) {
        $tb = New-Object Windows.Controls.TextBlock
        $tb.Text = T 'empty'; $tb.TextWrapping = 'Wrap'; $tb.TextAlignment = 'Center'; $tb.Margin = '20,60,20,20'; $tb.Foreground = Get-Brush '#9E000000'; $tb.LineHeight = 24
        [void]$ui.List.Children.Add($tb)
    }
    $state = $script:data.current.state
    if (@('unsaved', 'unsure') -contains $state) {
        $ui.BannerText.Text = T "${state}Banner"
        $ui.BannerBtn.Content = T 'save'
        $ui.BannerBtn.Visibility = $(if ($state -eq 'unsaved') { 'Visible' } else { 'Collapsed' }) # unsure: saving would be refused
        $ui.Banner.Visibility = 'Visible'
    }
}

function Show-Texts {
    $window.Title = T 'title'
    $ui.TabCn.Content = T 'cn'
    $ui.TabGlobal.Content = T 'global'
    foreach ($game in $script:tabs.Keys) {
        $ui[$script:tabs[$game]].IsChecked = $script:pref.game -eq $game
    }
    $ui.AddBtn.Content = '+  ' + (T 'add')
    $ui.Hint.Text = T 'hint'
    $ui.UacText.Text = T $(if (-not (Test-NoUac)) { 'uacOff' } elseif ($script:uac.games.($script:pref.game).outdated) { 'uacOld' } else { 'uacOn' })
    $ui.UacBtn.Content = T $(if (Test-NoUac) { 'uacDisable' } else { 'uacEnable' })
}
# The row stays hidden until the state is known
function Update-Uac {
    Start-Cli @('uac-free', 'status') $null { param($r) if (-not $r.error) { $script:uac = $r; $ui.UacRow.Visibility = 'Visible'; Show-Texts } }
}

# Regions whose game is running now
function Get-OpenGames {
    $mine = [Diagnostics.Process]::GetCurrentProcess().SessionId
    Get-Process -Name YuanShen, GenshinImpact -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $mine } |
        ForEach-Object { if ($_.ProcessName -eq 'YuanShen') { 'hk4e_cn' } else { 'hk4e_global' } } | Select-Object -Unique
}
function Get-Other($Open) { return [string](@($Open) | Where-Object { $_ -and $_ -ne $script:pref.game } | Select-Object -First 1) }
function Get-Region([string]$Game) { return T $(if ($Game -eq 'hk4e_global') { 'global' } else { 'cn' }) }
function Get-GameText {
    if (@($script:data.current.other_desktop | Where-Object { $_ }).Count) { return T 'gameAway' }
    if ($script:gameOn) { return T 'gameOn' }
    if ($script:otherOn) { return T 'gameOther' @{ region = (Get-Region $script:otherOn) } }
    return T 'gameOff'
}
# $Message: what to leave in the status line afterwards. Without it, says whether the game is running
function Update-List([string]$Message = '', [string]$Kind = 'info') {
    Set-Busy $true $(if ($Message) { $Message } else { T 'loading' })
    if ($Message) { Set-Status $Message $Kind }
    Start-Cli @('overview', '--game', $script:pref.game) @{ Message = $Message; Kind = $Kind } {
        param($r, $c)
        Set-Busy $false
        $script:lastRefresh = [DateTime]::UtcNow
        if ($r.error) { Set-Status (Get-ErrorText $r.error) 'bad'; if ($r.error.details.can_restore) { Show-Restore }; return }
        $script:data = $r
        $script:gameOn = [bool]$r.current.is_game_running
        $script:otherOn = Get-Other $r.current.other_running
        Show-Accounts
        if (-not $c.Message) { Set-Status (Get-GameText) }
        Find-Unsaved
    }
}

# The file with the saved accounts is damaged or gone, and the previous version of it is fine. Asked once per window
function Show-Restore {
    if ($script:askedRestore) { return }
    $script:askedRestore = $true
    Show-Ask (T 'restoreTitle') (T 'restoreText') $null @(@((T 'cancel'), 'Btn', $null), @((T 'restoreGo'), 'Primary', {
        Set-Busy $true (T 'loading')
        Start-Cli (@('restore') + $script:labArg) $null {
            param($r)
            Set-Busy $false
            if ($r.error) { Set-Status (Get-ErrorText $r.error) 'bad' } else { Update-List (T 'done.storeRestored') 'ok' }
        }
    }))
}

# The two questions every closing/replacing action may need. $Ctx.Again gets ($ctx) with the agreed flags added
function Show-AskClose($Ctx) {
    $open = @(Get-OpenGames)
    $other = $(if ($open -notcontains $script:pref.game) { Get-Other $open })
    $text = $(if ($other) { T 'closeTextOther' @{ region = (Get-Region $other) } } else { T 'closeText' })
    if (-not (Test-NoUac)) { $text += "`n" + (T 'uacHint').Trim() }
    Show-Ask (T 'closeTitle') $text $Ctx @(@((T 'cancel'), 'Btn', $null), @((T 'closeGo'), 'Primary', {
        param($c) $c.Flags += '--force-close'; & $c.Again $c
    }))
}
# $Unsure: nobody can tell which account is signed in. Saving would be refused, so it is not offered
function Show-AskUnsaved($Ctx, [bool]$Unsure) {
    $buttons = @(@((T 'cancel'), 'Btn', $null), @((T 'unsavedDrop'), 'Danger', { param($c) $c.Flags += '--discard-unsaved'; & $c.Again $c }))
    $key = $(if ($Unsure) { 'unsureText' } else { 'unsavedText' })
    $text = $(if ($Ctx.Who) { Get-AddText $key } else { T $key }) # Who: adding or signing in again
    if ($Unsure) { Show-Ask (T 'unsureTitle') $text $Ctx $buttons; return }
    Show-Ask (T 'unsavedTitle') $text $Ctx ($buttons + , @((T 'unsavedSave'), 'Primary', { param($c) Show-SaveCurrent $c }))
}
# true when the error was turned into a question
function Resolve-ByAsking($e, $Ctx) {
    if ($e.code -eq 'GAME_RUNNING' -and $Ctx.Flags -notcontains '--force-close') { Show-AskClose $Ctx; return $true }
    if ($e.code -eq 'UNSAVED_LOGIN' -and $Ctx.Flags -notcontains '--discard-unsaved') { Show-AskUnsaved $Ctx ($e.details.unsure -eq $true); return $true }
    return $false
}

# ---------- actions ----------
# The game's signature changed, so Windows asked for permission although no-UAC is on: tell the user how to fix it
function Get-LaunchHint($Launch) { if ($Launch.uac_free_stale -or $Launch.error.details.uac_free_stale) { T 'uacAgain' } else { '' } }
# The game was just started: an open BetterGI does not notice by itself, so tell it. Adds to the status line; silent when BetterGI is not there
function Connect-BetterGI {
    Start-Cli (@('attach') + $script:labArg) $ui.Status.Text {
        param($r, $said)
        if (-not $r.bettergi -or $script:busy -or $ui.Status.Text -ne $said) { return }
        if ($r.bettergi.attached) { $ui.Status.Text = $said + (T 'bgiOn') }
        elseif (@('stopped_by_user', 'user_stopped') -notcontains $r.bettergi.code) { $ui.Status.Text = $said + (T 'bgiOff') } # otherwise the user chose so
    }
}
function Start-Switch($Account, [string[]]$Flags) {
    $ctx = @{ Account = $Account; Flags = @($Flags); Again = { param($c) Invoke-Switch $c } }
    $open = @(Get-OpenGames)
    $playing = $Account.id -eq (Get-CurrentId) -and $open -contains $script:pref.game
    if ($open.Count -and -not $playing) { Show-AskClose $ctx } else { Invoke-Switch $ctx }
}
function Invoke-Switch($Ctx) {
    Set-Busy $true (Get-StageText $(if ($Ctx.Flags -contains '--force-close') { 'closeAndSwitch' } else { 'switch' }))
    Start-Cli (@('switch', $Ctx.Account.id, '--launch', '--game', $script:pref.game) + $Ctx.Flags + $script:labArg) $Ctx {
        param($r, $c)
        Set-Busy $false
        if ($r.error) {
            if (Resolve-ByAsking $r.error $c) { Set-Status ''; return }
            Update-List (Get-ErrorText $r.error) 'bad'; return
        }
        if ($r.launch -and -not $r.launch.launched) { Update-List ((T 'done.noLaunch' @{ name = $c.Account.alias; why = (Get-ErrorText $r.launch.error) }) + (Get-LaunchHint $r.launch)) 'bad' }
        else { Update-List ((T 'done.switched' @{ name = $c.Account.alias }) + (Get-LaunchHint $r.launch)) 'ok'; Connect-BetterGI }
    }
}

function Show-Add {
    Show-Ask (T 'add') (Get-AddText 'addText') @{ Flags = @(); Who = @(); Name = ''; Again = { param($c) Invoke-Add $c } } @(@((T 'cancel'), 'Btn', $null), @((T 'next'), 'Primary', {
        param($c, $typed) $c.Name = $typed; $c.Who = @('--alias', $typed)
        if (@(Get-OpenGames).Count) { Show-AskClose $c } else { Invoke-Add $c }
    })) ''
}
function Show-Relogin($Account) {
    Show-Ask (T 'relogin') (Get-AddText 'reloginText' @{ name = $Account.alias; uid = $(if ($Account.uid) { "UID $($Account.uid)" } else { '' }) }) @{ Flags = @(); Who = @('--update', $Account.id); Name = $Account.alias; Again = { param($c) Invoke-Add $c } } @(@((T 'cancel'), 'Btn', $null), @((T 'next'), 'Primary', {
        param($c) if (@(Get-OpenGames).Count) { Show-AskClose $c } else { Invoke-Add $c }
    }))
}
function Invoke-Add($Ctx) {
    Set-Busy $true (Get-StageText 'launching')
    Start-Cli (@('add') + $Ctx.Who + @('--game', $script:pref.game) + $Ctx.Flags + $script:labArg) $Ctx {
        param($r, $c)
        Set-Busy $false
        if ($r.error) {
            if (Resolve-ByAsking $r.error $c) { Set-Status ''; return }
            Update-List (Get-ErrorText $r.error) 'bad'
        } elseif ($r.added) { Update-List ((T 'done.added' @{ name = $r.account.alias }) + (Get-LaunchHint $r.launch)) 'ok'; Connect-BetterGI }
        elseif ($r.cancelled) { Update-List (T $(if ($r.restored) { 'done.restored' } else { 'done.cancelled' }) @{ name = $r.restored }) }
        else { Update-List (T 'done.timedOut') 'bad' }
    }
}

# $Next: the interrupted action to go on with after saving, or $null
function Show-SaveCurrent($Next) {
    Show-Ask (T 'save') (T 'saveText') @{ Next = $Next } @(@((T 'cancel'), 'Btn', $null), @((T 'save'), 'Primary', {
        param($c, $typed)
        Set-Busy $true (T 'stage.saving')
        Start-Cli (@('capture', '--alias', $typed, '--game', $script:pref.game) + $script:labArg) $c {
            param($r, $c)
            Set-Busy $false
            if ($r.error) { Update-List (Get-ErrorText $r.error) 'bad' }
            elseif ($c.Next) { & $c.Next.Again $c.Next }
            else { Update-List (T 'done.saved' @{ name = $r.account.alias }) 'ok' }
        }
    })) ''
}
# First time only: offers to save the accounts signed in now, both regions at once. Nothing is saved without the click.
# Asked at most once; after "not now" the banner is still there
function Find-Unsaved {
    if ($script:lookedUnsaved -or $script:pref.askedSave) { return }
    $script:lookedUnsaved = $true
    Start-Cli @('unsaved') $null {
        param($r)
        $found = @($r.unsaved | Where-Object { $_ })
        if (-not $found.Count -or $script:busy -or $ui.Overlay.Visibility -eq 'Visible') { return }
        $script:pref.askedSave = $true
        Save-Pref
        $lines = ($found | ForEach-Object { "$(Get-Region $_.game_biz)  UID $($_.uid)" }) -join "`n"
        Show-Ask (T 'foundTitle') (T 'foundText' @{ list = $lines }) $found @(@((T 'foundSkip'), 'Btn', $null), @((T 'save'), 'Primary', { param($c) Save-Found $c }))
    }
}
function Save-Found($Found) {
    Set-Busy $true (T 'stage.saving')
    Start-Cli (@('save-unsaved') + @($Found | ForEach-Object { "$($_.game_biz):$($_.uid)" })) $null {
        param($r)
        Set-Busy $false
        if ($r.error) { Update-List (Get-ErrorText $r.error) 'bad'; return }
        $saved = @($r.saved | Where-Object { $_ })
        if (-not $saved.Count) { Update-List (T 'done.foundNone') 'bad'; return }
        if (@($saved | ForEach-Object { $_.game_biz }) -notcontains $script:pref.game) { # show the region where something is now
            $script:pref.game = $saved[0].game_biz
            Save-Pref
            Show-Texts
        }
        Update-List (T 'done.found' @{ names = (($saved | ForEach-Object { "UID $($_.uid)" }) -join ', ') }) 'ok'
    }
}
function Show-Rename($Account) {
    Show-Ask (T 'rename') (T 'renameText') $Account @(@((T 'cancel'), 'Btn', $null), @((T 'ok'), 'Primary', {
        param($a, $typed)
        Set-Busy $true (T 'loading')
        Start-Cli (@('edit', $a.id, '--alias', $typed) + $script:labArg) $null { param($r) Set-Busy $false; if ($r.error) { Set-Status (Get-ErrorText $r.error) 'bad' } else { Update-List } }
    })) $Account.alias
}
# Protected: AI (and lab mode) cannot switch to, change or delete it. The user can, here
function Set-Protected($Account) {
    $on = -not $Account.protected
    Set-Busy $true (T 'loading')
    Start-Cli (@('edit', $Account.id, $(if ($on) { '--protect' } else { '--unprotect' })) + $script:labArg) @{ Name = $Account.alias; On = $on } {
        param($r, $c)
        Set-Busy $false
        if ($r.error) { Set-Status (Get-ErrorText $r.error) 'bad' } else { Update-List (T $(if ($c.On) { 'done.protected' } else { 'done.unprotected' }) @{ name = $c.Name }) 'ok' }
    }
}
function Show-Remove($Account) {
    Show-Ask (T 'removeTitle' @{ name = $Account.alias }) (T 'removeText') $Account @(@((T 'cancel'), 'Btn', $null), @((T 'remove'), 'Danger', {
        param($a)
        Set-Busy $true (T 'loading')
        Start-Cli (@('remove', $a.id) + $script:labArg) $a { param($r, $a) Set-Busy $false; if ($r.error) { Set-Status (Get-ErrorText $r.error) 'bad' } else { Update-List (T 'done.removed' @{ name = $a.alias }) 'ok' } }
    }))
}

# No-UAC mode. The question is for players: what it does, exactly which game files and options will run as administrator, can be undone.
# Tasks, signature and limits are in docs/details.md
function Show-Uac {
    if (Test-NoUac) {
        Show-Ask (T 'uacOffTitle') (T 'uacOffText') 'off' @(@((T 'cancel'), 'Btn', $null), @((T 'uacDisable'), 'Primary', { param($c) Set-Uac $c }))
        return
    }
    Set-Busy $true (T 'loading')
    Start-Cli @('uac-free', 'plan') $null {
        param($r)
        Set-Busy $false
        if ($r.error) { Set-Status (Get-ErrorText $r.error) 'bad'; return }
        if (-not @($r.games).Count) {
            $refused = @($r.skipped | Where-Object { $_.launch_args })
            Set-Status $(if ($refused.Count) { T 'err.UAC_FREE_ARGS' @{ args = $refused[0].launch_args } } else { T 'err.GAME_PATH_UNKNOWN' }) 'bad'
            return
        }
        Set-Status ''
        $games = (@($r.games) | ForEach-Object {
            (T 'gameName' @{ region = (Get-Region $_.biz) }) + "`n" + $_.exe + $(if ($_.args) { "`n" + (T 'uacArgs' @{ args = $_.args }) })
        }) -join "`n`n"
        Show-Ask (T 'uacTitle') (T 'uacText' @{ games = $games }) 'on' @(@((T 'cancel'), 'Btn', $null), @((T 'uacEnable'), 'Primary', { param($c) Set-Uac $c }))
    }
}
function Set-Uac([string]$To) {
    Set-Busy $true (T 'stage.uac')
    Start-Cli @('uac-free', $To) $To {
        param($r, $c)
        Set-Busy $false
        if ($r.error) { Set-Status (Get-ErrorText $r.error) 'bad' } else { Set-Status (T $(if ($c -eq 'on') { 'done.uacOn' } else { 'done.uacOff' })) 'ok' }
        Update-Uac
    }
}

# ---------- events ----------
foreach ($l in $script:langs) { [void]$ui.LangBox.Items.Add($script:texts.$l.langName) }
$ui.LangBox.SelectedIndex = [array]::IndexOf($script:langs, $script:lang)
$ui.LangBox.Add_SelectionChanged({
    $script:lang = $script:langs[$ui.LangBox.SelectedIndex]
    Save-Pref
    Show-Texts
    Show-Accounts
    if (-not $script:busy) { Set-Status (Get-GameText) }
})
function Select-Game([string]$Game) {
    if ($script:pref.game -eq $Game) { return }
    $script:pref.game = $Game
    Save-Pref
    $script:data = $null
    Show-Texts
    Show-Accounts
    Update-List
}
$ui.TabCn.Add_Click({ Select-Game 'hk4e_cn' })
$ui.TabGlobal.Add_Click({ Select-Game 'hk4e_global' })
$ui.AddBtn.Add_Click({ Show-Add })
$ui.BannerBtn.Add_Click({ Show-SaveCurrent $null })
$ui.UacBtn.Add_Click({ Show-Uac })

$script:jobTimer = New-Object Windows.Threading.DispatcherTimer
$script:jobTimer.Interval = [TimeSpan]::FromMilliseconds(120)
$script:jobTimer.Add_Tick({
    if ($script:showSignal -and $script:showSignal.WaitOne(0)) { Show-Front }
    Step-Jobs
})
# The game may be opened or closed outside this window
$script:gameTimer = New-Object Windows.Threading.DispatcherTimer
$script:gameTimer.Interval = [TimeSpan]::FromSeconds(3)
$script:gameTimer.Add_Tick({
    if ($script:busy -or $ui.Overlay.Visibility -eq 'Visible' -or $null -eq $script:data) { return }
    $open = @(Get-OpenGames)
    if (($open -contains $script:pref.game) -ne $script:gameOn -or (Get-Other $open) -ne $script:otherOn) { Update-List }
})
$window.Add_Activated({
    if (-not $script:busy -and $ui.Overlay.Visibility -ne 'Visible' -and ([DateTime]::UtcNow - $script:lastRefresh).TotalSeconds -gt 10 -and $script:data) { Update-List }
})
# Closing while something runs: warn once; accounts.mjs finishes on its own if the user closes anyway
$window.Add_Closing({
    param($s, $e)
    if ($script:busy -and $script:data -and -not $script:closeWarned) { $e.Cancel = $true; $script:closeWarned = $true; $ui.Status.Text = T 'stillBusy' }
})
$window.Add_Loaded({ $script:jobTimer.Start(); $script:gameTimer.Start(); Update-List; Update-Uac })
$window.Add_Closed({ $script:jobTimer.Stop(); $script:gameTimer.Stop() })
Show-Texts

if (-not $NoShow) {
    try { [void]$window.ShowDialog() } catch {
        [void][Windows.MessageBox]::Show($_.Exception.Message, (T 'title'))
        exit 1
    }
}

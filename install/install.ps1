# Установка общих правил agent-rules для Claude Code, Codex и Antigravity (Windows).
#   powershell -ExecutionPolicy Bypass -File install\install.ps1            всё
#   powershell -ExecutionPolicy Bypass -File install\install.ps1 -Claude    только Claude Code
#   powershell -ExecutionPolicy Bypass -File install\install.ps1 -Plugins   дополнительно плагины agent-rules (из этого клона) и ponytail
#   powershell -ExecutionPolicy Bypass -File install\install.ps1 -Update    git pull клона, затем установка с теми же ключами и обновление плагинов
# Повторный запуск безопасен: заменяется только блок между метками agent-rules.
# Скиллы подключаются точками соединения (junction): права администратора не нужны.
param([switch]$Claude, [switch]$Plugins, [switch]$Update, [switch]$Refresh)
$ErrorActionPreference = 'Stop'

$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($Update) {
  git -C $Repo pull --ff-only
  if ($LASTEXITCODE -ne 0) { throw 'git pull --ff-only failed' }
  # The script may have changed: run the new version.
  & $PSCommandPath -Claude:$Claude -Plugins:$Plugins -Refresh
  exit $LASTEXITCODE
}
$Begin = '<!-- agent-rules:begin -->'
$End = '<!-- agent-rules:end -->'
$Utf8 = New-Object System.Text.UTF8Encoding $false

function Write-Block([string]$File, [string]$Content) {
  New-Item -ItemType Directory -Force -Path (Split-Path $File) | Out-Null
  $kept = New-Object System.Collections.Generic.List[string]
  if (Test-Path -LiteralPath $File) {
    $all = [System.IO.File]::ReadAllLines($File, $Utf8)
    if ($all -contains $Begin -and $all -notcontains $End) { throw "${File} has ${Begin} without ${End}: fix it by hand, otherwise the text after the marker is lost" }
    $skip = $false
    foreach ($line in $all) {
      if ($line -eq $Begin) { $skip = $true; continue }
      if ($line -eq $End) { $skip = $false; continue }
      if (-not $skip) { $kept.Add($line) }
    }
  }
  while ($kept.Count -gt 0 -and $kept[$kept.Count - 1] -eq '') { $kept.RemoveAt($kept.Count - 1) }
  if ($kept.Count -gt 0) { $kept.Add('') }
  $kept.Add($Begin)
  $kept.AddRange([string[]]($Content -split "`r?`n"))
  $kept.Add($End)
  [System.IO.File]::WriteAllLines($File, $kept, $Utf8)
  Write-Host "  updated $File"
}

function Link-Skills([string]$Dir) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  # Links to skills removed from the repo.
  foreach ($item in Get-ChildItem -Force $Dir | Where-Object { $_.LinkType -in @('Junction', 'SymbolicLink') }) {
    $dest = [string]$item.Target
    if ($dest.StartsWith((Join-Path $Repo 'skills')) -and -not (Test-Path -LiteralPath $dest)) {
      [System.IO.Directory]::Delete($item.FullName)
      Write-Host "  removed stale link $($item.FullName)"
    }
  }
  foreach ($skill in Get-ChildItem -Directory (Join-Path $Repo 'skills')) {
    $target = Join-Path $Dir $skill.Name
    if (Test-Path -LiteralPath $target) {
      $item = Get-Item -LiteralPath $target -Force
      if ($item.LinkType -in @('Junction', 'SymbolicLink')) {
        [System.IO.Directory]::Delete($target)
      } else {
        Write-Warning "skipped $target : a directory of your own already exists there"
        continue
      }
    }
    New-Item -ItemType Junction -Path $target -Target $skill.FullName | Out-Null
  }
  Write-Host "  skills linked in $Dir"
}

$homeDir = $HOME.TrimEnd('\')
if ($Repo.StartsWith($homeDir + '\')) {
  $rules = '~/' + $Repo.Substring($homeDir.Length + 1).Replace('\', '/') + '/AGENTS.md'
} else {
  $rules = $Repo.Replace('\', '/') + '/AGENTS.md'
}

Write-Host 'Claude Code'
Write-Block (Join-Path $HOME '.claude\CLAUDE.md') "@$rules"
Link-Skills (Join-Path $HOME '.claude\skills')

if (-not $Claude) {
  $content = [System.IO.File]::ReadAllText((Join-Path $Repo 'AGENTS.md'), $Utf8).TrimEnd()
  Write-Host 'Codex'
  Write-Block (Join-Path $HOME '.codex\AGENTS.md') $content
  Write-Host 'Antigravity'
  Write-Block (Join-Path $HOME '.gemini\GEMINI.md') $content
  Write-Host 'Skills for Codex and Antigravity'
  Link-Skills (Join-Path $HOME '.agents\skills')
}

if ($Plugins) {
  # A repeated marketplace add fails harmlessly; with PSNativeCommandUseErrorActionPreference it must not stop the script.
  $ErrorActionPreference = 'Continue'
  Write-Host 'Plugins agent-rules and ponytail'
  if (Get-Command claude -ErrorAction SilentlyContinue) {
    # The agent-rules marketplace is this clone; a new plugin version arrives with marketplace update (done by -Update).
    claude plugin marketplace add $Repo
    claude plugin install agent-rules@agent-rules
    if ($LASTEXITCODE -ne 0) { Write-Warning 'agent-rules not installed: install it inside a Claude Code session, see README' }
    # Two-step form works on older CLI versions. A failed marketplace add is ignored: it may have been added earlier.
    claude plugin marketplace add msultonzoda/ponytail
    claude plugin install ponytail@ponytail
    if ($LASTEXITCODE -ne 0) { Write-Warning 'not installed: install it inside a Claude Code session, see README' }
  } else {
    Write-Warning 'claude CLI not found: install the plugin inside a Claude Code session, see README'
  }
}

if ($Refresh -and $Plugins -and (Get-Command claude -ErrorAction SilentlyContinue)) {
  $ErrorActionPreference = 'Continue'
  Write-Host 'Updating plugins (applies after Claude Code restart)'
  foreach ($p in 'agent-rules', 'ponytail') {
    claude plugin marketplace update $p
    claude plugin update "$p@$p"
  }
}

Write-Host 'Done. Rules apply to new sessions.'
exit 0

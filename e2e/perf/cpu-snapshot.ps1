# E2E 専用ビルド（target\e2e の ghost-launcher.exe）の本体と、その子孫の WebView2 のプロセス群
# （ブラウザ・描画・GPU・ユーティリティ）の CPU 時間と開始時刻を JSON で返す。計測スクリプトが
# 「アプリのプロセス」を見分ける方法はここ 1 か所に置く。
# 親子関係で辿る: WebDriver 経由の起動では webview のデータ置き場が別の場所になり、コマンドラインでは
# 見分けられない。利用者が別に起動しているアプリや、他の WebView2 アプリは数えない。
# CPU 時間は Win32_Process の UserModeTime + KernelModeTime（100 ns 単位）で、親子関係と同じ瞬間の値を読む。
$ErrorActionPreference = 'Stop'
$all = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' OR Name='ghost-launcher.exe'"
$ids = New-Object System.Collections.Generic.HashSet[int]
foreach ($p in $all) {
  if ($p.Name -eq 'ghost-launcher.exe' -and $p.ExecutablePath -like '*\target\e2e\*') { [void]$ids.Add([int]$p.ProcessId) }
}
do {
  $added = $false
  foreach ($p in $all) {
    if ($p.Name -eq 'msedgewebview2.exe' -and $ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added = $true }
  }
} while ($added)
$rows = foreach ($p in $all) {
  if (-not $ids.Contains([int]$p.ProcessId)) { continue }
  $type = if ($p.Name -eq 'ghost-launcher.exe') { 'app' }
    elseif ($p.CommandLine -match '--type=([\w-]+)') {
      if ($Matches[1] -eq 'utility' -and $p.CommandLine -match '--utility-sub-type=([\w.]+)') { "utility:$($Matches[1])" } else { $Matches[1] }
    } else { 'browser' }
  [pscustomobject]@{
    pid = $p.ProcessId
    type = $type
    cpuMs = [math]::Round(([double]$p.UserModeTime + [double]$p.KernelModeTime) / 10000, 1)
    startMs = [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds()
  }
}
ConvertTo-Json -Compress -InputObject @($rows)

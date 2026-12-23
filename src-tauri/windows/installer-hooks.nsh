; Museman NSIS installer hooks.
;
; Upgrading over a running copy used to fail with the raw NSIS dialog
; "Error opening file for writing: ...\Museman\wireproxy.exe
; Abort / Retry / Ignore" because the app (or its wireproxy sidecar,
; or the tray icon keeping the app alive) still held the files open.
; Non-technical users should never have to decode that. These hooks
; close Museman first — politely, then forcibly — but only
; processes whose executable lives inside the install folder, so a
; wireproxy belonging to some other app is never touched. If closing
; still fails, the user gets one plain-language Retry/Cancel prompt
; instead of a file path.
;
; The closing logic is a small PowerShell script written to the
; plugins dir at install time (PowerShell ships with Windows 10/11).
; It reads the candidate install folders from an environment
; variable the hook sets, which avoids quoting paths into the script.
; In the FileWrite lines below, $$ is NSIS escaping for a literal $
; in the PowerShell source.

!macro MUSEMAN_CLOSE_RUNNING
  DetailPrint "Closing Museman if it is running..."
  InitPluginsDir
  FileOpen $0 "$PLUGINSDIR\close-museman.ps1" w
  FileWrite $0 "$$dirs = @($$env:MUSEMAN_INSTALL_DIRS -split ';' | Where-Object { $$_ } | ForEach-Object { [IO.Path]::GetFullPath($$_).TrimEnd('\') } | Select-Object -Unique)$\r$\n"
  FileWrite $0 "function Get-Targets {$\r$\n"
  FileWrite $0 "  $$found = @()$\r$\n"
  FileWrite $0 "  foreach ($$proc in Get-CimInstance Win32_Process) {$\r$\n"
  FileWrite $0 "    if (-not $$proc.ExecutablePath) { continue }$\r$\n"
  FileWrite $0 "    if ($$proc.Name -ne 'museman.exe' -and $$proc.Name -ne 'wireproxy.exe' -and $$proc.Name -ne 'xray.exe') { continue }$\r$\n"
  FileWrite $0 "    $$path = [IO.Path]::GetFullPath($$proc.ExecutablePath)$\r$\n"
  FileWrite $0 "    foreach ($$dir in $$dirs) {$\r$\n"
  FileWrite $0 "      if ($$path.StartsWith($$dir + '\', [StringComparison]::OrdinalIgnoreCase)) { $$found += $$proc; break }$\r$\n"
  FileWrite $0 "    }$\r$\n"
  FileWrite $0 "  }$\r$\n"
  FileWrite $0 "  return $$found$\r$\n"
  FileWrite $0 "}$\r$\n"
  FileWrite $0 "function Wait-Gone($$seconds) {$\r$\n"
  FileWrite $0 "  $$deadline = (Get-Date).AddSeconds($$seconds)$\r$\n"
  FileWrite $0 "  while ((Get-Date) -lt $$deadline) {$\r$\n"
  FileWrite $0 "    if (-not (Get-Targets)) { return $$true }$\r$\n"
  FileWrite $0 "    Start-Sleep -Milliseconds 250$\r$\n"
  FileWrite $0 "  }$\r$\n"
  FileWrite $0 "  return (-not (Get-Targets))$\r$\n"
  FileWrite $0 "}$\r$\n"
  FileWrite $0 "try {$\r$\n"
  FileWrite $0 "  $$targets = Get-Targets$\r$\n"
  FileWrite $0 "  if (-not $$targets) { exit 0 }$\r$\n"
  FileWrite $0 "  foreach ($$proc in $$targets) {$\r$\n"
  FileWrite $0 "    if ($$proc.Name -eq 'museman.exe') {$\r$\n"
  FileWrite $0 "      try {$\r$\n"
  FileWrite $0 "        $$p = Get-Process -Id $$proc.ProcessId -ErrorAction Stop$\r$\n"
  FileWrite $0 "        if ($$p.MainWindowHandle -ne 0) { [void]$$p.CloseMainWindow() }$\r$\n"
  FileWrite $0 "      } catch { }$\r$\n"
  FileWrite $0 "    }$\r$\n"
  FileWrite $0 "  }$\r$\n"
  FileWrite $0 "  if (Wait-Gone 5) { exit 0 }$\r$\n"
  FileWrite $0 "  foreach ($$proc in Get-Targets) {$\r$\n"
  FileWrite $0 "    Stop-Process -Id $$proc.ProcessId -Force -ErrorAction SilentlyContinue$\r$\n"
  FileWrite $0 "  }$\r$\n"
  FileWrite $0 "  if (Wait-Gone 5) { exit 0 }$\r$\n"
  FileWrite $0 "  exit 1$\r$\n"
  FileWrite $0 "} catch { exit 1 }$\r$\n"
  FileClose $0
  ; The chosen install folder plus the default per-user location, in
  ; case an older copy is running from the default folder while the
  ; user installs this one somewhere else.
  System::Call 'kernel32::SetEnvironmentVariable(t "MUSEMAN_INSTALL_DIRS", t "$INSTDIR;$LOCALAPPDATA\Museman")i'
  museman_close_retry:
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\close-museman.ps1"'
    Pop $1
    Pop $2
    StrCmp $1 "0" museman_close_done
    IfSilent museman_close_silent
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Museman is still running.$\r$\n$\r$\nClose Museman (including its tray icon), then click Retry." IDRETRY museman_close_retry
    Abort "Setup was cancelled because Museman is still running."
  museman_close_silent:
    DetailPrint "Museman is still running and could not be closed."
    Abort "Museman is still running. Close Museman, then run setup again."
  museman_close_done:
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MUSEMAN_CLOSE_RUNNING
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MUSEMAN_CLOSE_RUNNING
!macroend

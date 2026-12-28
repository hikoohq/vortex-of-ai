Unicode true
!ifndef APP_NAME
  !define APP_NAME "Hikoo"
!endif
!ifndef APP_EXE
  !define APP_EXE "${APP_NAME}.exe"
!endif
!ifndef BUNDLE_ID
  !define BUNDLE_ID "com.hikoohq.desktop"
!endif
!ifndef INSTALL_DIR_NAME
  !define INSTALL_DIR_NAME "Hikoo\${APP_NAME}"
!endif
!ifndef FAMILY_DIR_NAME
  !define FAMILY_DIR_NAME "Hikoo"
!endif
!ifndef APP_VERSION
  !define APP_VERSION "0.1.0"
!endif
!ifndef APP_PUBLISHER
  !define APP_PUBLISHER "Hikoo"
!endif

Name "${APP_NAME}"
OutFile "${OUTPUT_FILE}"
!ifdef APP_ICON
  Icon "${APP_ICON}"
  UninstallIcon "${APP_ICON}"
!endif
InstallDir "$LOCALAPPDATA\Programs\${INSTALL_DIR_NAME}"
RequestExecutionLevel user

!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\${BUNDLE_ID}"
!define EXE "$INSTDIR\app\${APP_EXE}"
!define SM_FAMILY_DIR "$SMPROGRAMS\${FAMILY_DIR_NAME}"
!define SHORTCUT "${SM_FAMILY_DIR}\${APP_NAME}.lnk"
!define LEGACY_DIR "$LOCALAPPDATA\Programs\${APP_NAME}"
!define LEGACY_UNINSTALLER "${LEGACY_DIR}\Uninstall.exe"
!define LEGACY_SHORTCUT "$SMPROGRAMS\${APP_NAME}.lnk"
!ifdef REGISTER_PROTOCOL
  !define PROTOCOL "Software\Classes\hikoo"
  !define COMMAND '"${EXE}" "%1"'
!endif

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

!include "LogicLib.nsh"

!macro StopHikooProcesses target extra
  InitPluginsDir
  ClearErrors
  FileOpen $2 "$PLUGINSDIR\hikoo-stop.ps1" w
  ${If} ${Errors}
    Abort "无法准备 ${APP_NAME} 安装程序的退出检查。"
  ${EndIf}
  FileWrite $2 `param([string]$$Target, [string]$$Legacy, [switch]$$Uninstall, [switch]$$Migrate)$\r$\n`
  FileWrite $2 `function Get-FullExecutablePath([string]$$File) {$\r$\n`
  FileWrite $2 `  if ([string]::IsNullOrWhiteSpace($$File)) { return }$\r$\n`
  FileWrite $2 `  $$path = $$File.Trim().Trim('"')$\r$\n`
  FileWrite $2 `  if ($$path -notmatch '^(?:[a-z]:[\\/]|\\\\)') { return }$\r$\n`
  FileWrite $2 `  try { [IO.Path]::GetFullPath($$path) } catch {}$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `function RemainingMilliseconds([DateTime]$$Deadline) {$\r$\n`
  FileWrite $2 `  [int][Math]::Max(0, ($$Deadline - [DateTime]::UtcNow).TotalMilliseconds)$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `$$owned = @(Get-FullExecutablePath $$Target; Get-FullExecutablePath $$Legacy)$\r$\n`
  FileWrite $2 `if (!$$owned.Count) { exit 1 }$\r$\n`
  FileWrite $2 `if (!$$Uninstall -and !($$owned | Where-Object { Test-Path -LiteralPath $$_ -PathType Leaf })) { exit 0 }$\r$\n`
  FileWrite $2 `$$schtasks = Join-Path $$env:SystemRoot 'System32\schtasks.exe'$\r$\n`
  FileWrite $2 `$$tasks = @()$\r$\n`
  FileWrite $2 `try {$\r$\n`
  FileWrite $2 `  $$tasks = @(& $$schtasks /Query /FO CSV /NH 2>$$null)$\r$\n`
  FileWrite $2 `  if ($$Migrate -and $$LASTEXITCODE -ne 0) { exit 1 }$\r$\n`
  FileWrite $2 `} catch { if ($$Migrate) { exit 1 } }$\r$\n`
  FileWrite $2 `foreach ($$line in $$tasks) {$\r$\n`
  FileWrite $2 `  if ($$line -notmatch '^\s*"(\\com\.hikoohq\.throne\.[^"\\]+)",') { continue }$\r$\n`
  FileWrite $2 `  $$name = $$Matches[1]$\r$\n`
  FileWrite $2 `  try {$\r$\n`
  FileWrite $2 `    $$raw = & $$schtasks /Query /TN $$name /XML 2>$$null$\r$\n`
  FileWrite $2 `    if ($$LASTEXITCODE -ne 0) { if ($$Migrate) { exit 1 }; continue }$\r$\n`
  FileWrite $2 `    $$task = [xml]($$raw -join [Environment]::NewLine)$\r$\n`
  FileWrite $2 `    $$actions = $$task.SelectNodes("//*[local-name()='Actions']/*")$\r$\n`
  FileWrite $2 `    if ($$actions.Count -ne 1 -or $$actions[0].LocalName -ne 'Exec') { continue }$\r$\n`
  FileWrite $2 `    $$command = Get-FullExecutablePath ([Environment]::ExpandEnvironmentVariables([string]$$actions[0].Command))$\r$\n`
  FileWrite $2 `    if ($$owned -notcontains $$command) { continue }$\r$\n`
  FileWrite $2 `    if ($$Migrate) {$\r$\n`
  FileWrite $2 `      if ($$command -ne $$Legacy -or !$$task.SelectSingleNode("//*[local-name()='Triggers']/*[local-name()='LogonTrigger']")) { continue }$\r$\n`
  FileWrite $2 `      $$action = $$actions[0]$\r$\n`
  FileWrite $2 `      $$arguments = [string]$$action.Arguments$\r$\n`
  FileWrite $2 `      if ($$arguments -notmatch '^"([^"]+)(\\resources\\[^\\"]+\\node_modules\\@hikoo-core\\ai-throne-runtime\\dist\\service-entry\.mjs)(" "--throne-service" "--hikoo-home" .+)$$') { continue }$\r$\n`
  FileWrite $2 `      if ($$Matches[1] -ne [IO.Path]::GetDirectoryName($$Legacy)) { continue }$\r$\n`
  FileWrite $2 `      $$entry = [IO.Path]::GetDirectoryName($$Target) + $$Matches[2]$\r$\n`
  FileWrite $2 `      if (!(Test-Path -LiteralPath $$entry -PathType Leaf)) { exit 1 }$\r$\n`
  FileWrite $2 `      $$action.Command = $$Target$\r$\n`
  FileWrite $2 `      $$action.Arguments = '"' + $$entry + $$Matches[3]$\r$\n`
  FileWrite $2 `      $$file = Join-Path $$PSScriptRoot 'hikoo-task.xml'$\r$\n`
  FileWrite $2 `      $$task.Save($$file)$\r$\n`
  FileWrite $2 `      & $$schtasks /Create /TN $$name /XML $$file /F | Out-Null$\r$\n`
  FileWrite $2 `      if ($$LASTEXITCODE -ne 0) { exit 1 }$\r$\n`
  FileWrite $2 `      continue$\r$\n`
  FileWrite $2 `    }$\r$\n`
  FileWrite $2 `    & $$schtasks /End /TN $$name 2>$$null | Out-Null$\r$\n`
  FileWrite $2 `    if ($$Uninstall -and $$task.SelectSingleNode("//*[local-name()='Triggers']/*[local-name()='LogonTrigger']")) {$\r$\n`
  FileWrite $2 `      & $$schtasks /Delete /TN $$name /F 2>$$null | Out-Null$\r$\n`
  FileWrite $2 `    }$\r$\n`
  FileWrite $2 `  } catch { if ($$Migrate) { exit 1 } }$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `if ($$Migrate) { exit 0 }$\r$\n`
  FileWrite $2 `$$items = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($$Target)) -ErrorAction SilentlyContinue | ForEach-Object {$\r$\n`
  FileWrite $2 `  $$path = Get-FullExecutablePath $$_.Path$\r$\n`
  FileWrite $2 `  if ($$owned -contains $$path) { @{ Process = $$_; Path = $$path } }$\r$\n`
  FileWrite $2 `})$\r$\n`
  FileWrite $2 `foreach ($$item in $$items) {$\r$\n`
  FileWrite $2 `  $$p = $$item.Process$\r$\n`
  FileWrite $2 `  try { if ($$p.MainWindowHandle -ne 0) { [void]$$p.CloseMainWindow() } } catch {}$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `$$deadline = [DateTime]::UtcNow.AddMilliseconds(2500)$\r$\n`
  FileWrite $2 `foreach ($$item in $$items) {$\r$\n`
  FileWrite $2 `  try { [void]$$item.Process.WaitForExit((RemainingMilliseconds $$deadline)) } catch {}$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `$$forced = @()$\r$\n`
  FileWrite $2 `foreach ($$item in $$items) {$\r$\n`
  FileWrite $2 `  $$p = $$item.Process$\r$\n`
  FileWrite $2 `  try {$\r$\n`
  FileWrite $2 `    if ($$p.HasExited) { continue }$\r$\n`
  FileWrite $2 `    $$current = Get-Process -Id $$p.Id -ErrorAction SilentlyContinue$\r$\n`
  FileWrite $2 `    if (!$$current -or (Get-FullExecutablePath $$current.Path) -ne $$item.Path) { continue }$\r$\n`
  FileWrite $2 `    $$forced += $$current$\r$\n`
  FileWrite $2 `    Stop-Process -Id $$current.Id -Force -ErrorAction SilentlyContinue$\r$\n`
  FileWrite $2 `  } catch {} finally { $$p.Dispose() }$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `$$deadline = [DateTime]::UtcNow.AddSeconds(5)$\r$\n`
  FileWrite $2 `foreach ($$p in $$forced) {$\r$\n`
  FileWrite $2 `  try { if (!$$p.WaitForExit((RemainingMilliseconds $$deadline))) { exit 1 } }$\r$\n`
  FileWrite $2 `  catch { exit 1 }$\r$\n`
  FileWrite $2 `  finally { $$p.Dispose() }$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `exit 0$\r$\n`
  FileClose $2
  ${If} ${Errors}
    Abort "无法准备 ${APP_NAME} 安装程序的退出检查。"
  ${EndIf}
  StrCpy $3 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${If} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    StrCpy $3 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
  nsExec::ExecToLog /TIMEOUT=30000 '"$3" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\hikoo-stop.ps1" -Target "${target}" ${extra}'
  Pop $2
  ${If} $2 != "0"
    Abort "无法退出 ${APP_NAME}。请在系统托盘选择「退出 Hikoo 与后台服务」后重试。"
  ${EndIf}
!macroend

Section "${APP_NAME}"
  SetShellVarContext current
  ReadRegStr $1 HKCU "${UNINSTALL}" "UninstallString"
  !insertmacro StopHikooProcesses "${EXE}" '-Legacy "${LEGACY_DIR}\app\${APP_EXE}"'

  ${If} ${FileExists} "$INSTDIR\app\resources\bundled-plugins\*.*"
    Delete "$INSTDIR\app\resources\bundled-plugins\*.tar.gz"
    Delete "$INSTDIR\app\resources\bundled-plugins\*.tar.gz.signature.json"
  ${EndIf}
  SetOutPath "$INSTDIR\app"
  ClearErrors
  File /r "${APP_DIR}\*.*"
  IfErrors 0 install_files_ok
  Abort "无法安装 ${APP_NAME}：检测到旧版本或后台服务文件正被占用。请先在系统托盘选择「退出 Hikoo 与后台服务」并关闭所有 ${APP_NAME} 窗口后重试。"
install_files_ok:
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayIcon" '"${EXE}",0'
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  CreateDirectory "${SM_FAMILY_DIR}"
  CreateShortCut "${SHORTCUT}" "${EXE}" "" "${EXE}" 0

!ifdef REGISTER_PROTOCOL
  WriteRegStr HKCU "${PROTOCOL}" "" "URL:Hikoo Protocol"
  WriteRegStr HKCU "${PROTOCOL}" "URL Protocol" ""
  WriteRegStr HKCU "${PROTOCOL}\DefaultIcon" "" '"${EXE}",0'
  WriteRegStr HKCU "${PROTOCOL}\shell\open\command" "" '${COMMAND}'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!endif

  ; Migrate verified legacy flat install (Programs\<AppName>) without ever recursively deleting the Hikoo family parent.
  StrCmp $1 '"${LEGACY_UNINSTALLER}"' 0 skip_legacy_cleanup
  StrCmp "$INSTDIR" "${LEGACY_DIR}" skip_legacy_cleanup 0
  nsExec::ExecToLog /TIMEOUT=30000 '"$3" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\hikoo-stop.ps1" -Migrate -Target "${EXE}" -Legacy "${LEGACY_DIR}\app\${APP_EXE}"'
  Pop $2
  ${If} $2 != "0"
    DetailPrint "自启任务迁移失败，已保留旧版程序。"
    Goto skip_legacy_cleanup
  ${EndIf}
  ClearErrors
  RMDir /r "${LEGACY_DIR}\app"
  Delete "${LEGACY_UNINSTALLER}"
  Delete "${LEGACY_SHORTCUT}"
  IfErrors legacy_cleanup_busy 0
  RMDir "${LEGACY_DIR}"
  ClearErrors
  Goto skip_legacy_cleanup
legacy_cleanup_busy:
  MessageBox MB_ICONEXCLAMATION|MB_OK "新版 ${APP_NAME} 已安装完成，但旧版平铺目录中部分文件正被占用未能清理。请先在系统托盘选择「退出 Hikoo 与后台服务」后重新运行安装程序以完成清理。"
skip_legacy_cleanup:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  !insertmacro StopHikooProcesses "${EXE}" "-Uninstall"
!ifdef REGISTER_PROTOCOL
  ReadRegStr $0 HKCU "${PROTOCOL}\shell\open\command" ""
  StrCmp $0 '${COMMAND}' 0 +2
  DeleteRegKey HKCU "${PROTOCOL}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!endif

  ReadRegStr $0 HKCU "${UNINSTALL}" "UninstallString"
  StrCmp $0 '"$INSTDIR\Uninstall.exe"' 0 skip_reg_cleanup
  DeleteRegKey HKCU "${UNINSTALL}"
  Delete "${SHORTCUT}"
  RMDir "${SM_FAMILY_DIR}"
skip_reg_cleanup:
  RMDir /r "$INSTDIR\app"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  RMDir "$LOCALAPPDATA\Programs\${FAMILY_DIR_NAME}"
SectionEnd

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
  FileOpen $2 "$PLUGINSDIR\hikoo-stop.mjs" w
  ${If} ${Errors}
    Abort "无法准备 ${APP_NAME} 安装程序的退出检查。"
  ${EndIf}
  FileWrite $2 `import { pathToFileURL } from 'node:url';$\r$\n`
  FileWrite $2 `const [, , modulePath, pid, home] = process.argv;$\r$\n`
  FileWrite $2 `let client;$\r$\n`
  FileWrite $2 `try {$\r$\n`
  FileWrite $2 `  const { ThroneClient } = await import(pathToFileURL(modulePath).href);$\r$\n`
  FileWrite $2 `  client = await ThroneClient.connect({ home: home || undefined, role: 'control', existingOnly: true });$\r$\n`
  FileWrite $2 `  const status = await client.request('daemon.status', {}, 2000, { reconnect: false });$\r$\n`
  FileWrite $2 `  if (status.pid === Number(pid)) await client.request('daemon.shutdown', {}, 4000, { reconnect: false });$\r$\n`
  FileWrite $2 `} catch (error) {$\r$\n`
  FileWrite $2 `  console.error('Could not request graceful Hikoo daemon shutdown:', error.message);$\r$\n`
  FileWrite $2 `} finally { client?.close(); }$\r$\n`
  FileClose $2
  ${If} ${Errors}
    Abort "无法准备 ${APP_NAME} 安装程序的退出检查。"
  ${EndIf}
  FileOpen $2 "$PLUGINSDIR\hikoo-stop.ps1" w
  ${If} ${Errors}
    Abort "无法准备 ${APP_NAME} 安装程序的退出检查。"
  ${EndIf}
  FileWrite $2 `param([string]$$Target, [string]$$Legacy, [string]$$Control, [switch]$$Uninstall)$\r$\n`
  FileWrite $2 `$$ErrorActionPreference = 'Stop'$\r$\n`
  FileWrite $2 `$$owned = @($$Target)$\r$\n`
  FileWrite $2 `if ($$Legacy) { $$owned += $$Legacy }$\r$\n`
  FileWrite $2 `if (!$$Uninstall -and !($$owned | Where-Object { Test-Path -LiteralPath $$_ -PathType Leaf })) { exit 0 }$\r$\n`
  FileWrite $2 `$$tasks = @(Get-ScheduledTask | Where-Object {$\r$\n`
  FileWrite $2 `  $$_.TaskPath -eq '\' -and $$_.TaskName -like 'com.hikoohq.throne.*' -and$\r$\n`
  FileWrite $2 `    ($$_.Actions | Where-Object { $$_.Execute -and $$owned -contains [Environment]::ExpandEnvironmentVariables($$_.Execute.Trim('"')) })$\r$\n`
  FileWrite $2 `})$\r$\n`
  FileWrite $2 `function Read-Option([string]$$Line, [string]$$Name) {$\r$\n`
  FileWrite $2 `  $$match = [regex]::Match($$Line, '(?:^|\s)"?' + [regex]::Escape($$Name) + '"?\s+(?:"([^"]+)"|([^\s"]+))')$\r$\n`
  FileWrite $2 `  if ($$match.Groups[1].Success) { return $$match.Groups[1].Value }$\r$\n`
  FileWrite $2 `  return $$match.Groups[2].Value$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `$$name = [IO.Path]::GetFileName($$Target).Replace("'", "''")$\r$\n`
  FileWrite $2 `$$items = @(Get-CimInstance Win32_Process -Filter "Name = '$$name'" | Where-Object { $$owned -contains $$_.ExecutablePath })$\r$\n`
  FileWrite $2 `$$waiting = @()$\r$\n`
  FileWrite $2 `foreach ($$item in $$items) {$\r$\n`
  FileWrite $2 `  $$p = Get-Process -Id $$item.ProcessId -ErrorAction SilentlyContinue$\r$\n`
  FileWrite $2 `  if (!$$p -or $$p.Path -ne $$item.ExecutablePath) { continue }$\r$\n`
  FileWrite $2 `  $$waiting += $$p$\r$\n`
  FileWrite $2 `  if ($$item.CommandLine -match '(?:^|\s)"?--throne-service"?(?:\s|$$)|[\\/]daemon-entry\.mjs(?:["\s]|$$)') {$\r$\n`
  FileWrite $2 `    $$module = Join-Path (Split-Path $$item.ExecutablePath) 'resources\app.asar\node_modules\@hikoo-core\ai-throne-runtime\dist\index.js'$\r$\n`
  FileWrite $2 `    $$env:ELECTRON_RUN_AS_NODE = '1'$\r$\n`
  FileWrite $2 `    $$env:HIKOO_PRIVATE_HOME = Read-Option $$item.CommandLine '--hikoo-private-home'$\r$\n`
  FileWrite $2 `    $$homePath = Read-Option $$item.CommandLine '--hikoo-home'$\r$\n`
  FileWrite $2 `    & $$item.ExecutablePath $$Control $$module $$item.ProcessId $$homePath$\r$\n`
  FileWrite $2 `    [void]$$p.WaitForExit(8000)$\r$\n`
  FileWrite $2 `  } else {$\r$\n`
  FileWrite $2 `    [void]$$p.CloseMainWindow()$\r$\n`
  FileWrite $2 `  }$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `foreach ($$task in $$tasks) {$\r$\n`
  FileWrite $2 `  if ((Get-ScheduledTask -TaskName $$task.TaskName -TaskPath $$task.TaskPath -ErrorAction SilentlyContinue).State -eq 'Running') {$\r$\n`
  FileWrite $2 `    Stop-ScheduledTask -InputObject $$task$\r$\n`
  FileWrite $2 `  }$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `$$deadline = [DateTime]::UtcNow.AddSeconds(6)$\r$\n`
  FileWrite $2 `foreach ($$p in $$waiting) {$\r$\n`
  FileWrite $2 `  $$remaining = [int][Math]::Max(0, ($$deadline - [DateTime]::UtcNow).TotalMilliseconds)$\r$\n`
  FileWrite $2 `  if (!$$p.WaitForExit($$remaining)) { throw 'Hikoo is still running.' }$\r$\n`
  FileWrite $2 `  $$p.Dispose()$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileWrite $2 `if ($$Uninstall) {$\r$\n`
  FileWrite $2 `  foreach ($$task in $$tasks) {$\r$\n`
  FileWrite $2 `    if ($$task.Triggers | Where-Object { $$_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }) {$\r$\n`
  FileWrite $2 `      Unregister-ScheduledTask -InputObject $$task -Confirm:$$false$\r$\n`
  FileWrite $2 `    }$\r$\n`
  FileWrite $2 `  }$\r$\n`
  FileWrite $2 `}$\r$\n`
  FileClose $2
  ${If} ${Errors}
    Abort "无法准备 ${APP_NAME} 安装程序的退出检查。"
  ${EndIf}
  StrCpy $2 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${If} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    StrCpy $2 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
  nsExec::ExecToLog /TIMEOUT=30000 '"$2" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\hikoo-stop.ps1" -Target "${target}" -Control "$PLUGINSDIR\hikoo-stop.mjs" ${extra}'
  Pop $2
  ${If} $2 != "0"
    Abort "无法退出 ${APP_NAME}。请在系统托盘选择「退出 Hikoo 与后台服务」后重试。"
  ${EndIf}
!macroend

Section "${APP_NAME}"
  SetShellVarContext current
  ReadRegStr $1 HKCU "${UNINSTALL}" "UninstallString"
  !insertmacro StopHikooProcesses "${EXE}" '-Legacy "${LEGACY_DIR}\app\${APP_EXE}"'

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

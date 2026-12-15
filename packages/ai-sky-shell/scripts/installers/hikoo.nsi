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

Section "${APP_NAME}"
  SetShellVarContext current
  ReadRegStr $1 HKCU "${UNINSTALL}" "UninstallString"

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

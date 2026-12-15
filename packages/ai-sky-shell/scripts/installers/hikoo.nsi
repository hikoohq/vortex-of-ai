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
  !define INSTALL_DIR_NAME "${APP_NAME}"
!endif

Name "${APP_NAME}"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\${INSTALL_DIR_NAME}"
RequestExecutionLevel user

!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\${BUNDLE_ID}"
!define EXE "$INSTDIR\app\${APP_EXE}"
!define SHORTCUT "$SMPROGRAMS\${APP_NAME}.lnk"
!ifdef REGISTER_PROTOCOL
  !define PROTOCOL "Software\Classes\hikoo"
  !define COMMAND '"${EXE}" "%1"'
!endif

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "${APP_NAME}"
  SetShellVarContext current
  SetOutPath "$INSTDIR\app"
  ClearErrors
  File /r "${APP_DIR}\*.*"
  IfErrors 0 +2
  Abort "Could not install ${APP_NAME}. Close any running ${APP_NAME} windows and retry."
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  CreateShortCut "${SHORTCUT}" "${EXE}"

!ifdef REGISTER_PROTOCOL
  WriteRegStr HKCU "${PROTOCOL}" "" "URL:Hikoo Protocol"
  WriteRegStr HKCU "${PROTOCOL}" "URL Protocol" ""
  WriteRegStr HKCU "${PROTOCOL}\DefaultIcon" "" '"${EXE}",0'
  WriteRegStr HKCU "${PROTOCOL}\shell\open\command" "" '${COMMAND}'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!endif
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
  StrCmp $0 '"$INSTDIR\Uninstall.exe"' 0 +3
  DeleteRegKey HKCU "${UNINSTALL}"
  Delete "${SHORTCUT}"
  RMDir /r "$INSTDIR\app"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd

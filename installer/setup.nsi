Unicode true
!include "MUI2.nsh"
!include "x64.nsh"

Name "WeLearn Studio"
OutFile "${SETUP_FILE}"
InstallDir "$LOCALAPPDATA\Programs\WeLearn Studio"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "WeLearn Studio"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "FileDescription" "WeLearn Studio Installer"
VIAddVersionKey "FileVersion" "${APP_VERSION}"

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\WeLearn Studio"
Var DesktopFolder
Var TestRoot

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "WeLearn Studio requires 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  SetShellVarContext current
  StrCpy $DesktopFolder "$DESKTOP"
  ReadEnvStr $TestRoot "WELEARN_INSTALLER_TEST_ROOT"
  ${If} $TestRoot != ""
    StrCpy $INSTDIR "$TestRoot\installed"
    StrCpy $DesktopFolder "$TestRoot\Desktop"
    CreateDirectory "$DesktopFolder"
  ${EndIf}
FunctionEnd

Section "WeLearn Studio"
  ClearErrors
  SetOutPath "$INSTDIR\program"
  File /r "${PAYLOAD}\*"
  IfErrors installFailed
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  IfErrors installFailed
  SetOutPath "$INSTDIR\program"
  CreateShortcut "$DesktopFolder\WeLearn Studio.lnk" "$INSTDIR\program\WeLearn Studio.exe"
  IfErrors installFailed
  ${If} $TestRoot == ""
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "WeLearn Studio"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" '"$INSTDIR\program\WeLearn Studio.exe"'
    WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
    IfErrors installFailed
  ${EndIf}
  Goto installed

  installFailed:
    SetErrorLevel 2
    Abort "Installation failed. Close WeLearn Studio and try again."

  installed:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  StrCpy $DesktopFolder "$DESKTOP"
  ReadEnvStr $TestRoot "WELEARN_INSTALLER_TEST_ROOT"
  ${If} $TestRoot != ""
    StrCpy $DesktopFolder "$TestRoot\Desktop"
  ${EndIf}
  SetOutPath "$TEMP"
  !include "${UNINSTALL_FILES}"
  Delete "$DesktopFolder\WeLearn Studio.lnk"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  ${If} $TestRoot == ""
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ${EndIf}
SectionEnd

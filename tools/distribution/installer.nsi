Unicode true
!cd "${PACKAGE_DIR}"
RequestExecutionLevel user
ManifestDPIAware true

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WordFunc.nsh"

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\com.vslight.desktop"
!ifdef UPDATER
  !define ENTRY "svlight-launcher.exe"
!else
  !define ENTRY "svlight.exe"
!endif
!define WEBVIEW_KEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "SVLight"
OutFile "SVLight-${VERSION}-windows-x64-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\SVLight"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "SVLight"
VIAddVersionKey "FileDescription" "Installation de SVLight"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Énergies Territoires"
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"

!insertmacro MUI_PAGE_LICENSE "LICENSE.txt"
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "French"

!macro Fail message
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel 1
  Quit
!macroend

!macro LockMaintenance
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Global\com.vslight.desktop.maintenance") p.r0 ?e'
  Pop $1
  ${If} $0 P= 0
  ${OrIf} $1 = 183
    !insertmacro Fail "Une installation ou désinstallation de SVLight est déjà en cours."
  ${EndIf}
!macroend

!macro CheckExecutableAvailable
  ${If} ${FileExists} "$INSTDIR\svlight.exe"
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\svlight.exe", i 0x40000000, i 7, p 0, i 3, i 0x80, p 0) p.r0'
    ${If} $0 P= -1
      !insertmacro Fail "SVLight est en cours d’utilisation ou son exécutable est inaccessible. Fermez toutes ses fenêtres, puis réessayez."
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

Function .onInit
  SetShellVarContext current
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\SVLight"
  !insertmacro LockMaintenance

  ; L'installateur NSIS 32 bits lit la vue 32 bits de HKLM.
  SetRegView 32
  ReadRegStr $0 HKLM "${WEBVIEW_KEY}" "pv"
  ${VersionCompare} "$0" "0.0.0.0" $1
  ${If} $0 == ""
  ${OrIf} $1 != 1
    ReadRegStr $0 HKCU "${WEBVIEW_KEY}" "pv"
    ${VersionCompare} "$0" "0.0.0.0" $1
    ${If} $0 == ""
    ${OrIf} $1 != 1
      IfSilent missing_webview
      MessageBox MB_YESNO|MB_ICONEXCLAMATION "Microsoft Edge WebView2 Runtime est requis. Ouvrir la page Microsoft pour installer le programme Evergreen, puis relancer cet installateur ?" IDNO missing_webview
      ExecShell "open" "https://developer.microsoft.com/microsoft-edge/webview2/#download"
      missing_webview:
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
  SetRegView 64
FunctionEnd

Section "SVLight (obligatoire)"
  SectionIn RO
  !insertmacro CheckExecutableAvailable
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors install_failed
  !ifdef UPDATER
    File /oname=svlight-launcher.exe "svlight.exe"
    IfErrors install_failed
  !endif
  File /oname=svlight.exe.new "svlight.exe"
  IfErrors install_failed
  ; Le remplacement se fait dans le même répertoire. En cas d'échec
  ; (exécutable en cours d'utilisation, par exemple), garder la version en place.
  System::Call 'kernel32::MoveFileExW(w "$INSTDIR\svlight.exe.new", w "$INSTDIR\svlight.exe", i 9) i.r0'
  ${If} $0 = 0
    Delete "$INSTDIR\svlight.exe.new"
    !insertmacro Fail "Impossible de remplacer SVLight. Fermez toutes ses fenêtres, puis réessayez."
  ${EndIf}
  File "LICENSE.txt"
  File "Exemple-SVLight.zip"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "SVLight"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Énergies Territoires"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\svlight.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '$\"$INSTDIR\uninstall.exe$\"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  CreateShortcut "$SMPROGRAMS\SVLight.lnk" "$INSTDIR\${ENTRY}"
  IfErrors install_failed
  Goto install_done
  install_failed:
    Delete "$INSTDIR\svlight.exe.new"
    !insertmacro Fail "L’installation de SVLight est incomplète. Relancez le même installateur après avoir vérifié l’espace disque et les droits du compte."
  install_done:
SectionEnd

Section /o "Raccourci Bureau"
  ClearErrors
  CreateShortcut "$DESKTOP\SVLight.lnk" "$INSTDIR\${ENTRY}"
  ${If} ${Errors}
    !insertmacro Fail "Le raccourci Bureau n’a pas pu être créé."
  ${EndIf}
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "DesktopShortcut" 1
SectionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\SVLight"
  !insertmacro LockMaintenance
FunctionEnd

Section "Uninstall"
  !insertmacro CheckExecutableAvailable
  Delete "$INSTDIR\svlight.exe"
  Delete "$INSTDIR\svlight-launcher.exe"
  ${If} ${FileExists} "$INSTDIR\svlight.exe"
    !insertmacro Fail "Fermez toutes les fenêtres SVLight avant de désinstaller l’application."
  ${EndIf}
  Delete "$INSTDIR\svlight.exe.new"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\Exemple-SVLight.zip"
  Delete "$SMPROGRAMS\SVLight.lnk"
  ReadRegDWORD $0 HKCU "${UNINSTALL_KEY}" "DesktopShortcut"
  ${If} $0 = 1
    Delete "$DESKTOP\SVLight.lnk"
  ${EndIf}
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd

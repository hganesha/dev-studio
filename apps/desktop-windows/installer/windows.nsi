Unicode true
Name "Dev Studio"
OutFile "/out/DevStudio-Windows-x64.exe"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Dev Studio"
SetCompressor zlib
ShowInstDetails show
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
Section "Dev Studio"
  SetShellVarContext current
  SetRegView 64
  SetOutPath "$INSTDIR\releases\${BUILD_ID}"
  File "/stage/node.exe"
  File "/stage/launcher.cjs"
  File "/stage/backend.tar.gz"
  File "/stage/backend.sha256"
  File "/stage/Studio.ps1"
  File "/stage/node-LICENSE"
  ClearErrors
  CreateShortCut "$SMPROGRAMS\Dev Studio.lnk" "$OUTDIR\node.exe" '"$OUTDIR\launcher.cjs"'
  IfErrors 0 shortcutReady
    Abort "Could not update the Dev Studio shortcut."
  shortcutReady:
  WriteRegStr HKCU "Software\Dev Studio" "Release" "$OUTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dev Studio" "DisplayName" "Dev Studio"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dev Studio" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  Delete "$SMPROGRAMS\Dev Studio.lnk"
  RMDir /r "$INSTDIR\releases"
  DeleteRegKey HKCU "Software\Dev Studio"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dev Studio"
SectionEnd

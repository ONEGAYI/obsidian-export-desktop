; Tauri's /UPDATE path skips the old uninstaller, so retire the old app-owned
; sidecar after copying the new script. Do not touch any user paths or data.
!macro NSIS_HOOK_POSTINSTALL
  Delete "$INSTDIR\obsidian-export.exe"
!macroend

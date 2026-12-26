!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; The standard Tauri cleanup has already switched to the current user.
    ; Remove only the files Farink owns, including in a portable installation.
    Delete "$APPDATA\Farink\known_hosts.json"
    Delete "$APPDATA\Farink\connections.json"
    RMDir "$APPDATA\Farink"

    ${If} ${FileExists} "$INSTDIR\portable"
      Delete "$INSTDIR\data\known_hosts.json"
      Delete "$INSTDIR\data\connections.json"
      RMDir "$INSTDIR\data"
    ${EndIf}
  ${EndIf}
!macroend

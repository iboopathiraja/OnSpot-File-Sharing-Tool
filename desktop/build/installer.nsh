; OnSpot installer look and behaviour (electron-builder picks this file up as nsis.include).
;
; Light theme, three steps: Welcome -> Installing -> Finish.
; - Welcome and Finish show a wide banner across the top (installerSidebar.bmp /
;   installerFinish.bmp, drawn 1:1 for 125 % scaling) with the title and text centred below it on
;   white. The window itself is white too, and the progress bar is a flat OnSpot blue.
; - "Preparing OnSpot for first launch": right after the files are copied, OnSpot.exe is started
;   once with --warmup (it exits immediately). Windows Defender scans a freshly written app the
;   first time it runs, which used to happen after Finish was clicked and left nothing on screen
;   for up to a minute. Now that scan happens while the progress bar is still showing.
; - Finish hides the installer window straight away and starts OnSpot as the signed-in user.

; Draw at the real display scale (otherwise Windows stretches the whole window and it looks soft).
ManifestDPIAware true

!define MUI_BGCOLOR "FFFFFF"
!define MUI_TEXTCOLOR "0B1430"
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH "NoStretchNoCrop"
!define MUI_HEADERIMAGE_BITMAP_STRETCH "FitControl"
!define MUI_INSTFILESPAGE_PROGRESSBAR "smooth"
!ifndef BUILD_UNINSTALLER
  !define MUI_CUSTOMFUNCTION_GUIINIT onspotGuiInit
!endif

!macro onspotBanner NAME SCALE
  File "/oname=$PLUGINSDIR\onspot-${NAME}-${SCALE}.bmp" "${BUILD_RESOURCES_DIR}\banners\${NAME}-${SCALE}.bmp"
!macroend

!macro onspotRefreshLink LINK
  ${if} ${FileExists} "${LINK}"
    Delete "${LINK}"
    CreateShortCut "${LINK}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "${LINK}", p 0)'
  ${endif}
!macroend

!macro customInit
  !ifndef BUILD_UNINSTALLER
    InitPluginsDir
    ; banners for each display scale; the pages pick the one that fits 1:1
    !insertmacro onspotBanner welcome 100
    !insertmacro onspotBanner welcome 125
    !insertmacro onspotBanner welcome 150
    !insertmacro onspotBanner welcome 175
    !insertmacro onspotBanner welcome 200
    !insertmacro onspotBanner finish 100
    !insertmacro onspotBanner finish 125
    !insertmacro onspotBanner finish 150
    !insertmacro onspotBanner finish 175
    !insertmacro onspotBanner finish 200
  !endif
!macroend

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "Welcome to OnSpot"
  !define MUI_WELCOMEPAGE_TEXT "Share files, links, text and your clipboard between this PC and your Android phone, instantly and privately over your own Wi-Fi.$\r$\n$\r$\nClick Install to set up OnSpot ${VERSION}. It only takes a moment."
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW onspotWelcomeShow
  !insertmacro MUI_PAGE_WELCOME
!macroend

; Inserted right before the "Installing" page, so these defines apply to it.
!macro customPageAfterChangeDir
  !define MUI_PAGE_HEADER_TEXT "Installing OnSpot"
  !define MUI_PAGE_HEADER_SUBTEXT "Hang tight, this only takes a few seconds."
  !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Installation complete"
  !define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "OnSpot was installed successfully."
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW onspotInstShow
!macroend

!macro customFinishPage
  Function StartApp
    ; Get the installer off screen first, so the click feels instant.
    HideWindow
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  !define MUI_FINISHPAGE_TITLE "You're all set"
  !define MUI_FINISHPAGE_TEXT "Open OnSpot on your phone, stay on the same Wi-Fi, and your devices will find each other automatically."
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_TEXT "Launch OnSpot now"
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW onspotFinishShow
  !insertmacro MUI_PAGE_FINISH
!macroend

!macro customInstall
  SetDetailsPrint textonly
  DetailPrint "Preparing OnSpot for first launch..."
  SetDetailsPrint none
  nsExec::Exec /TIMEOUT=90000 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --warmup'
  Pop $0
  ; New icon everywhere: electron-builder keeps the existing shortcuts on an update, and Windows
  ; keeps showing the icon it cached for them (the taskbar takes OnSpot's icon from the Start
  ; menu shortcut). Recreate the shortcuts that exist and tell Explorer they and the exe changed.
  !insertmacro onspotRefreshLink "$newStartMenuLink"
  !insertmacro onspotRefreshLink "$newDesktopLink"
  System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$appExe", p 0)'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
  nsExec::Exec '"$SYSDIR\ie4uinit.exe" -show'
  Pop $0
  SetDetailsPrint both
!macroend

; Functions that touch MUI's controls must come after MUI declares them (customHeader runs
; after the pages are defined).
!macro customHeader
BrandingText " "
!ifndef BUILD_UNINSTALLER
  Var onspotTitleFont
  Var onspotTextFont
  Var onspotHeroBitmap
  Var onspotW
  Var onspotH
  Var onspotHeroH
  Var onspotBW

  Function onspotFonts
    ${if} $onspotTitleFont == ""
      CreateFont $onspotTitleFont "Segoe UI Semibold" "16" "600"
      CreateFont $onspotTextFont "Segoe UI" "10" "400"
    ${endif}
  FunctionEnd

  Function onspotGuiInit
    Call onspotFonts
    ; white window, Segoe UI Semibold header title
    SetCtlColors $HWNDPARENT "" "FFFFFF"
    GetDlgItem $0 $HWNDPARENT 1028
    SetCtlColors $0 "A0A8BC" "FFFFFF"
    GetDlgItem $0 $HWNDPARENT 1037
    CreateFont $1 "Segoe UI Semibold" "10" "600"
    SendMessage $0 ${WM_SETFONT} $1 0
    GetDlgItem $0 $HWNDPARENT 1038
    CreateFont $1 "Segoe UI" "9" "400"
    SendMessage $0 ${WM_SETFONT} $1 0
  FunctionEnd

  ; Size of a full-window page ($0 = page) -> $onspotW, $onspotH; banner height keeps the
  ; artwork's 581 x 200 proportions at any display scale.
  Function onspotMeasure
    System::Call '*(i, i, i, i) p .r9'
    System::Call 'user32::GetClientRect(p r0, p r9)'
    System::Call '*$9(i, i, i .s, i .s)'
    Pop $onspotW
    Pop $onspotH
    System::Free $9
    IntOp $onspotHeroH $onspotW * 200
    IntOp $onspotHeroH $onspotHeroH / 581
  FunctionEnd

  ; Pick the banner drawn for this display scale: $R4 = "welcome" / "finish" ->
  ; $R7 = file, $onspotBW x $onspotHeroH = its size in pixels.
  Function onspotPickBanner
    ${if} $onspotW < 523
      StrCpy $8 100
      StrCpy $onspotBW 465
      StrCpy $onspotHeroH 160
    ${elseif} $onspotW < 639
      StrCpy $8 125
      StrCpy $onspotBW 581
      StrCpy $onspotHeroH 200
    ${elseif} $onspotW < 755
      StrCpy $8 150
      StrCpy $onspotBW 697
      StrCpy $onspotHeroH 240
    ${elseif} $onspotW < 871
      StrCpy $8 175
      StrCpy $onspotBW 813
      StrCpy $onspotHeroH 280
    ${else}
      StrCpy $8 200
      StrCpy $onspotBW 930
      StrCpy $onspotHeroH 320
    ${endif}
    StrCpy $R7 "$PLUGINSDIR\onspot-$R4-$8.bmp"
  FunctionEnd

  ; Move control $1 to x=$2 y=$3 w=$4 h=$5 (pixels) and centre its text if $6 == 1.
  Function onspotPlace
    System::Call 'user32::SetWindowPos(p r1, p 0, i r2, i r3, i r4, i r5, i 0x0014)'
    ${if} $6 == 1
      System::Call 'user32::GetWindowLongW(p r1, i -16) i .r7'
      IntOp $7 $7 & 0xFFFFFFE0 ; clear the static type, then SS_CENTER
      IntOp $7 $7 | 1
      System::Call 'user32::SetWindowLongW(p r1, i -16, i r7)'
    ${endif}
  FunctionEnd

  ; Lay out a welcome/finish page: banner on top, title and text centred below.
  ; $R0 page, $R1 image, $R2 title, $R3 text, $R4 banner file, $R5 text height (% of page)
  Function onspotLayout
    StrCpy $0 $R0
    Call onspotMeasure
    Call onspotPickBanner
    StrCpy $1 $R1
    IntOp $2 $onspotW - $onspotBW
    IntOp $2 $2 / 2
    StrCpy $3 0
    StrCpy $4 $onspotBW
    StrCpy $5 $onspotHeroH
    StrCpy $6 0
    Call onspotPlace
    ${NSD_SetStretchedImage} $R1 $R7 $onspotHeroBitmap
    ; title
    StrCpy $1 $R2
    StrCpy $2 24
    IntOp $3 $onspotH * 3
    IntOp $3 $3 / 100
    IntOp $3 $3 + $onspotHeroH
    IntOp $4 $onspotW - 48
    IntOp $5 $onspotH * 11
    IntOp $5 $5 / 100
    StrCpy $6 1
    Call onspotPlace
    SendMessage $R2 ${WM_SETFONT} $onspotTitleFont 1
    SetCtlColors $R2 "0B1430" "FFFFFF"
    ; text
    StrCpy $1 $R3
    IntOp $2 $onspotW / 10
    IntOp $3 $onspotH * 15
    IntOp $3 $3 / 100
    IntOp $3 $3 + $onspotHeroH
    IntOp $4 $onspotW * 8
    IntOp $4 $4 / 10
    IntOp $5 $onspotH * $R5
    IntOp $5 $5 / 100
    StrCpy $6 1
    Call onspotPlace
    SendMessage $R3 ${WM_SETFONT} $onspotTextFont 1
    SetCtlColors $R3 "4A5573" "FFFFFF"
  FunctionEnd

  Function onspotWelcomeShow
    Call onspotFonts
    StrCpy $R0 $mui.WelcomePage
    StrCpy $R1 $mui.WelcomePage.Image
    StrCpy $R2 $mui.WelcomePage.Title
    StrCpy $R3 $mui.WelcomePage.Text
    StrCpy $R4 "welcome"
    StrCpy $R5 30
    Call onspotLayout
    ; the next step installs straight away
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:Install"
  FunctionEnd

  Function onspotFinishShow
    Call onspotFonts
    StrCpy $R0 $mui.FinishPage
    StrCpy $R1 $mui.FinishPage.Image
    StrCpy $R2 $mui.FinishPage.Title
    StrCpy $R3 $mui.FinishPage.Text
    StrCpy $R4 "finish"
    StrCpy $R5 14
    Call onspotLayout
    ; "Launch OnSpot now", centred under the text
    StrCpy $1 $mui.FinishPage.Run
    IntOp $4 $onspotW * 36
    IntOp $4 $4 / 100
    IntOp $2 $onspotW - $4
    IntOp $2 $2 / 2
    IntOp $3 $onspotH * 32
    IntOp $3 $3 / 100
    IntOp $3 $3 + $onspotHeroH
    IntOp $5 $onspotH * 7
    IntOp $5 $5 / 100
    StrCpy $6 0
    Call onspotPlace
    SendMessage $mui.FinishPage.Run ${WM_SETFONT} $onspotTextFont 1
    SetCtlColors $mui.FinishPage.Run "0B1430" "FFFFFF"
    ; nothing to go back to or cancel any more: show Finish alone
    GetDlgItem $0 $HWNDPARENT 1
    ShowWindow $0 ${SW_SHOW}
    GetDlgItem $0 $HWNDPARENT 3
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 2
    ShowWindow $0 ${SW_HIDE}
    ; ...in the bottom-right corner, where Cancel sits
    System::Call '*(i, i, i, i) p .r9'
    System::Call 'user32::GetWindowRect(p r0, p r9)'
    System::Call 'user32::MapWindowPoints(p 0, p $HWNDPARENT, p r9, i 2)'
    System::Call '*$9(i .r3, i .r4)'
    System::Free $9
    GetDlgItem $1 $HWNDPARENT 1
    System::Call 'user32::SetWindowPos(p r1, p 0, i r3, i r4, i 0, i 0, i 0x0015)'
  FunctionEnd

  Function onspotInstShow
    ; Same look as Welcome and Finish: full window, banner on top, a large title, a slim
    ; OnSpot-blue progress bar and the current step underneath.
    Call muiPageLoadFullWindow
    FindWindow $R0 "#32770" "" $HWNDPARENT
    ; stretch the page over the header area (MUI's full-window placeholder, control 1044)
    GetDlgItem $2 $HWNDPARENT 1044
    System::Call '*(i, i, i, i) p .r9'
    System::Call 'user32::GetWindowRect(p r2, p r9)'
    System::Call 'user32::MapWindowPoints(p 0, p $HWNDPARENT, p r9, i 2)'
    System::Call '*$9(i .r3, i .r4, i .r5, i .r6)'
    System::Free $9
    IntOp $5 $5 - $3
    IntOp $6 $6 - $4
    System::Call 'user32::SetWindowPos(p $R0, p 0, i r3, i r4, i r5, i r6, i 0x0014)'
    SetCtlColors $R0 "" "FFFFFF"
    StrCpy $0 $R0
    Call onspotMeasure
    StrCpy $6 0
    ; banner (the welcome artwork, drawn for this display scale)
    StrCpy $R4 "welcome"
    Call onspotPickBanner
    IntOp $2 $onspotW - $onspotBW
    IntOp $2 $2 / 2
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i 0x5000000E, i r2, i 0, i $onspotBW, i $onspotHeroH, p $R0, p 0, p 0, p 0) p .r1'
    System::Call 'user32::LoadImageW(p 0, w "$R7", i 0, i $onspotBW, i $onspotHeroH, i 0x10) p .r2'
    SendMessage $1 0x0172 0 $2
    ; title
    IntOp $3 $onspotH * 5
    IntOp $3 $3 / 100
    IntOp $3 $3 + $onspotHeroH
    IntOp $5 $onspotH * 11
    IntOp $5 $5 / 100
    IntOp $4 $onspotW - 48
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "Installing OnSpot", i 0x50000001, i 24, i r3, i r4, i r5, p $R0, p 0, p 0, p 0) p .r1'
    SendMessage $1 ${WM_SETFONT} $onspotTitleFont 1
    SetCtlColors $1 "0B1430" "FFFFFF"
    ; progress bar: slim, flat, no border
    GetDlgItem $1 $R0 1004
    System::Call 'uxtheme::SetWindowTheme(p r1, w " ", w " ")'
    System::Call 'user32::GetWindowLongW(p r1, i -20) i .r7'
    IntOp $7 $7 & 0xFFFDFDFF
    System::Call 'user32::SetWindowLongW(p r1, i -20, i r7)'
    SendMessage $1 0x0409 0 0x00FF6B1D
    SendMessage $1 0x2001 0 0x00F7EDE8
    IntOp $2 $onspotW / 5
    IntOp $3 $onspotH * 19
    IntOp $3 $3 / 100
    IntOp $3 $3 + $onspotHeroH
    IntOp $4 $onspotW * 3
    IntOp $4 $4 / 5
    IntOp $5 $onspotH * 2
    IntOp $5 $5 / 100
    System::Call 'user32::SetWindowPos(p r1, p 0, i r2, i r3, i r4, i r5, i 0x0034)'
    ; current step, centred under the bar
    GetDlgItem $1 $R0 1006
    SetCtlColors $1 "6A7593" "FFFFFF"
    SendMessage $1 ${WM_SETFONT} $onspotTextFont 1
    IntOp $3 $onspotH * 24
    IntOp $3 $3 / 100
    IntOp $3 $3 + $onspotHeroH
    IntOp $5 $onspotH * 8
    IntOp $5 $5 / 100
    StrCpy $6 1
    Call onspotPlace
    ; no "Show details" button or details list
    GetDlgItem $1 $R0 1027
    ShowWindow $1 ${SW_HIDE}
    GetDlgItem $1 $R0 1016
    ShowWindow $1 ${SW_HIDE}
    ; no buttons while installing (they would only sit there disabled)
    GetDlgItem $1 $HWNDPARENT 1
    ShowWindow $1 ${SW_HIDE}
    GetDlgItem $1 $HWNDPARENT 2
    ShowWindow $1 ${SW_HIDE}
    GetDlgItem $1 $HWNDPARENT 3
    ShowWindow $1 ${SW_HIDE}
    ; repaint everything we moved
    System::Call 'user32::RedrawWindow(p $HWNDPARENT, p 0, p 0, i 0x0485)'
  FunctionEnd
!endif
!macroend

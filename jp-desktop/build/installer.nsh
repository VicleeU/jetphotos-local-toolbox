; 图片试车台 NSIS 安装器自定义脚本
; 注意：本文件必须以 UTF-8 with BOM 保存（NSIS Unicode 版本依赖 BOM 正确识别中文）。

; 安装 / 升级初始化（.onInit）：先强制结束残留或僵死的旧进程（含子进程），
; 避免旧进程占用安装目录导致“图片试车台 无法关闭，请手动关闭后重试”。
!macro customInit
  DetailPrint `Stopping running "${PRODUCT_NAME}" processes...`
  nsExec::ExecToStack `"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}" /T`
  Pop $R0
  Pop $R1
  ${if} $R0 == 0
    ; 确实结束了进程：等待句柄与文件锁释放
    Sleep 2000
  ${endif}
!macroend

; 覆盖默认 CHECK_APP_RUNNING（安装与卸载共用）：
; 再次确认旧进程是否已退出，最多重试 3 次（每次间隔 1 秒并重新强制结束）；
; 仍被占用（例如句柄被其他进程持有）则提示重启后重试并直接退出，不再循环弹框。
!macro customCheckAppRunning
  StrCpy $R1 0
  jp_app_check_loop:
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
    ${if} $R0 != 0
      Goto jp_app_check_done
    ${endif}
    IntOp $R1 $R1 + 1
    ${if} $R1 > 3
      Goto jp_app_check_still_running
    ${endif}
    DetailPrint `Waiting for "${PRODUCT_NAME}" to close...`
    nsExec::ExecToLog `"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}" /T`
    Pop $R0
    Sleep 1000
    Goto jp_app_check_loop
  jp_app_check_still_running:
    DetailPrint `"${PRODUCT_NAME}" is still running and could not be closed automatically.`
    MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} 正在运行且无法自动结束。$\r$\n请重启 Windows 后重新运行安装程序完成替换。" IDOK
    Quit
  jp_app_check_done:
!macroend

!macro customInstall
  ${if} ${FileExists} "$INSTDIR\resources\icon.ico"
    ${if} ${FileExists} "$newDesktopLink"
      Delete "$newDesktopLink"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$INSTDIR\resources\icon.ico" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    ${endIf}
    ${if} ${FileExists} "$newStartMenuLink"
      Delete "$newStartMenuLink"
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$INSTDIR\resources\icon.ico" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${endIf}
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${endIf}
!macroend

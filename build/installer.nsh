; This replaces the default retry-and-kill path. A host with no window can
; still own a running engine or an unanswered approval.
!macro checkTarscaseDirectory DIR
  ${If} "${DIR}" != ""
  ${AndIf} ${FileExists} "${DIR}\tarscase.exe"
    System::Call 'kernel32::CreateFileW(w "${DIR}\tarscase.exe", i 0x40000000, i 0, p 0, i 3, i 0, p 0) p.r0'
    ${If} $0 == -1
      MessageBox MB_OK|MB_ICONEXCLAMATION "tarscase 仍在使用或安装目录不可写。请先处理活动任务和批准请求，再退出应用并重新运行安装程序。如有托盘图标，可右键选择「退出 tarscase」。" /SD IDOK
      SetErrorLevel 1618
      Quit
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

!macro saveTarscaseRuntime PREVIOUS BACKUP
    ${If} ${PREVIOUS} != ""
    ${AndIf} ${FileExists} "${PREVIOUS}\resources\app.asar"
    ${AndIf} ${FileExists} "${PREVIOUS}\tarscase.exe"
      CreateDirectory "${BACKUP}"
      GetTempFileName $R7 "${BACKUP}"
      Delete "$R7"
      CreateDirectory "$R7"
      ; Copy only the runtime and resources used to launch the previous version.
      ExecWait '"$SYSDIR\robocopy.exe" "${PREVIOUS}" "$R7" tarscase.exe *.dll *.pak *.bin *.dat vk_swiftshader_icd.json /R:0 /W:0 /NJH /NJS' $R6
      ${If} $R6 < 8
        ExecWait '"$SYSDIR\robocopy.exe" "${PREVIOUS}\resources" "$R7\resources" /E /XJ /R:0 /W:0 /NJH /NJS' $R6
      ${EndIf}
      ${If} $R6 < 8
        ExecWait '"$SYSDIR\robocopy.exe" "${PREVIOUS}\locales" "$R7\locales" *.pak /R:0 /W:0 /NJH /NJS' $R6
      ${EndIf}
      ${If} $R6 >= 8
        MessageBox MB_OK "无法保存可启动的旧版，升级已停止。" /SD IDOK
        SetErrorLevel 5
        Quit
      ${EndIf}
      WriteINIStr "${BACKUP}\last.ini" "recovery" "executable" "$R7\tarscase.exe"
    ${EndIf}
!macroend

!macro customCheckAppRunning
  !insertmacro checkTarscaseDirectory "$INSTDIR"
  !ifndef BUILD_UNINSTALLER
    ReadRegStr $R8 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    !insertmacro checkTarscaseDirectory "$R8"
    !insertmacro saveTarscaseRuntime "$R8" "$LOCALAPPDATA\tarscase-rollback"
  !endif
!macroend

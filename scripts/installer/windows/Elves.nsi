Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WinMessages.nsh"
!ifndef VERSION
!define VERSION "0.0.0"
!endif
!define ROOT "..\..\.."
Name "Elves"
OutFile "${ROOT}\dist\windows\Elves-${VERSION}-windows-x64-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\Elves"
InstallDirRegKey HKCU "Software\Elves" "InstallDir"
; 默认以当前用户运行，装在用户目录时无需 UAC 弹窗；
; 用户要求（2026-12-01）：针对已安装在 Program Files 等受保护目录的既有程序必须原路径覆盖安装，不得要求改路径。
; 当目标目录无写删权限或检测到高权限运行中的 Elves 客户端时，自动以 ShellExecuteExW(runas) 按需提权，
; 经由当前用户 %TEMP% 下的临时 INI 上下文透传 ELVES_USER_PROFILE / ELVES_USER_LOCALAPPDATA（及已有自定义 ELVES_STATE_DIR）
; 与快捷方式目录，同时透传 /S、/D= 或 _?= 及真实退出码，避免异账户 UAC 读错用户目录或触发 state_dir_redirected。
RequestExecutionLevel user
; 用户要求显著缩短安装包编译耗时（消除 NSIS 单线程固实 LZMA 4～5 分钟瓶颈）：
; 构建期由 Node 多线程 zstd 将主程序预压为 elves-payload.zst，NSIS 层关闭二次压缩（SetCompress off），
; 安装阶段由随包释放到 $PLUGINSDIR 的轻量纯 Rust 解压器 elves-unpack.exe 流式解压并校验 SHA-256（不安装到 $INSTDIR）。
SetCompress off
!define MUI_ICON "${ROOT}\apps\elves\src-tauri\icons\elves-app-icon.ico"
!define MUI_UNICON "${ROOT}\apps\elves\src-tauri\icons\elves-app-icon.ico"
!define MUI_WELCOMEPAGE_TITLE "欢迎使用 Elves 安装向导"
!define MUI_WELCOMEPAGE_TEXT "本向导将为您安装或覆盖升级 Elves ${VERSION}。$\r$\n$\r$\n覆盖升级时，安装程序会自动先关闭运行中的客户端再安全停止后台服务，并完整保留您的设置、会话与历史数据。$\r$\n$\r$\n点击「下一步」继续。"
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择 Elves 的安装目录。点击「安装」开始安装。"
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "安装目录"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW DirectoryPageShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryPageLeave
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
; 完成页直接运行 Elves；若安装器曾提权运行，则通过 elves.exe --launch-unelevated 经交互桌面 Shell 令牌安全降权启动，
; 独立代理管理器不自动启动。
!define MUI_FINISHPAGE_TITLE "Elves 安装完成"
!define MUI_FINISHPAGE_TEXT "Elves ${VERSION} 已安装就绪，您的设置、会话与历史数据均已保留。$\r$\n$\r$\n点击「完成」关闭向导。"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchElves
!define MUI_FINISHPAGE_RUN_TEXT "立即运行 Elves"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "即将从以下位置卸载 Elves 程序文件与快捷方式。$\r$\n$\r$\n您的配置、密钥、会话历史与本地数据仍保留在 %USERPROFILE%\.elves 目录中，不会被删除。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
Var ElevatedRetry
Var UserProfileDir
Var UserAppDataDir
Var UserLocalAppDataDir
Var CustomStateDir
Var UserDesktopDir
Var UserSmProgramsDir
Var IsExistingInstall
Var UseMachineRegistry
Var CliInstallDir
Var CliPluginsDir
Var ElevationReason
; 用户要求（2026-11-21）：安装/卸载只执行一次关停检查，不再轮询 150 次；
; helper 按系统代码页逐行输出关停结论、每条说明（会话、状态、在途请求）和完整日志位置。
; 用户第二次确认：安装和卸载一律放行。执行中的 Codex 留在 Elves 私有服务里继续（安装后新版自动接上），
; 没有执行中的会话时 Codex 一并关闭；新版 Harness 不再返回 busy，busy 只会来自尚未升级的旧版。
; 卸载传 --shutdown-mode=uninstall，只用于提示“卸载后不会再有 Elves 接上”。
; 用户第三次确认（2026-11-21）：安装程序自己关闭 Elves，任何情况下都不要求用户先退出，也不中止安装或卸载；
; helper 的退出码只决定安装日志里的说明，随后 StopElves 按当前 Windows 会话精确结束剩余的 Elves 进程。
; 用户要求（2026-12-01）：安装和卸载必须先关闭 Harness 客户端（含独立会话窗口、托盘与代理管理器），
; 再执行 PrepareShutdown 优雅关闭 `--harness-service` 服务端，避免服务端先退出导致客户端界面变成连接失败；
; 若检测到高权限运行中的客户端返回 740，则先按需 UAC 提权再继续关停，绝不在高权限客户端未关闭时提前停服。
; 用户要求（2026-11-30）：关闭进程后，数据迁移必须取得独占锁并校验成功；失败停止启用新版，保留备份。
; 用户要求：安装与卸载全程仅管理 Elves 自身程序、进程、快捷方式及注册表项，不干扰其他无关应用；
; 旧版配置与数据在安装阶段单向同步到新版 `~/.elves` 目录，保留旧目录不变。
!define SHUTDOWN_BUSY_EXIT_CODE 10
!define ELEVATION_REQUIRED_EXIT_CODE 740

!macro DefinePathElevationHelpers UN
  ; 校验目录是否为合法 Windows 绝对路径（形如 X:\... 且不包含 .. 穿越段，拒绝相对路径与异常输入）。
  ; 输入：栈顶路径；输出：栈顶 "1"（合法）或 "0"（非法）。
  Function ${UN}IsValidAbsDir
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    StrCpy $R5 "0"
    StrLen $R1 $R0
    ${If} $R1 >= 3
      StrCpy $R2 $R0 1 1
      StrCpy $R3 $R0 1 2
      ${If} $R2 == ":"
      ${AndIf} $R3 == "\"
        System::Call 'Shlwapi::PathIsRelativeW(t R0) i .R4'
        ${If} $R4 = 0
          StrCpy $R5 "1"
          ; 逐字符扫描拒绝含 \..\ 或结尾 \.. 的路径段，防止上下文路径穿越。
          StrCpy $R2 0
          ${DoWhile} $R2 < $R1
            StrCpy $R3 $R0 2 $R2
            ${If} $R3 == ".."
              StrCpy $R4 "0"
              ${If} $R2 = 0
                StrCpy $R4 "1"
              ${Else}
                IntOp $R3 $R2 - 1
                StrCpy $R3 $R0 1 $R3
                ${If} $R3 == "\"
                ${OrIf} $R3 == "/"
                  StrCpy $R4 "1"
                ${EndIf}
              ${EndIf}
              ${If} $R4 == "1"
                IntOp $R3 $R2 + 2
                ${If} $R3 >= $R1
                  StrCpy $R5 "0"
                  ${ExitDo}
                ${Else}
                  StrCpy $R3 $R0 1 $R3
                  ${If} $R3 == "\"
                  ${OrIf} $R3 == "/"
                    StrCpy $R5 "0"
                    ${ExitDo}
                  ${EndIf}
                ${EndIf}
              ${EndIf}
            ${EndIf}
            IntOp $R2 $R2 + 1
          ${Loop}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    StrCpy $R0 $R5
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; 规范化用于 GetFileAttributesW 的路径：保留盘符根目录的末尾 \（如 D:\），去除普通目录多余末尾 \。
  Function ${UN}NormalizeDirForAttr
    Exch $R0
    Push $R1
    Push $R2
    StrLen $R1 $R0
    ${If} $R1 = 2
      StrCpy $R2 $R0 1 1
      ${If} $R2 == ":"
        StrCpy $R0 "$R0\"
      ${EndIf}
    ${Else}
      ${Do}
        StrLen $R1 $R0
        ${If} $R1 <= 3
          ${ExitDo}
        ${EndIf}
        StrCpy $R2 $R0 1 -1
        ${If} $R2 != "\"
          ${ExitDo}
        ${EndIf}
        StrCpy $R0 $R0 -1
      ${Loop}
    ${EndIf}
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; 检测机器级 HKLM 注册表（InstallDir / Uninstall InstallLocation）是否归属当前 $INSTDIR。
  ; 去除普通目录末尾反斜杠后执行大小写不敏感比较；输出栈顶 "1"（匹配）或 "0"（不匹配）。
  Function ${UN}IsHklmOwnedByInstDir
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    StrCpy $R3 "0"
    Push "$INSTDIR"
    Call ${UN}NormalizeDirForAttr
    Pop $R0
    ${If} $R0 != ""
      ReadRegStr $R1 HKLM "Software\Elves" "InstallDir"
      ${If} $R1 != ""
        Push $R1
        Call ${UN}NormalizeDirForAttr
        Pop $R1
        ${If} $R1 == $R0
          StrCpy $R3 "1"
        ${EndIf}
      ${EndIf}
      ${If} $R3 != "1"
        ReadRegStr $R2 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "InstallLocation"
        ${If} $R2 != ""
          Push $R2
          Call ${UN}NormalizeDirForAttr
          Pop $R2
          ${If} $R2 == $R0
            StrCpy $R3 "1"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    StrCpy $R0 $R3
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; 检测已有目标可执行文件是否具备 DELETE | FILE_WRITE_DATA 权限（文件不存在时跳过返回 "1"）。
  ; 若返回 ERROR_SHARING_VIOLATION (32)（例如当前用户运行中进程映射锁），则再单独核验 DELETE 权限，
  ; 区分“运行中占用（后续 StopClients 处理）”与“只读/ACL 保护（需管理员提权）”。
  Function ${UN}CheckFileWriteDeleteAccess
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    StrCpy $R4 "1"
    System::Call 'Kernel32::GetFileAttributesW(t R0) i .R1'
    ${If} $R1 <> -1
      ; 0x00010002 = DELETE (0x10000) | FILE_WRITE_DATA (0x2), share = 7, OPEN_EXISTING = 3
      System::Call 'Kernel32::CreateFileW(t R0, i 0x00010002, i 7, p 0, i 3, i 0x80, p 0) p .R2 ? e'
      Pop $R3
      ${If} $R2 <> -1
      ${AndIf} $R2 <> 0
        System::Call 'Kernel32::CloseHandle(p R2)'
        StrCpy $R4 "1"
      ${ElseIf} $R3 = 2
        StrCpy $R4 "1"
      ${ElseIf} $R3 = 32
        System::Call 'Kernel32::CreateFileW(t R0, i 0x00010000, i 7, p 0, i 3, i 0x80, p 0) p .R2 ? e'
        Pop $R3
        ${If} $R2 <> -1
        ${AndIf} $R2 <> 0
          System::Call 'Kernel32::CloseHandle(p R2)'
          StrCpy $R4 "1"
        ${Else}
          StrCpy $R4 "0"
        ${EndIf}
      ${Else}
        StrCpy $R4 "0"
      ${EndIf}
    ${EndIf}
    StrCpy $R0 $R4
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; 校验目标目录是否可写：
  ; 返回 "1" = 目录可写且已有程序文件具备写删权限；
  ; 返回 "0" = 权限不足，需要管理员提权；
  ; 返回 "-1" = 路径无效（遇到普通文件或无效驱动器），不得继续上爬或误弹 UAC。
  Function ${UN}CheckDirWritable
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    Push $R7
    Push $R8

    StrCpy $R3 "-1"
    ; NSIS 内部可能把盘符根目录 $INSTDIR 规范成 "D:"，先还原为 "D:\" 再校验合法绝对路径。
    Push $R0
    Call ${UN}NormalizeDirForAttr
    Pop $R0
    Push $R0
    Call ${UN}IsValidAbsDir
    Pop $R1
    ${If} $R1 == "1"
      StrCpy $R7 $R0
      StrCpy $R3 "0"

      ; 使用 Win32 GetFileAttributesW 区分不存在 (-1)、目录 (& 0x10) 与普通文件；
      ; 空盘根目录（如 E:\）同样可准确识别为目录，遇普通文件或不存在驱动器直接返回 -1。
      ${Do}
        ${If} $R0 == ""
          StrCpy $R3 "-1"
          ${ExitDo}
        ${EndIf}
        System::Call 'Kernel32::GetFileAttributesW(t R0) i .R4'
        ${If} $R4 <> -1
          IntOp $R5 $R4 & 0x10
          ${If} $R5 = 0
            StrCpy $R3 "-1"
            ${ExitDo}
          ${EndIf}
          System::Call 'Kernel32::GetCurrentProcessId() i .R5'
          StrCpy $R6 $R0 1 -1
          ${If} $R6 == "\"
            StrCpy $R6 "$R0.elves-write-probe-$R5.tmp"
          ${Else}
            StrCpy $R6 "$R0\.elves-write-probe-$R5.tmp"
          ${EndIf}
          ClearErrors
          FileOpen $R2 "$R6" w
          ${IfNot} ${Errors}
            FileClose $R2
            ClearErrors
            Delete "$R6"
            ${IfNot} ${Errors}
              ${IfNot} ${FileExists} "$R6"
                StrCpy $R3 "1"
              ${EndIf}
            ${EndIf}
          ${EndIf}
          ${ExitDo}
        ${EndIf}
        ${${UN}GetParent} "$R0" $R1
        ${If} $R1 == ""
          StrCpy $R3 "-1"
          ${ExitDo}
        ${EndIf}
        Push $R1
        Call ${UN}NormalizeDirForAttr
        Pop $R1
        ${If} $R1 == ""
        ${OrIf} $R1 == $R0
          StrCpy $R3 "-1"
          ${ExitDo}
        ${EndIf}
        StrCpy $R0 $R1
      ${Loop}

      ; 目录本身可写时，对已有目标程序文件额外核验写删权限（不存在则自动跳过），
      ; 防止只读或受 ACL 保护的既有 EXE 绕过探测导致覆盖/卸载阶段失败。
      ${If} $R3 == "1"
        StrCpy $R8 $R7 1 -1
        ${If} $R8 == "\"
          StrCpy $R8 $R7
        ${Else}
          StrCpy $R8 "$R7\"
        ${EndIf}
        Push "$R8elves.exe"
        Call ${UN}CheckFileWriteDeleteAccess
        Pop $R1
        ${If} $R1 != "1"
          StrCpy $R3 "0"
        ${EndIf}
        ${If} $R3 == "1"
          Push "$R8elves-manager.exe"
          Call ${UN}CheckFileWriteDeleteAccess
          Pop $R1
          ${If} $R1 != "1"
            StrCpy $R3 "0"
          ${EndIf}
        ${EndIf}
        ${If} $R3 == "1"
          Push "$R8uninstall.exe"
          Call ${UN}CheckFileWriteDeleteAccess
          Pop $R1
          ${If} $R1 != "1"
            StrCpy $R3 "0"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}

    StrCpy $R0 $R3
    Pop $R8
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; 将提权前原交互用户的目录上下文写入 %TEMP% 临时 INI，
  ; 规避 NSIS 1024 字节命令行截断风险，同时避免通过长命令行传递含空格/反斜杠路径。
  Function ${UN}WriteElevationContext
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    System::Call 'Kernel32::GetCurrentProcessId() i .R1'
    System::Call 'Kernel32::GetTickCount() i .R2'
    StrCpy $R0 "$TEMP\elves-elevate-$R1-$R2.ini"
    Delete "$R0"
    ; 预写 UTF-16LE BOM，确保 Windows WritePrivateProfileStringW 以 Unicode 写入 INI，
    ; 避免非中文系统代码页下含非 ANSI 字符的用户目录路径被破坏为 '?'。
    ClearErrors
    FileOpen $R3 "$R0" w
    ${IfNot} ${Errors}
      FileWriteUTF16LE /BOM $R3 ""
      FileClose $R3
    ${EndIf}
    WriteINIStr "$R0" "Context" "ELEVATED" "1"
    WriteINIStr "$R0" "Context" "USER_PROFILE" "$UserProfileDir"
    WriteINIStr "$R0" "Context" "USER_APPDATA" "$UserAppDataDir"
    WriteINIStr "$R0" "Context" "USER_LOCALAPPDATA" "$UserLocalAppDataDir"
    ; 仅当原非提权环境本就存在自定义 ELVES_STATE_DIR 时才透传；
    ; 常规安装留空，让提权进程经 ELVES_USER_PROFILE 定位 ~/.elves 且保持 state_dir_redirected() == false。
    WriteINIStr "$R0" "Context" "STATE_DIR" "$CustomStateDir"
    WriteINIStr "$R0" "Context" "USER_DESKTOP" "$UserDesktopDir"
    WriteINIStr "$R0" "Context" "USER_SMPROGRAMS" "$UserSmProgramsDir"
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  Function ${UN}InitUserContext
    Push $0
    Push $1
    Push $2
    Push $3

    StrCpy $ElevatedRetry "0"
    StrCpy $UserProfileDir "$PROFILE"
    StrCpy $UserAppDataDir "$APPDATA"
    StrCpy $UserLocalAppDataDir "$LOCALAPPDATA"
    StrCpy $UserDesktopDir "$DESKTOP"
    StrCpy $UserSmProgramsDir "$SMPROGRAMS"
    StrCpy $CustomStateDir ""
    ; 非提权态优先保留外部已配置的自定义 ELVES_STATE_DIR（用于隔离开发与验收），不得覆盖。
    ClearErrors
    ReadEnvStr $2 "ELVES_STATE_DIR"
    ${IfNot} ${Errors}
    ${AndIf} $2 != ""
      Push $2
      Call ${UN}IsValidAbsDir
      Pop $3
      ${If} $3 == "1"
        StrCpy $CustomStateDir $2
      ${EndIf}
    ${EndIf}

    ${${UN}GetParameters} $0
    ClearErrors
    ${${UN}GetOptions} $0 "/ELVES_CTX=" $1
    ${IfNot} ${Errors}
    ${AndIf} $1 != ""
      Push $1
      Call ${UN}IsValidAbsDir
      Pop $3
      ${If} $3 == "1"
      ${AndIf} ${FileExists} "$1"
        ReadINIStr $2 "$1" "Context" "ELEVATED"
        ${If} $2 == "1"
          StrCpy $ElevatedRetry "1"
        ${EndIf}
        ReadINIStr $2 "$1" "Context" "USER_PROFILE"
        ${If} $2 != ""
          Push $2
          Call ${UN}IsValidAbsDir
          Pop $3
          ${If} $3 == "1"
            StrCpy $UserProfileDir $2
            System::Call 'Kernel32::SetEnvironmentVariableW(t "ELVES_USER_PROFILE", t r2)'
          ${EndIf}
        ${EndIf}
        ReadINIStr $2 "$1" "Context" "USER_APPDATA"
        ${If} $2 != ""
          Push $2
          Call ${UN}IsValidAbsDir
          Pop $3
          ${If} $3 == "1"
            StrCpy $UserAppDataDir $2
          ${EndIf}
        ${EndIf}
        ReadINIStr $2 "$1" "Context" "USER_LOCALAPPDATA"
        ${If} $2 != ""
          Push $2
          Call ${UN}IsValidAbsDir
          Pop $3
          ${If} $3 == "1"
            StrCpy $UserLocalAppDataDir $2
            System::Call 'Kernel32::SetEnvironmentVariableW(t "ELVES_USER_LOCALAPPDATA", t r2)'
          ${EndIf}
        ${EndIf}
        ReadINIStr $2 "$1" "Context" "STATE_DIR"
        ${If} $2 != ""
          Push $2
          Call ${UN}IsValidAbsDir
          Pop $3
          ${If} $3 == "1"
            StrCpy $CustomStateDir $2
            System::Call 'Kernel32::SetEnvironmentVariableW(t "ELVES_STATE_DIR", t r2)'
          ${EndIf}
        ${EndIf}
        ReadINIStr $2 "$1" "Context" "USER_DESKTOP"
        ${If} $2 != ""
          Push $2
          Call ${UN}IsValidAbsDir
          Pop $3
          ${If} $3 == "1"
            StrCpy $UserDesktopDir $2
          ${EndIf}
        ${EndIf}
        ReadINIStr $2 "$1" "Context" "USER_SMPROGRAMS"
        ${If} $2 != ""
          Push $2
          Call ${UN}IsValidAbsDir
          Pop $3
          ${If} $3 == "1"
            StrCpy $UserSmProgramsDir $2
          ${EndIf}
        ${EndIf}
        ; 读取后立即清理临时上下文文件，不残留于 %TEMP%。
        Delete "$1"
      ${EndIf}
    ${EndIf}

    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; 使用 ShellExecuteExW(runas, SEE_MASK_NOCLOSEPROCESS) 启动提权子进程并等待其结束，
  ; 经 WaitForSingleObject + GetExitCodeProcess 透传真实退出码。
  ; 调用约定：Push "<target_exe>" ; Push "<parameters>" ; Call ${UN}RunElevatedAndWait ; Pop $code
  ; 返回值："-1" 表示发起失败或用户取消 UAC，否则为子进程退出码。
  Function ${UN}RunElevatedAndWait
    Exch $R1 ; $R1 = parameters
    Exch
    Exch $R0 ; $R0 = target_exe
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    Push $R7
    Push $R8

    System::Call '*(&t16 "runas") p .R2'
    System::Call '*(&t${NSIS_MAX_STRLEN} R0) p .R3'
    System::Call '*(&t${NSIS_MAX_STRLEN} R1) p .R4'
    ; SHELLEXECUTEINFOW: fMask = 0x40 (SEE_MASK_NOCLOSEPROCESS), nShow = 1 (SW_SHOWNORMAL)
    System::Call '*(&l4, i 0x40, p $HWNDPARENT, p R2, p R3, p R4, p 0, i 1, p 0, p 0, p 0, p 0, i 0, p 0, p 0) p .R5'
    System::Call 'Shell32::ShellExecuteExW(p R5) i .R6'
    ${If} $R6 <> 0
      System::Call '*$R5(i, i, p, p, p, p, p, i, p, p, p, p, i, p, p .R7)'
      ${If} $R7 <> 0
        System::Call 'Kernel32::WaitForSingleObject(p R7, i -1) i .'
        StrCpy $R8 "1"
        System::Call 'Kernel32::GetExitCodeProcess(p R7, *i .R8) i .'
        System::Call 'Kernel32::CloseHandle(p R7)'
      ${Else}
        StrCpy $R8 "0"
      ${EndIf}
    ${Else}
      StrCpy $R8 "-1"
    ${EndIf}

    System::Free $R5
    System::Free $R4
    System::Free $R3
    System::Free $R2

    StrCpy $R0 $R8
    Pop $R8
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Exch $R0
    Exch
    Pop $R1
  FunctionEnd
!macroend
!insertmacro DefinePathElevationHelpers ""
!insertmacro DefinePathElevationHelpers "un."

; 规范化传给 Rust helper（--install-dir / --package-dir）的双引号内目录参数：
; 普通目录去掉末尾多余反斜杠，盘符根目录（如 D:\ 或 NSIS 规范化的 D:）转义为 D:\\，
; 避免 Windows 命令行解析器把 "D:\" 误判为转义引号吞掉后续参数，或把 "D:" 判为非绝对路径。
Function FormatCliDirArg
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R0
  Call NormalizeDirForAttr
  Pop $R0
  StrLen $R1 $R0
  ${If} $R1 = 3
    StrCpy $R2 $R0 1 1
    StrCpy $R3 $R0 1 2
    ${If} $R2 == ":"
    ${AndIf} $R3 == "\"
      StrCpy $R0 "$R0\"
    ${EndIf}
  ${ElseIf} $R1 > 0
    StrCpy $R2 $R0 1 -1
    ${If} $R2 == "\"
      StrCpy $R0 "$R0\"
    ${EndIf}
  ${EndIf}
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

; 发起安装器按需 UAC 提权、等待提权子进程完成并透传其真实退出码，随后退出当前非提权进程。
Function ElevateInstallerAndQuit
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4

  Call WriteElevationContext
  Pop $0
  Push "$INSTDIR"
  Call NormalizeDirForAttr
  Pop $4
  ${If} ${Silent}
    StrCpy $1 '/S /ELVES_CTX="$0" /D=$4'
  ${Else}
    StrCpy $1 '/ELVES_CTX="$0" /D=$4'
  ${EndIf}
  ${If} $HWNDPARENT <> 0
    HideWindow
  ${EndIf}

  Push "$EXEPATH"
  Push "$1"
  Call RunElevatedAndWait
  Pop $2
  Delete "$0"

  ${If} $2 == "-1"
    ${IfNot} ${Silent}
      ${If} $ElevationReason == "client"
        MessageBox MB_ICONEXCLAMATION|MB_OK "检测到正在以管理员权限运行的 Elves 客户端，需要管理员权限才能先安全关闭它。$\r$\n$\r$\n本次未停止后台服务，也未修改任何程序或数据。请重新运行安装程序并在系统提示中允许管理员权限。"
      ${Else}
        MessageBox MB_ICONEXCLAMATION|MB_OK "需要管理员权限才能写入目标安装目录：$\r$\n$INSTDIR$\r$\n$\r$\n本次未修改任何程序或数据，请重新运行安装程序并在系统提示中允许管理员权限。"
      ${EndIf}
    ${EndIf}
    SetErrorLevel 1
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
    Quit
  ${EndIf}

  ; 提权安装成功后，若提权子进程已将当前 $INSTDIR 登记到机器级 HKLM 注册表，
  ; 在原标准用户上下文同步清理旧 HKCU 条目，避免“应用和功能”残留双份卸载项。
  ${If} $2 == "0"
    Call IsHklmOwnedByInstDir
    Pop $3
    ${If} $3 == "1"
      DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves"
      DeleteRegKey HKCU "Software\Elves"
    ${EndIf}
  ${EndIf}
  SetErrorLevel $2
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Quit
FunctionEnd

; 发起卸载器按需 UAC 提权：先复制临时卸载副本到 %TEMP% 并以 _?=$INSTDIR 启动，
; 既确保同步获取真实退出码、透传 /S，又不锁住 $INSTDIR\uninstall.exe 影响自身删除；
; 成功后在原标准用户上下文同步清理 HKCU 注册表，避免异账户 UAC 残留卸载项。
Function un.ElevateUninstallerAndQuit
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7

  Call un.WriteElevationContext
  Pop $0
  System::Call 'Kernel32::GetCurrentProcessId() i .r3'
  System::Call 'Kernel32::GetTickCount() i .r4'
  StrCpy $5 "$TEMP\elves-uninst-$3-$4.exe"
  StrCpy $6 "0"
  ClearErrors
  CopyFiles /SILENT "$EXEPATH" "$5"
  ${IfNot} ${Errors}
  ${AndIf} ${FileExists} "$5"
    StrCpy $6 "1"
  ${Else}
    StrCpy $5 "$EXEPATH"
  ${EndIf}

  Push "$INSTDIR"
  Call un.NormalizeDirForAttr
  Pop $7
  ${If} ${Silent}
    StrCpy $1 '/S /ELVES_CTX="$0" _?=$7'
  ${Else}
    StrCpy $1 '/ELVES_CTX="$0" _?=$7'
  ${EndIf}
  ${If} $HWNDPARENT <> 0
    HideWindow
  ${EndIf}

  Push "$5"
  Push "$1"
  Call un.RunElevatedAndWait
  Pop $2
  Delete "$0"
  ${If} $6 == "1"
    Delete "$5"
  ${EndIf}

  ${If} $2 == "-1"
    ${IfNot} ${Silent}
      ${If} $ElevationReason == "client"
        MessageBox MB_ICONEXCLAMATION|MB_OK "检测到正在以管理员权限运行的 Elves 客户端，需要管理员权限才能先安全关闭它。$\r$\n$\r$\n本次未停止后台服务，也未删除任何文件。请重新运行卸载并允许管理员权限。"
      ${Else}
        MessageBox MB_ICONEXCLAMATION|MB_OK "需要管理员权限才能卸载以下目录中的 Elves：$\r$\n$INSTDIR$\r$\n$\r$\n本次未删除任何文件，请重新运行卸载并允许管理员权限。"
      ${EndIf}
    ${EndIf}
    SetErrorLevel 1
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
    Quit
  ${EndIf}

  ${If} $2 == "0"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves"
    DeleteRegKey HKCU "Software\Elves"
  ${EndIf}
  SetErrorLevel $2
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Quit
FunctionEnd

Function EnsureInstallDirWritableOrElevate
  Push $0
  Push $1
  Push $INSTDIR
  Call CheckDirWritable
  Pop $0
  ${If} $0 == "1"
    Pop $1
    Pop $0
    Return
  ${EndIf}
  ${If} $0 == "-1"
    ; 目标路径含普通文件或无效驱动器，提权也无法解决；直接报错而不误弹 UAC。
    ${If} ${Silent}
    ${OrIf} $IsExistingInstall == "1"
      ${IfNot} ${Silent}
        MessageBox MB_ICONSTOP|MB_OK "目标安装路径无效（包含普通文件或无效驱动器）：$\r$\n$INSTDIR$\r$\n$\r$\n请检查路径后重试。"
      ${EndIf}
      SetErrorLevel 1
      Pop $1
      Pop $0
      Abort
    ${EndIf}
    Pop $1
    Pop $0
    Return
  ${EndIf}
  UserInfo::GetAccountType
  Pop $1
  ${If} $1 != "Admin"
  ${AndIf} $ElevatedRetry != "1"
    ; 目标目录（例如历史已安装的 C:\Program Files (x86)\Elves）需要管理员权限；
    ; 自动以 ShellExecuteExW(runas) 提权并保留原目录与原用户上下文，不要求用户改路径。
    StrCpy $ElevationReason "dir"
    Pop $1
    Pop $0
    Call ElevateInstallerAndQuit
  ${EndIf}
  ; 已提权重试过或本身已是 Admin 仍无写删权限时，静默模式或锁定既有安装直接失败退出。
  ${If} ${Silent}
  ${OrIf} $IsExistingInstall == "1"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "当前没有写入目标安装目录的权限：$\r$\n$INSTDIR$\r$\n$\r$\n请检查目录及程序文件权限后重试。"
    ${EndIf}
    SetErrorLevel 1
    Pop $1
    Pop $0
    Abort
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

Function .onInit
  Call InitUserContext
  ; 非提权首次启动时兼容探测机器级 HKLM 与用户级 HKCU 中的已有安装目录，避免双份安装。
  ${If} $ElevatedRetry != "1"
  ${AndIfNot} ${FileExists} "$INSTDIR\elves.exe"
    ${If} $INSTDIR == "$LOCALAPPDATA\Programs\Elves"
      ReadRegStr $0 HKLM "Software\Elves" "InstallDir"
      ${If} $0 != ""
      ${AndIf} ${FileExists} "$0\elves.exe"
        StrCpy $INSTDIR $0
      ${Else}
        ReadRegStr $0 HKCU "Software\Elves" "InstallDir"
        ${If} $0 != ""
        ${AndIf} ${FileExists} "$0\elves.exe"
          StrCpy $INSTDIR $0
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\elves.exe"
    StrCpy $IsExistingInstall "1"
  ${Else}
    StrCpy $IsExistingInstall "0"
  ${EndIf}
  Call EnsureInstallDirWritableOrElevate
FunctionEnd

Function DirectoryPageShow
  ; 用户要求（2026-12-01）：针对本机已存在的 Elves 程序必须原路径覆盖安装，不允许要求或误导用户修改安装目录。
  ${If} $IsExistingInstall == "1"
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $1 $0 1019
    EnableWindow $1 0
    GetDlgItem $1 $0 1001
    EnableWindow $1 0
    GetDlgItem $1 $0 1006
    SendMessage $1 ${WM_SETTEXT} 0 "STR:检测到本机已安装 Elves，将在原有安装目录直接覆盖升级，并完整保留您的设置、会话与历史数据。$\r$\n$\r$\n已锁定原有安装位置，请直接点击「安装」继续。"
  ${EndIf}
FunctionEnd

Function DirectoryPageLeave
  Push $INSTDIR
  Call CheckDirWritable
  Pop $0
  ${If} $0 == "1"
    Return
  ${EndIf}
  ${If} $0 == "-1"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "安装目录无效（路径包含普通文件或无效驱动器）：$\r$\n$INSTDIR$\r$\n$\r$\n请选择有效的文件夹路径。"
    ${EndIf}
    Abort
  ${EndIf}
  UserInfo::GetAccountType
  Pop $1
  ${If} $1 != "Admin"
  ${AndIf} $ElevatedRetry != "1"
    StrCpy $ElevationReason "dir"
    Call ElevateInstallerAndQuit
  ${EndIf}
  ${IfNot} ${Silent}
    MessageBox MB_ICONSTOP|MB_OK "当前没有写入目录的权限：$\r$\n$INSTDIR$\r$\n$\r$\n请检查目录权限或以管理员身份运行后重试。"
  ${EndIf}
  Abort
FunctionEnd

Function LaunchElves
  UserInfo::GetAccountType
  Pop $0
  ${If} $0 == "Admin"
    ; 提权态通过 elves.exe --launch-unelevated 经交互桌面 Shell 令牌安全降权启动，
    ; 重建普通用户环境块，不受逗号路径、独立文件夹选项或异账户 UAC 影响；异常时再回退直接启动。
    nsExec::Exec '"$INSTDIR\elves.exe" --launch-unelevated "$INSTDIR\elves.exe"'
    Pop $1
    ${If} $1 != 0
      Exec '"$INSTDIR\elves.exe"'
    ${EndIf}
  ${Else}
    Exec '"$INSTDIR\elves.exe"'
  ${EndIf}
FunctionEnd

Function un.onInit
  Call un.InitUserContext
  Push $INSTDIR
  Call un.CheckDirWritable
  Pop $0
  ${If} $0 == "-1"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "卸载目录无效（路径包含普通文件或无效驱动器）：$\r$\n$INSTDIR"
    ${EndIf}
    SetErrorLevel 1
    Abort
  ${EndIf}
  ${If} $0 != "1"
    UserInfo::GetAccountType
    Pop $1
    ${If} $1 != "Admin"
    ${AndIf} $ElevatedRetry != "1"
      StrCpy $ElevationReason "dir"
      Call un.ElevateUninstallerAndQuit
    ${EndIf}
    ; 提权后或已是管理员仍无写删权限时明确拦截中止，绝不静默跳过删除文件。
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "当前没有权限移除目录中的 Elves 程序文件：$\r$\n$INSTDIR$\r$\n$\r$\n请检查目录及文件权限后重试。"
    ${EndIf}
    SetErrorLevel 1
    Abort
  ${EndIf}
  ; 即使安装目录本身对当前用户可写，若机器级 HKLM 注册表归属当前 $INSTDIR，
  ; 仍须在非管理员态按需提权卸载，确保完整清理 HKLM 注册表与“应用和功能”条目。
  Call un.IsHklmOwnedByInstDir
  Pop $2
  ${If} $2 == "1"
    UserInfo::GetAccountType
    Pop $1
    ${If} $1 != "Admin"
    ${AndIf} $ElevatedRetry != "1"
      StrCpy $ElevationReason "dir"
      Call un.ElevateUninstallerAndQuit
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro RemoveObsoleteElvesFiles DIRECTORY
  ; 仅清理 Elves 自身历史遗留文件和已内嵌的分散工具，不触碰其他无关程序。
  Delete "${DIRECTORY}\elves-management.exe"
  Delete "${DIRECTORY}\elves-cmd.exe"
  Delete "${DIRECTORY}\tools\windows-x64\rg.exe"
  Delete "${DIRECTORY}\tools\windows-x64\node_repl.exe"
  Delete "${DIRECTORY}\tools\windows-x64\node.exe"
  Delete "${DIRECTORY}\tools\windows-x64\LICENSE-MIT.txt"
  Delete "${DIRECTORY}\tools\windows-x64\LICENSE-UNLICENSE.txt"
  Delete "${DIRECTORY}\tools\windows-x64\LICENSE-NODE.txt"
  Delete "${DIRECTORY}\tools\tool-manifest.json"
  RMDir "${DIRECTORY}\tools\windows-x64"
  RMDir "${DIRECTORY}\tools"
!macroend
!macro RemoveObsoleteElvesShortcuts
  ; 仅清理 Elves 自身旧快捷方式，不触碰其他应用入口。
  Delete "$UserDesktopDir\Elves 远程会话.lnk"
  Delete "$UserDesktopDir\Elves 管理工具.lnk"
  Delete "$UserSmProgramsDir\Elves\Elves 远程会话.lnk"
  Delete "$UserSmProgramsDir\Elves\Elves 管理工具.lnk"
!macroend
; 用户要求覆盖升级后自动刷新 Windows 桌面、开始菜单与已固定任务栏快捷方式图标缓存：
; 仅触碰 Elves 自身已存在的快捷方式时间戳并调用 Shell 刷新 API（不重启 explorer.exe，不干扰其他无关应用，且全程无窗口）。
!macro NotifyShellItemUpdated ITEM_PATH
  ${If} ${FileExists} "${ITEM_PATH}"
    ; SHCNE_UPDATEITEM (0x00002000), SHCNF_PATHW (0x0005)
    System::Call 'Shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "${ITEM_PATH}", p 0)'
  ${EndIf}
!macroend
!macro TouchPinnedShortcutAndNotify SHORTCUT_PATH
  ${If} ${FileExists} "${SHORTCUT_PATH}"
    Push $0
    Push $1
    Push $2
    StrCpy $0 "${SHORTCUT_PATH}"
    ; 仅以 FILE_WRITE_ATTRIBUTES (0x100) 更新修改时间，不改写用户已有固定快捷方式属性。
    System::Call 'Kernel32::CreateFileW(t r0, i 0x100, i 7, p 0, i 3, i 0x80, p 0) p .r1'
    ${If} $1 != -1
    ${AndIf} $1 != 0
      System::Call '*(&i4 0, &i4 0) p .r2'
      ${If} $2 != 0
        System::Call 'Kernel32::GetSystemTimeAsFileTime(p r2)'
        System::Call 'Kernel32::SetFileTime(p r1, p 0, p 0, p r2)'
        System::Free $2
      ${EndIf}
      System::Call 'Kernel32::CloseHandle(p r1)'
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
    !insertmacro NotifyShellItemUpdated "${SHORTCUT_PATH}"
  ${EndIf}
!macroend
!macro RefreshElvesShellIcons
  Push $0
  Push $1
  !insertmacro NotifyShellItemUpdated "$INSTDIR\elves.exe"
  !insertmacro NotifyShellItemUpdated "$INSTDIR\elves-manager.exe"
  !insertmacro NotifyShellItemUpdated "$UserDesktopDir\Elves.lnk"
  !insertmacro NotifyShellItemUpdated "$UserSmProgramsDir\Elves\Elves.lnk"
  !insertmacro NotifyShellItemUpdated "$UserSmProgramsDir\Elves\Elves 代理管理器.lnk"
  ${If} $UserAppDataDir != ""
    !insertmacro TouchPinnedShortcutAndNotify "$UserAppDataDir\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Elves.lnk"
    !insertmacro TouchPinnedShortcutAndNotify "$UserAppDataDir\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Elves 代理管理器.lnk"
  ${EndIf}
  ; SHCNE_ASSOCCHANGED (0x08000000), SHCNF_IDLIST | SHCNF_FLUSH (0x1000)
  System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
  ; 同账户会话下静默触发 Windows 10/11 图标缓存刷新；32 位 NSIS 在 64 位系统需优先经 Sysnative 访问 64 位 System32\ie4uinit.exe。
  ${If} $PROFILE == $UserProfileDir
    StrCpy $0 ""
    ${If} ${FileExists} "$WINDIR\Sysnative\ie4uinit.exe"
      StrCpy $0 "$WINDIR\Sysnative\ie4uinit.exe"
    ${ElseIf} ${FileExists} "$SYSDIR\ie4uinit.exe"
      StrCpy $0 "$SYSDIR\ie4uinit.exe"
    ${EndIf}
    ${If} $0 != ""
      nsExec::Exec '"$0" -show'
      Pop $1
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend
!macro ShowErrorFileAndAbort ERROR_FILE FALLBACK_DIALOG SHORT_STATUS
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  StrCpy $R1 ""
  ${If} ${FileExists} "${ERROR_FILE}"
    ClearErrors
    FileOpen $R0 "${ERROR_FILE}" r
    ${IfNot} ${Errors}
      ${Do}
        ClearErrors
        FileReadUTF16LE $R0 $R2
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
        StrCpy $R1 "$R1$R2"
        StrLen $R3 $R1
        ${If} $R3 >= 820
          ${ExitDo}
        ${EndIf}
      ${Loop}
      FileClose $R0
    ${EndIf}
  ${EndIf}
  ${If} $R1 == ""
    StrCpy $R1 "${FALLBACK_DIALOG}"
  ${EndIf}
  ${IfNot} ${Silent}
    MessageBox MB_ICONSTOP|MB_OK "$R1"
  ${EndIf}
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
  SetErrorLevel 1
  Abort "${SHORT_STATUS}"
!macroend
!macro StopClients EXECUTABLE STEP_PREFIX ELEVATE_FN
  ; 用户要求（2026-12-01）：先关闭 Harness 客户端与代理管理器，再关闭服务端，避免客户端先变成连接失败。
  ; 若返回 740（检测到高权限运行中客户端），当前非管理员时立即按需 UAC 提权再继续关停，绝不提前停服。
  DetailPrint "${STEP_PREFIX}正在关闭运行中的 Elves 客户端…"
  ${If} ${FileExists} "${EXECUTABLE}"
    nsExec::ExecToLog '"${EXECUTABLE}" --stop-clients'
    Pop $0
    ${If} $0 == ${ELEVATION_REQUIRED_EXIT_CODE}
      UserInfo::GetAccountType
      Pop $1
      ${If} $1 != "Admin"
      ${AndIf} $ElevatedRetry != "1"
        DetailPrint "检测到以管理员权限运行的 Elves 客户端，正在请求管理员权限以安全关闭…"
        StrCpy $ElevationReason "client"
        Call ${ELEVATE_FN}
      ${Else}
        DetailPrint "无法关闭高权限运行中的 Elves 客户端（退出码 $0），已中止以避免提前停服。"
        ${IfNot} ${Silent}
          MessageBox MB_ICONSTOP|MB_OK "检测到无法关闭的运行中 Elves 客户端进程，本次未停止后台服务，也未修改程序文件。请先手动退出运行中的 Elves 后重试。"
        ${EndIf}
        SetErrorLevel 1
        Abort "无法关闭高权限运行中的 Elves 客户端，操作已中止。"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
!macro StopElves EXECUTABLE STEP_PREFIX
  DetailPrint "${STEP_PREFIX}正在确认当前会话后台进程已全部退出…"
  ; 优先由 helper 按当前 Windows 会话 PID 精确结束残余进程并等待内核句柄释放，
  ; 不再无条件跨会话执行 taskkill /IM；仅清理 Elves 自身残余进程。
  ${If} ${FileExists} "${EXECUTABLE}"
    nsExec::ExecToLog '"${EXECUTABLE}" --stop-remaining-elves'
    Pop $0
  ${EndIf}
!macroend
!macro PrepareShutdown EXECUTABLE LABEL OPERATION STEP_PREFIX
  ; 只说明结论，不 Abort：0 为已确认；busy 只会来自尚未升级的旧版（旧版的 Codex 是 Harness 子进程，
  ; 做不到退出后继续执行）；其他值为状态无法确认。三种情况都接着由 StopElves 关闭 Elves。
  DetailPrint "${STEP_PREFIX}正在安全停止 Elves 后台服务…"
  ${If} ${FileExists} "${EXECUTABLE}"
    nsExec::ExecToLog '"${EXECUTABLE}" --prepare-shutdown --shutdown-mode=${LABEL}'
    Pop $0
    ${If} $0 == ${SHUTDOWN_BUSY_EXIT_CODE}
      DetailPrint "旧版 Elves 判断仍有任务在执行，旧版做不到退出后继续执行；"
      DetailPrint "${OPERATION}程序将直接关闭旧版进程，这些任务会中断。"
    ${ElseIf} $0 != 0
      DetailPrint "未能确认后台状态（见上方说明），${OPERATION}程序将继续清理残余进程。"
    ${EndIf}
  ${EndIf}
!macroend
!macro MigrateLegacyData EXECUTABLE STEP_PREFIX
  ; 用户要求在安装包阶段识别旧版目录并将配置与数据单向同步到新版 `~/.elves`（含 `desktop`、`cli`），
  ; 旧目录保持只读不变；进入新格式迁移前必须确认来源同步成功，不能带着不完整数据继续启用新版。
  DetailPrint "${STEP_PREFIX}正在核对并同步旧版配置与数据…"
  Delete "$PLUGINSDIR\install-error.txt"
  nsExec::ExecToLog '"${EXECUTABLE}" --migrate-legacy-data --error-file "$PLUGINSDIR\install-error.txt"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "旧版配置同步未完成（退出码 $0），尚未替换已安装程序。"
    !insertmacro ShowErrorFileAndAbort "$PLUGINSDIR\install-error.txt" "旧版配置与数据同步未完成，尚未替换已安装的 Elves 程序。请查看安装详情或日志后重试。" "旧版数据同步未完成，已保留旧版程序。"
  ${EndIf}
!macroend

Section "Install"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  DetailPrint "正在解压并校验 Elves 安装文件…"
  File "${ROOT}\dist\windows\app\elves-unpack.exe"
  File "${ROOT}\dist\windows\app\elves-payload.zst"
  nsExec::ExecToLog '"$PLUGINSDIR\elves-unpack.exe" "$PLUGINSDIR\elves-payload.zst" "$PLUGINSDIR"'
  Pop $0
  ${If} $0 != 0
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\elves.exe"
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\elves-manager.exe"
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\elves-callback.exe"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "安装文件解压或完整性校验失败（退出码 $0），请重新下载安装包后重试。"
    ${EndIf}
    SetErrorLevel 1
    Abort "安装文件解压校验失败。"
  ${EndIf}
  ; 退出 helper 只是同一 Elves 程序的临时副本，不作为第二个应用安装；
  ; 安装阶段由已解压的 elves.exe 复制生成临时 helper，避免在安装包内重复打包主程序。
  ClearErrors
  CopyFiles /SILENT "$PLUGINSDIR\elves.exe" "$PLUGINSDIR\elves-shutdown-helper.exe"
  ${If} ${Errors}
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\elves-shutdown-helper.exe"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "无法准备安装辅助程序，请检查临时目录空间和权限后重试。"
    ${EndIf}
    SetErrorLevel 1
    Abort "准备安装辅助程序失败。"
  ${EndIf}
  !insertmacro StopClients "$PLUGINSDIR\elves-shutdown-helper.exe" "[1/5] " ElevateInstallerAndQuit
  !insertmacro PrepareShutdown "$PLUGINSDIR\elves-shutdown-helper.exe" install "安装" "[2/5] "
  !insertmacro StopElves "$PLUGINSDIR\elves-shutdown-helper.exe" "[3/5] "
  !insertmacro MigrateLegacyData "$PLUGINSDIR\elves-shutdown-helper.exe" "[4/5] "
  ; 由临时 helper 按实际变更临时备份并负责失败恢复；提交并校验成功后清理副本，不永久积累。
  DetailPrint "[5/5] 正在校验并更新 Elves 程序与数据…"
  Delete "$PLUGINSDIR\install-error.txt"
  Push "$INSTDIR"
  Call FormatCliDirArg
  Pop $CliInstallDir
  Push "$PLUGINSDIR"
  Call FormatCliDirArg
  Pop $CliPluginsDir
  nsExec::ExecToLog '"$PLUGINSDIR\elves-shutdown-helper.exe" --install-harness-upgrade --install-dir "$CliInstallDir" --package-dir "$CliPluginsDir" --error-file "$PLUGINSDIR\install-error.txt"'
  Pop $0
  ${If} $0 != 0
    !insertmacro ShowErrorFileAndAbort "$PLUGINSDIR\install-error.txt" "Elves 升级未完成，请保留现有程序、数据及安装备份，查看安装详情或诊断日志后重试。" "升级未完成，请保留现场并查看失败原因。"
  ${EndIf}
  SetOutPath "$INSTDIR"
  !insertmacro RemoveObsoleteElvesFiles "$INSTDIR"
  !insertmacro RemoveObsoleteElvesShortcuts
  ; 数据和程序已由升级 helper 校验启用，代理的配置与请求存储保持现状。
  CreateShortcut "$UserDesktopDir\Elves.lnk" "$INSTDIR\elves.exe" "" "$INSTDIR\elves.exe"
  CreateDirectory "$UserSmProgramsDir\Elves"
  CreateShortcut "$UserSmProgramsDir\Elves\Elves.lnk" "$INSTDIR\elves.exe" "" "$INSTDIR\elves.exe"
  CreateShortcut "$UserSmProgramsDir\Elves\Elves 代理管理器.lnk" "$INSTDIR\elves-manager.exe" "" "$INSTDIR\elves-manager.exe"
  CreateShortcut "$UserSmProgramsDir\Elves\卸载 Elves.lnk" "$INSTDIR\uninstall.exe" "" "$INSTDIR\elves.exe"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; 区分机器级（HKLM）与用户级（HKCU）注册表：
  ; 同账户（含因 740 停客户端按需提权的同账户 UAC）安装到当前用户私有目录（$UserProfileDir\...）时仍写入 HKCU，
  ; 并清理指向同一 $INSTDIR 的旧 HKLM 项；仅在目录位于用户目录之外（如 Program Files、D:\Elves）或异账户 UAC 时
  ; 写入 HKLM 并清理当前 HKCU 旧项，避免错位注册表与卸载残留。
  StrCpy $UseMachineRegistry "0"
  UserInfo::GetAccountType
  Pop $0
  ${If} $0 == "Admin"
    Push "$PROFILE"
    Call NormalizeDirForAttr
    Pop $4
    Push "$UserProfileDir"
    Call NormalizeDirForAttr
    Pop $5
    Push "$INSTDIR"
    Call NormalizeDirForAttr
    Pop $6
    ${If} $4 != $5
    ${OrIf} $5 == ""
      StrCpy $UseMachineRegistry "1"
    ${Else}
      StrCpy $1 $5 1 -1
      ${If} $1 == "\"
        StrCpy $1 "$5"
      ${Else}
        StrCpy $1 "$5\"
      ${EndIf}
      StrLen $2 $1
      StrCpy $3 $6 $2
      ${If} $3 != $1
        StrCpy $UseMachineRegistry "1"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $UseMachineRegistry == "1"
    WriteRegStr HKLM "Software\Elves" "InstallDir" "$INSTDIR"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "DisplayName" "Elves"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "DisplayVersion" "${VERSION}"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "Publisher" "junxin367"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "DisplayIcon" "$INSTDIR\elves.exe"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "InstallLocation" "$INSTDIR"
    WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "UninstallString" '"$INSTDIR\uninstall.exe"'
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves"
    DeleteRegKey HKCU "Software\Elves"
  ${Else}
    WriteRegStr HKCU "Software\Elves" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "DisplayName" "Elves"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "Publisher" "junxin367"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "DisplayIcon" "$INSTDIR\elves.exe"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves" "UninstallString" '"$INSTDIR\uninstall.exe"'
    ${If} $0 == "Admin"
      Call IsHklmOwnedByInstDir
      Pop $1
      ${If} $1 == "1"
        DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves"
        DeleteRegKey HKLM "Software\Elves"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  !insertmacro RefreshElvesShellIcons
SectionEnd

Section "Uninstall"
  !insertmacro StopClients "$INSTDIR\elves.exe" "[1/4] " un.ElevateUninstallerAndQuit
  !insertmacro PrepareShutdown "$INSTDIR\elves.exe" uninstall "卸载" "[2/4] "
  !insertmacro StopElves "$INSTDIR\elves.exe" "[3/4] "
  ; 必须在移除程序文件前清理旧版 elves-antigravity-cmd-timeout，保留同名自定义钩子。
  DetailPrint "[4/4] 正在清理旧版 Antigravity 命令超时钩子（保留自定义钩子与会话数据）…"
  ${If} ${FileExists} "$INSTDIR\elves.exe"
    nsExec::ExecToLog '"$INSTDIR\elves.exe" --uninstall-managed-hooks'
    Pop $0
  ${EndIf}
  DetailPrint "正在移除 Elves 程序文件与快捷方式（保留用户数据）…"
  !insertmacro RemoveObsoleteElvesFiles "$INSTDIR"
  !insertmacro RemoveObsoleteElvesShortcuts
  Delete "$UserDesktopDir\Elves.lnk"
  Delete "$UserSmProgramsDir\Elves\Elves.lnk"
  Delete "$UserSmProgramsDir\Elves\Elves 代理管理器.lnk"
  Delete "$UserSmProgramsDir\Elves\卸载 Elves.lnk"
  RMDir "$UserSmProgramsDir\Elves"
  ; 设置、密钥、原生会话及 WebView 缓存位于独立用户目录 `~/.elves`，卸载保留。
  Delete "$INSTDIR\elves.exe"
  Delete "$INSTDIR\elves-manager.exe"
  Delete "$INSTDIR\elves-callback.exe"
  ; 经 _?= 同步提权卸载时，原卸载父进程可能锁定 $INSTDIR\uninstall.exe 导致立即删除失败，
  ; 若文件或目录仍残留则追加 /REBOOTOK 在系统重启时兜底清理。
  Delete "$INSTDIR\uninstall.exe"
  ${If} ${FileExists} "$INSTDIR\uninstall.exe"
    Delete /REBOOTOK "$INSTDIR\uninstall.exe"
  ${EndIf}
  RMDir "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\*.*"
    RMDir /REBOOTOK "$INSTDIR"
  ${EndIf}
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves"
  DeleteRegKey HKCU "Software\Elves"
  UserInfo::GetAccountType
  Pop $0
  ${If} $0 == "Admin"
    DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Elves"
    DeleteRegKey HKLM "Software\Elves"
  ${EndIf}
  System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
SectionEnd

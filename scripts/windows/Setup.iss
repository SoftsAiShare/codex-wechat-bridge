[Setup]
AppId=SoftsAiShare.CodexWeChatBridge
AppName=Codex WeChat Bridge
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}.0
AppPublisher=SoftsAiShare
AppPublisherURL=https://github.com/SoftsAiShare/codex-wechat-bridge
DefaultDirName={localappdata}\Programs\CodexWeChatBridge
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableProgramGroupPage=yes
WizardStyle=modern
UninstallDisplayIcon={app}\bridge.ico
Compression=lzma2/normal
SolidCompression=yes
OutputBaseFilename=CodexWeChatBridge-{#AppVersion}-windows-x64-setup
OutputDir={#Destination}
SetupIconFile={#AppIcon}
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; Flags: checkedonce

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{userprograms}\Codex WeChat Bridge"; Filename: "{app}\CodexWeChatBridge.exe"; WorkingDir: "{app}"; IconFilename: "{app}\bridge.ico"
Name: "{userdesktop}\微信桥接管理"; Filename: "{app}\CodexWeChatBridge.exe"; WorkingDir: "{app}"; IconFilename: "{app}\bridge.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\CodexWeChatBridge.exe"; Description: "Open Codex WeChat Bridge"; Flags: nowait postinstall skipifsilent

[Code]
function InitializeSetup(): Boolean;
var
  CheckCode: Integer;
  Reason: String;
begin
  Result := False;
  Reason := '';
  CheckCode := -1;
  if not IsDotNetInstalled(net45, 0) then
    Reason := '未检测到启动器需要的 .NET Framework 4.5 或更高版本。'
  else begin
    try
      { Setup removes these temporary files even if the user cancels or the check fails. }
      ExtractTemporaryFile('windows-dependencies.mjs');
      ExtractTemporaryFile('paths.mjs');
      ExtractTemporaryFile('sessions.mjs');
      ExtractTemporaryFile('diagnostics.mjs');
      ExtractTemporaryFile('models.mjs');
      ExtractTemporaryFile('usage.mjs');
      ExtractTemporaryFile('meter.mjs');
      ExtractTemporaryFile('language.mjs');
      ExtractTemporaryFile('store.mjs');
      ExtractTemporaryFile('wechat.mjs');
      ExtractTemporaryFile('node.exe');
      if not Exec(ExpandConstant('{tmp}\node.exe'), 'windows-dependencies.mjs',
          ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, CheckCode) then
        Reason := '无法启动安装包内置的 Node.js，请重新下载安装包。'
      else begin
        case CheckCode of
          0: Result := True;
          10: Reason := '未找到 Windows 版 Codex CLI。';
          11: Reason := '找到的程序无法启动，或不是有效的 Codex CLI。';
          12: Reason := 'Codex CLI 缺少桥接所需的 exec、JSON 输出或 resume 功能。';
          13: Reason := 'Codex 本地会话服务未能正常响应。请检查 app-server 支持和本地配置。';
          14: Reason := '无法使用 Windows PowerShell 或当前用户的凭据加密服务（DPAPI）。';
          15: Reason := '无法读取微信桥接配置。请检查当前用户的数据目录及 config.json。';
        else
          Reason := '无法完成依赖检查。请检查安装包是否完整。';
        end;
        if (CheckCode >= 10) and (CheckCode <= 13) then
          Reason := Reason + #13#10 + '请安装或更新完整的 Codex CLI，将 codex.exe 所在目录加入 PATH，或将 CODEX_BIN 设为它的完整路径。';
      end;
    except
      Reason := '无法加载依赖检查程序，请重新下载安装包。';
    end;
  end;
  Log(Format('Bridge prerequisite check: %d', [CheckCode]));
  if not Result then begin
    Log(Reason);
    SuppressibleMsgBox('安装已停止。' + #13#10#13#10 + Reason + #13#10#13#10 +
      '修复后请重新运行安装程序。', mbError, MB_OK, IDOK);
  end;
end;

' Antigravity 星夜版无黑框启动包装脚本 (v5.8.0)
' 通过 wscript.exe 静默拉起 node scripts/starlight-launch.js，避免控制台闪框
Option Explicit

Dim fso, shell, scriptDir, launchJs, nodeBin, localAppData, progFiles, args, i, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
launchJs = fso.BuildPath(scriptDir, "starlight-launch.js")

progFiles = shell.ExpandEnvironmentStrings("%ProgramFiles%")
localAppData = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
nodeBin = "node.exe"

If fso.FileExists(progFiles & "\nodejs\node.exe") Then
  nodeBin = progFiles & "\nodejs\node.exe"
ElseIf fso.FileExists(localAppData & "\Programs\nodejs\node.exe") Then
  nodeBin = localAppData & "\Programs\nodejs\node.exe"
End If

args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " """ & Replace(WScript.Arguments(i), """", """""") & """"
Next

cmd = """" & nodeBin & """ """ & launchJs & """" & args
shell.Run cmd, 0, False

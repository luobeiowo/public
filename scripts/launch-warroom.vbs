Dim fso, sh, scriptDir, nodeExe, envNode, pathDirs, dir, cand, cmdLine
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = ""

envNode = sh.ExpandEnvironmentStrings("%WARROOM_NODE_EXE%")
If envNode <> "" And envNode <> "%WARROOM_NODE_EXE%" Then
  If fso.FileExists(envNode) Then
    nodeExe = envNode
  End If
End If

If nodeExe = "" Then
  pathDirs = Split(sh.ExpandEnvironmentStrings("%PATH%"), ";")
  For Each dir In pathDirs
    dir = Trim(dir)
    If dir <> "" Then
      cand = fso.BuildPath(dir, "node.exe")
      If fso.FileExists(cand) Then
        nodeExe = cand
        Exit For
      End If
    End If
  Next
End If

If nodeExe = "" Then
  cand = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
  If fso.FileExists(cand) Then nodeExe = cand
End If

If nodeExe = "" Then
  cand = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe")
  If fso.FileExists(cand) Then nodeExe = cand
End If

If nodeExe = "" Then
  MsgBox "未找到 node.exe。请将 Node.js (>=22.5.0) 加入系统 PATH，或设置环境变量 WARROOM_NODE_EXE 指向 node.exe。", 16, "人机工作室启动失败"
  WScript.Quit 1
End If

cmdLine = """" & nodeExe & """ """ & scriptDir & "\launch-dashboard.mjs"""
sh.Run cmdLine, 0, False

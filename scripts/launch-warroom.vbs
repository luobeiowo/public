Dim fso, sh, scriptDir, projectDir, nodeExe, envNode, pathDirs, dir, cand, cmdLine, errMsg, errTitle
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectDir = fso.GetParentFolderName(scriptDir)
nodeExe = ""

cand = fso.BuildPath(projectDir, "runtime\node.exe")
If fso.FileExists(cand) Then
  nodeExe = cand
End If

If nodeExe = "" Then
  envNode = sh.ExpandEnvironmentStrings("%WARROOM_NODE_EXE%")
  If envNode <> "" And envNode <> "%WARROOM_NODE_EXE%" Then
    If fso.FileExists(envNode) Then
      nodeExe = envNode
    End If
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
  errMsg = ChrW(&H672A) & ChrW(&H627E) & ChrW(&H5230) & " node.exe" & vbCrLf & _
    ChrW(&H8BF7) & ChrW(&H5B89) & ChrW(&H88C5) & " Node.js (>=22.5.0) " & _
    ChrW(&H6216) & ChrW(&H8BBE) & ChrW(&H7F6E) & " WARROOM_NODE_EXE"
  errTitle = "Human-AI Studio - " & ChrW(&H542F) & ChrW(&H52A8) & ChrW(&H5931) & ChrW(&H8D25)
  MsgBox errMsg, 16, errTitle
  WScript.Quit 1
End If

cmdLine = """" & nodeExe & """ """ & scriptDir & "\launch-dashboard.mjs"""
sh.Run cmdLine, 0, False

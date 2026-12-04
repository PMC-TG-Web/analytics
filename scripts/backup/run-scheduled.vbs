Option Explicit
Dim mode, files, shell, wrapper
If WScript.Arguments.Count <> 1 Then WScript.Quit 2
mode = WScript.Arguments(0)
If mode <> "backup" And mode <> "verify" Then WScript.Quit 2
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
wrapper = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "run-" & mode & "-task.cmd")
WScript.Quit shell.Run(Chr(34) & wrapper & Chr(34), 0, True)

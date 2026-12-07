' Hidden launcher for alice-keepalive.
' Runs keepalive.ps1 through wscript.exe (GUI subsystem) with window style 0
' so Windows Task Scheduler never flashes a console window or steals input focus.
Option Explicit
Dim sh, fso, dir, ps1, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = dir & "\keepalive.ps1"
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """"
sh.Run cmd, 0, False

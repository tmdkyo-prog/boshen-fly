@echo off
chcp 65001 >nul
start "" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0BoshenFly_Tray.ps1"
exit

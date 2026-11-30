@echo off
setlocal EnableDelayedExpansion

echo ========================================
echo   Schedule Manager - Windows Install
echo ========================================
echo.

:: Deep probe: run every candidate (python / python3 / py) and keep the
:: highest version >= 3.8. Probing by actually running rejects the
:: WindowsApps stub aliases (which pass "where" checks but cannot execute)
:: and Python 2 as well. Result is cached to python.conf so start.bat can
:: skip live probing on every launch (fast startup); users can also edit
:: that file to pin a specific version, e.g. "py -3.9".
set BEST_CMD=
set BEST_VER=0
for %%c in (python python3 py) do (
    set V=
    for /f "delims=" %%v in ('%%c -c "import sys; print(sys.version_info[0]*100+sys.version_info[1])" 2^>nul') do set V=%%v
    if defined V if !V! GEQ 308 if !V! GTR !BEST_VER! (
        set BEST_VER=!V!
        set BEST_CMD=%%c
    )
)

if defined BEST_CMD goto python_ok

echo [ERROR] Python 3.8+ not found automatically. Please install Python 3.8+
echo Download: https://www.python.org/downloads/
echo Check "Add Python to PATH" during installation
echo.
echo Or specify your existing Python installation manually below.

:: Manual input: user-provided path/command is validated by actually running
:: it (rejects wrong versions, typo paths and stub aliases), looping until a
:: working Python 3.8+ is confirmed or the user cancels.
:ask_python
set "USER_PY="
set /p "USER_PY=Python path/command (e.g. C:\Python39\python.exe or py -3.9), press Enter to cancel: "
if not defined USER_PY (
    echo Cancelled.
    pause
    exit /b 1
)
!USER_PY! -c "import sys; v=sys.version_info; print(v[0]*100+v[1]) if v>=(3,8) else sys.exit(1)" > "%TEMP%\tacklist_pyver.tmp" 2>nul
if errorlevel 1 (
    echo [ERROR] "!USER_PY!" is not a working Python 3.8+. Please try again.
    echo Tip: if the path contains spaces, wrap it in double quotes.
    echo.
    goto ask_python
)
set "BEST_CMD=!USER_PY!"
set "BEST_VER=308"
for /f "usebackq delims=" %%v in ("%TEMP%\tacklist_pyver.tmp") do set "BEST_VER=%%v"
del /q "%TEMP%\tacklist_pyver.tmp" >nul 2>&1

:python_ok
set /a MAJOR=!BEST_VER!/100
set /a MINOR=!BEST_VER!%%100
echo [1/3] Checking Python... OK (!BEST_CMD!, !MAJOR!.!MINOR!)
echo.

set APP_DIR=%~dp0

echo [2/3] Caching Python command to python.conf...
(echo !BEST_CMD!)> "%APP_DIR%python.conf"

:: Create desktop shortcut.
:: - The app dir is passed via an environment variable: the env block is
::   UTF-16, so paths with non-ASCII characters survive the cmd-to-PowerShell
::   handoff regardless of the active code page.
:: - WindowStyle=7 keeps the start.bat console minimized instead of flashing.
:: - Chinese name is constructed via Unicode code points to avoid encoding issues.
echo [3/3] Creating desktop shortcut...
set "TACKLIST_APP_DIR=%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$n=-join([char[]](0x65E5,0x7A0B,0x7BA1,0x7406)); $d=[Environment]::GetFolderPath('Desktop'); $a=$env:TACKLIST_APP_DIR; $ws=New-Object -ComObject WScript.Shell; $l=$ws.CreateShortcut($d+'\'+$n+'.lnk'); $l.TargetPath=$a+'start.bat'; $l.WorkingDirectory=$a; $l.IconLocation=$a+'favicon.ico,0'; $l.WindowStyle=7; $l.Save()"

:: Remove old startup shortcut if exists (from previous versions)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$n=-join([char[]](0x65E5,0x7A0B,0x7BA1,0x7406)); $s=[Environment]::GetFolderPath('Startup'); $f=$s+'\'+$n+'.lnk'; if(Test-Path $f){Remove-Item $f -Force}"

:: Clear a stale launch lock left behind by a killed/crashed launcher.
:: Without this, the next launch waits ~110s and then gives up with
:: "another launch in progress (pid X), waiting...".
if exist "%APP_DIR%launch.lock" del /q "%APP_DIR%launch.lock"

echo.
echo ========================================
echo   Install complete!
echo ========================================
echo.
echo   Desktop shortcut created (minimized console).
echo   Cached Python command: !BEST_CMD!
echo.
echo   Usage:
echo     - Double-click desktop shortcut to start
echo     - Enable auto-start in Settings
echo     - Command line: start.bat start^|stop^|restart
echo     - Pin a Python version: edit python.conf in this folder
echo.
pause

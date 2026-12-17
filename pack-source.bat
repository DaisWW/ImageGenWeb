@echo off
setlocal
chcp 65001 >nul
where py.exe >nul 2>&1
if errorlevel 1 (
    python "%~dp0scripts\pack_source.py"
) else (
    py -3 "%~dp0scripts\pack_source.py"
)
set "result=%errorlevel%"
if not "%result%"=="0" echo 打包失败，请检查上面的错误。
pause
exit /b %result%

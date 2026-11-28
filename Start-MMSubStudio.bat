@echo off
setlocal
cd /d "%~dp0"
title MMSubStudio

netstat -ano | findstr "127.0.0.1:3000" | findstr "LISTENING" >nul
if errorlevel 1 (
  start "MMSubStudio" cmd /k "cd /d "%~dp0" && npm run dev"
)

set /a tries=0
:waitloop
set /a tries+=1
curl -fsS "http://127.0.0.1:3000/api/system/capabilities" >nul 2>&1
if not errorlevel 1 goto openbrowser
if %tries% GEQ 30 goto timedout
timeout /t 1 /nobreak >nul
goto waitloop

:openbrowser
where msedge >nul 2>&1
if not errorlevel 1 (
  start msedge "http://127.0.0.1:3000"
) else (
  start "" "http://127.0.0.1:3000"
)
exit /b 0

:timedout
echo.
echo MMSubStudio did not answer on http://127.0.0.1:3000 within 30 seconds.
echo Check the MMSubStudio window. If dependencies are missing, run: npm install
echo.
pause
exit /b 1

@echo off
setlocal
cd /d "%~dp0"

where python >nul 2>&1
if not errorlevel 1 goto run_python

where py >nul 2>&1
if not errorlevel 1 goto run_py

echo Python 3.10 or newer was not found.
echo Install Python from https://www.python.org/downloads/windows/
echo During installation, enable "Add Python to PATH".
pause
exit /b 1

:run_python
python library_app.py
set "EXIT_CODE=%errorlevel%"
goto finished

:run_py
py -3 library_app.py
set "EXIT_CODE=%errorlevel%"
goto finished

:finished
if not "%EXIT_CODE%"=="0" pause
exit /b %EXIT_CODE%

@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  echo Pierwsze uruchomienie: instaluje biblioteki, potrwa to kilka minut...
  py -3.12 -m venv .venv || goto blad
  .venv\Scripts\python -m pip install -r requirements.txt || goto blad
)
start "" /min cmd /c "timeout /t 4 >nul & start http://localhost:8317"
.venv\Scripts\python -m uvicorn app.main:app --port 8317
goto :eof
:blad
echo Instalacja nie powiodla sie. Potrzebny jest Python 3.12 z python.org.
rmdir /s /q .venv 2>nul
pause

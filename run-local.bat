@echo off
REM ============================================================
REM  Локальный запуск timetables-test-improved
REM  Статический сервер + все страницы отдаются из папки проекта
REM ============================================================
echo Запуск локального сервера...
cd /d D:\GitHub_Projects\timetable-test-improved
node C:\Users\Andrew\AppData\Local\Temp\opencode\tt-server.cjs
pause

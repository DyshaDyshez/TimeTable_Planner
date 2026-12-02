@echo off
REM ============================================================
REM  Локальный запуск timetables-test-improved
REM  Статический сервер + все страницы отдаются из папки проекта
REM  После старта открывает страницу ПАНЕЛИ СОЗДАТЕЛЯ
REM ============================================================
echo Запуск локального сервера...
cd /d D:\GitHub_Projects\timetable-test-improved
node C:\Users\Andrew\AppData\Local\Temp\opencode\tt-server.cjs
start "" /min "msedge" http://localhost:8123/TimeTable_Planner/creator-dashboard.html
pause

@echo off
chcp 65001 >nul
set "APP_DIR=%~dp0"
if not "%~1"=="" set "QIUZHAO_HOME=%~1"
if "%QIUZHAO_HOME%"=="" set "QIUZHAO_HOME=%CD%"
if not exist "%QIUZHAO_HOME%" (
  echo 工作目录不存在：%QIUZHAO_HOME%
  pause
  exit /b 1
)
for %%I in ("%QIUZHAO_HOME%") do set "QIUZHAO_HOME=%%~fI"
set "APP_ROOT=%APP_DIR:~0,-1%"
for %%I in ("%APP_ROOT%\..") do set "SKILL_ROOT=%%~fI"
if /I "%QIUZHAO_HOME%"=="%SKILL_ROOT%" (
  echo 拒绝启动：工作目录不能是 skill 源码目录。
  pause
  exit /b 1
)
rem 端口被占用时：set PORT=8421 然后再运行本脚本
if "%PORT%"=="" set PORT=8420
start "" "http://localhost:%PORT%/dashboard.html"
node "%APP_DIR%server.js"
pause

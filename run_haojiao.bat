@echo off
cd /d "%~dp0"
node --use-system-ca scripts\push-haojiao.mjs %* >> haojiao.log 2>&1

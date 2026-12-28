@echo off
cd /d "%~dp0"
node --use-system-ca scripts\line-digest.mjs %* >> digest.log 2>&1

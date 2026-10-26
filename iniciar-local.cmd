@echo off
rem Inicia a aplicação localmente (modo desenvolvimento) sem depender da política
rem de execução de scripts do PowerShell. Feche esta janela para encerrar.
cd /d "%~dp0"
where node >nul 2>&1 || (echo Node.js nao encontrado. Instale o Node.js 24 LTS. & pause & exit /b 1)
echo Distribuicao de Metas: abra http://localhost:3000 no navegador.
echo Para encerrar, feche esta janela ou pressione Ctrl+C.
echo.
node --disable-warning=ExperimentalWarning server.js
pause

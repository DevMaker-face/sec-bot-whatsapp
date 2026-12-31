@echo off
setlocal enabledelayedexpansion

echo ========================================
echo  INSE AI - Iniciador de dependencias
echo ========================================

:: Verificar que Node.js este instalado
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js no esta instalado o no esta en el PATH.
    echo Instala Node.js desde https://nodejs.org y vuelve a intentar.
    pause
    exit /b 1
)

:: Verificar que npm este disponible
where npm >nul 2>&1
if errorlevel 1 (
    echo [ERROR] npm no esta disponible.
    pause
    exit /b 1
)

:: Verificar si existe node_modules
if not exist "node_modules" (
    echo [INFO] node_modules no existe. Instalando todas las dependencias...
    npm install
    if errorlevel 1 (
        echo [ERROR] Fallo al instalar dependencias.
        pause
        exit /b 1
    )
) else (
    echo [INFO] node_modules detectado. Verificando dependencias ausentes...
    :: npm install instala solo los paquetes que faltan si ya existe node_modules
    npm install
    if errorlevel 1 (
        echo [ERROR] Fallo al verificar/instalar dependencias.
        pause
        exit /b 1
    )
)

echo [INFO] Todas las dependencias estan presentes.
echo [INFO] Iniciando INSE AI...
npm start

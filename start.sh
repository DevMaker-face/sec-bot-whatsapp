#!/usr/bin/env bash
set -euo pipefail

echo "========================================"
echo "  INSE AI - Iniciador de dependencias"
echo "========================================"

# Verificar que Node.js este instalado
if ! command -v node &> /dev/null; then
    echo "[ERROR] Node.js no esta instalado o no esta en el PATH."
    echo "Instala Node.js desde https://nodejs.org y vuelve a intentar."
    exit 1
fi

# Verificar que npm este disponible
if ! command -v npm &> /dev/null; then
    echo "[ERROR] npm no esta disponible."
    exit 1
fi

# Verificar si existe node_modules
if [ ! -d "node_modules" ]; then
    echo "[INFO] node_modules no existe. Instalando todas las dependencias..."
    npm install
else
    echo "[INFO] node_modules detectado. Verificando dependencias ausentes..."
    # npm install instala solo los paquetes que faltan si ya existe node_modules
    npm install
fi

echo "[INFO] Todas las dependencias estan presentes."
echo "[INFO] Iniciando INSE AI..."
npm start

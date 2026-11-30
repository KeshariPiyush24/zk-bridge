#!/bin/bash
# Build zkworker.exe inside the winebox image: worker/build.sh
set -e
cd "$(dirname "$0")"
docker run --rm -v "$PWD:/w" winebox bash -c 'cd /w && x86_64-w64-mingw32-g++ -std=c++17 -O2 -static -static-libgcc -static-libstdc++ -o zkworker.exe zkworker.cpp -lole32 -loleaut32 -luuid'
ls -la zkworker.exe

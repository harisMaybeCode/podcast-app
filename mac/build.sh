#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p bin
xcrun swiftc -O -target "$(uname -m)-apple-macosx15.0" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
  Capture.swift WAV.swift main.swift -o bin/vocaster

#!/bin/bash
# Build the demo app for the iOS simulator without an Xcode project and
# install it on the booted simulator.
set -euo pipefail
cd "$(dirname "$0")"

APP=build/MobileVerifyDemo.app
mkdir -p "$APP"

xcrun -sdk iphonesimulator swiftc \
  -target "arm64-apple-ios17.0-simulator" \
  -parse-as-library \
  main.swift -o "$APP/MobileVerifyDemo"

cp Info.plist "$APP/Info.plist"

xcrun simctl install booted "$APP"
echo "Installed dev.mobileverify.demo — launch with: xcrun simctl launch booted dev.mobileverify.demo"

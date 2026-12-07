#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install the LTS version from https://nodejs.org and double-click this file again."
  open "https://nodejs.org"
  read -r -p "Press Enter to close."
  exit 1
fi
node server/server.js --open

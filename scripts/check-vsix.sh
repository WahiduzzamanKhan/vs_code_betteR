#!/bin/sh
# Checks the packaged VSIX (default better-vscode.vsix): what must be in it,
# and that no development files are. Used by CI and the release workflow.
set -eu
vsix=${1:-better-vscode.vsix}
unzip -l "$vsix" > contents.txt
for f in extension/package.json extension/out/extension.js extension/out/session.js \
         extension/node_modules/vscode-languageclient/package.json; do
  grep -q " $f\$" contents.txt || { echo "::error::$f is missing from the VSIX"; exit 1; }
done
if grep -qE ' extension/(src|out/test|test-fixtures|scripts|\.github)/' contents.txt; then
  echo "::error::The VSIX contains development files"; exit 1
fi
tail -1 contents.txt
rm -f contents.txt

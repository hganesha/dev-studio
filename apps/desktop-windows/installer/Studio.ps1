& (Join-Path $PSScriptRoot 'node.exe') (Join-Path $PSScriptRoot 'launcher.cjs') @args
exit $LASTEXITCODE

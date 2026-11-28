[CmdletBinding()]
param([string]$Serial, [string]$ConversationUrl)

$ErrorActionPreference = 'Stop'
if ($ConversationUrl -and $ConversationUrl -cnotmatch '\Ahttps://chatgpt\.com/c/[A-Za-z0-9_-]{1,128}\z') {
    throw 'Pass a conversation URL in the form https://chatgpt.com/c/<id>.'
}
$adbCommand = Get-Command adb.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$adb = if ($adbCommand) { $adbCommand.Source } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe' }
if (-not (Test-Path -LiteralPath $adb -PathType Leaf)) { throw 'adb.exe was not found on PATH or in the default Android SDK.' }

$devices = & $adb devices -l
if ($LASTEXITCODE -ne 0) { throw 'adb devices failed.' }
$devices | Write-Output
$online = @($devices | ForEach-Object {
    if ($_ -match '^(\S+)\s+device(?:\s|$)') { $Matches[1] }
})
if ($Serial) {
    if ($Serial -cnotin $online) { throw 'The requested device is offline or unauthorized.' }
} elseif ($online.Count -eq 1) {
    $Serial = $online[0]
} else {
    throw 'Connect and authorize one ADB device, or pass -Serial when multiple devices are connected.'
}

$model = & $adb -s $Serial shell getprop ro.product.model
if ($LASTEXITCODE -ne 0) { throw 'Could not read the device model.' }
Write-Output "Device model: $model"
$paths = & $adb -s $Serial shell pm path --user current com.openai.chatgpt
if ($LASTEXITCODE -ne 0 -or -not ($paths -match '^package:')) { throw 'com.openai.chatgpt is not installed for the active Android user.' }
$packageInfo = & $adb -s $Serial shell dumpsys package com.openai.chatgpt
if ($LASTEXITCODE -ne 0) { throw 'Could not read the installed ChatGPT version.' }
$packageInfo | Where-Object { $_ -match '^\s+version(Name|Code)=' } | Write-Output

if ($ConversationUrl) {
    $launch = & $adb -s $Serial shell am start -W -a android.intent.action.VIEW -d $ConversationUrl com.openai.chatgpt
    $launchCode = $LASTEXITCODE
    $launch | Write-Output
    if ($launchCode -ne 0 -or ($launch -match '(?i)\b(error|exception)\b')) {
        Write-Warning 'The App Link launch failed. Capturing the currently active window for diagnosis.'
    }
}

$project = Split-Path -Parent $PSScriptRoot
$output = Join-Path $project 'probe-output'
$id = [guid]::NewGuid().ToString('N')
$remoteDump = "/data/local/tmp/chatgpt-bridge-$id.xml"
$tempDump = Join-Path $output "ui-dump-$id.tmp"
$localDump = Join-Path $output 'ui-dump.xml'
$null = New-Item -ItemType Directory -Path $output -Force

try {
    & $adb -s $Serial shell uiautomator dump $remoteDump
    if ($LASTEXITCODE -ne 0) { throw 'UI dump failed. Unlock the device and open ChatGPT on the screen to probe.' }
    & $adb -s $Serial pull $remoteDump $tempDump
    if ($LASTEXITCODE -ne 0) { throw 'Could not retrieve the UI dump. Open ChatGPT and retry after the screen settles.' }

    $xml = New-Object System.Xml.XmlDocument
    $xml.XmlResolver = $null
    $xml.Load($tempDump)
    if ($xml.DocumentElement.Name -ne 'hierarchy') { throw 'The UI dump did not contain a hierarchy.' }
    Move-Item -LiteralPath $tempDump -Destination $localDump -Force

    Write-Output "UI hierarchy: $localDump"
    $xml.SelectNodes('//node[@clickable="true" or @long-clickable="true" or @editable="true" or contains(@class,"EditText")]') | ForEach-Object {
        [pscustomobject]@{
            Package = $_.GetAttribute('package')
            ResourceId = $_.GetAttribute('resource-id')
            Class = $_.GetAttribute('class')
            Clickable = $_.GetAttribute('clickable')
            Editable = ($_.GetAttribute('editable') -eq 'true' -or $_.GetAttribute('class') -like '*EditText*')
            HasDescription = ($_.GetAttribute('content-desc').Length -gt 0)
            Bounds = $_.GetAttribute('bounds')
        }
    } | Format-Table -AutoSize
} finally {
    & $adb -s $Serial shell rm -f $remoteDump | Out-Null
    if (Test-Path -LiteralPath $tempDump) { Remove-Item -LiteralPath $tempDump }
}

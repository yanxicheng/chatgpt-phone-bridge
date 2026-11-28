[CmdletBinding()]
param([string]$Serial)

$ErrorActionPreference = 'Stop'
$adbCommand = Get-Command adb.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$adb = if ($adbCommand) { $adbCommand.Source } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe' }
if (-not (Test-Path -LiteralPath $adb -PathType Leaf)) { throw 'adb.exe was not found on PATH or in the default Android SDK.' }

$project = Split-Path -Parent $PSScriptRoot
$apk = Join-Path $project 'android-companion\app\build\outputs\apk\debug\app-debug.apk'
if (-not (Test-Path -LiteralPath $apk -PathType Leaf) -or (Get-Item -LiteralPath $apk).Length -eq 0) {
    throw 'Debug APK is missing or empty. Run gradlew.bat :app:assembleDebug in android-companion first.'
}

$devices = & $adb devices -l
if ($LASTEXITCODE -ne 0) { throw 'adb devices failed.' }
$usb = @($devices | ForEach-Object {
    if ($_ -match '^(\S+)\s+device(?:\s|$)') {
        $id = $Matches[1]
        if ($id -notmatch '^emulator-|:|_adb-(?:tls-)?(?:connect|pairing)') { $id }
    }
})
if ($Serial) {
    if ($Serial -cnotin $usb) { throw 'The requested serial is not an authorized online USB device.' }
} elseif ($usb.Count -eq 1) {
    $Serial = $usb[0]
} else {
    throw 'Connect and authorize one USB device, or pass -Serial when multiple devices are connected.'
}

& $adb -s $Serial install -r $apk
if ($LASTEXITCODE -ne 0) { throw 'APK installation failed. Check the on-device USB installation prompt.' }

$forwards = & $adb forward --list
if ($LASTEXITCODE -ne 0) { throw 'Could not list ADB forward rules.' }
$expected = '^' + [regex]::Escape($Serial) + '\s+tcp:19766\s+tcp:19765\s*$'
if (-not ($forwards -cmatch $expected)) {
    & $adb -s $Serial forward --no-rebind tcp:19766 tcp:19765
    if ($LASTEXITCODE -ne 0) { throw 'Could not set up tcp:19766 -> tcp:19765. Check whether port 19766 is in use.' }
}
Write-Output "Installed companion and verified ADB forward tcp:19766 -> tcp:19765 for $Serial."

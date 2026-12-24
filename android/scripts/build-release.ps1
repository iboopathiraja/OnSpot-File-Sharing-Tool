<#
.SYNOPSIS
    Builds a signed release APK of OnSpot for Android.

.DESCRIPTION
    Prompts for the keystore passwords (input is hidden), builds the release variant with
    Gradle, verifies the signature with apksigner and copies the result to
    android/dist/OnSpot-<version>.apk. Passwords exist only in this PowerShell process and
    are cleared when the build finishes.

.PARAMETER Keystore
    Path to the upload keystore (.jks or PKCS#12).

.PARAMETER Alias
    Key alias inside the keystore. Defaults to "upload".

.EXAMPLE
    .\scripts\build-release.ps1 -Keystore D:\keys\onspot.p12
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Keystore,
    [string] $Alias = 'upload'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

if (-not (Test-Path $Keystore)) { throw "Keystore not found: $Keystore" }
if (-not $env:JAVA_HOME)    { throw 'Set JAVA_HOME to a JDK 17 installation first.' }
if (-not $env:ANDROID_HOME) { throw 'Set ANDROID_HOME to your Android SDK first.' }

function ConvertFrom-Secure([Security.SecureString] $s) {
    $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }
}

$store = Read-Host 'Keystore password' -AsSecureString
$key   = Read-Host 'Key password (Enter = same as keystore)' -AsSecureString

try {
    $env:KEYSTORE_PATH  = (Resolve-Path $Keystore).Path
    $env:KEY_ALIAS      = $Alias
    $env:STORE_PASSWORD = ConvertFrom-Secure $store
    $env:KEY_PASSWORD   = if ($key.Length) { ConvertFrom-Secure $key } else { $env:STORE_PASSWORD }

    & .\gradlew.bat --no-daemon clean assembleRelease
    if ($LASTEXITCODE) { throw "Gradle failed with exit code $LASTEXITCODE" }
}
finally {
    Remove-Item Env:STORE_PASSWORD, Env:KEY_PASSWORD -ErrorAction SilentlyContinue
}

$apk = Get-ChildItem app\build\outputs\apk\release\*.apk | Select-Object -First 1
if (-not $apk) { throw 'No APK was produced.' }

$apksigner = Get-ChildItem "$env:ANDROID_HOME\build-tools\*\apksigner.bat" |
    Sort-Object { [version]$_.Directory.Name } | Select-Object -Last 1
& $apksigner.FullName verify --print-certs $apk.FullName
if ($LASTEXITCODE) { throw 'Signature verification failed.' }

$version = (Select-String -Path app\build.gradle.kts -Pattern 'versionName = "(.+)"').Matches[0].Groups[1].Value
New-Item -ItemType Directory -Force dist | Out-Null
$out = Join-Path $root "dist\OnSpot-$version.apk"
Copy-Item $apk.FullName $out -Force
$hash = (Get-FileHash $out -Algorithm SHA256).Hash.ToLower()

Write-Host ''
Write-Host "Signed APK : $out"
Write-Host "SHA-256    : $hash"

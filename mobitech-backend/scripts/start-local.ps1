$ErrorActionPreference = "Stop"

$BackendRoot = Split-Path -Parent $PSScriptRoot
$RepositoryRoot = Split-Path -Parent $BackendRoot
$WebsiteRoot = Join-Path $RepositoryRoot "mobitech"
$EnvExample = Join-Path $BackendRoot ".env.local.example"
$EnvFile = Join-Path $BackendRoot ".env"

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw "Docker не найден. Установите Docker Desktop и запустите его."
}
if (-not (Get-Command py -ErrorAction SilentlyContinue)) {
  throw "Python Launcher (py) не найден. Установите Python 3."
}
if (-not (Test-Path (Join-Path $WebsiteRoot "account.html"))) {
  throw "Не найдена папка mobitech. Запустите скрипт из полного клона репозитория."
}
if (-not (Test-Path $EnvFile)) {
  Copy-Item $EnvExample $EnvFile
  Write-Host "Создан локальный .env из .env.local.example."
}

Push-Location $BackendRoot
try {
  docker compose up --build -d
  if ($LASTEXITCODE -ne 0) {
    throw "Не удалось запустить Docker Compose."
  }
} finally {
  Pop-Location
}

$WebCommand = "Set-Location '$WebsiteRoot'; py -m http.server 5500 --bind 127.0.0.1"
$LogCommand = "Set-Location '$BackendRoot'; docker compose logs -f api"
Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoExit", "-Command", $WebCommand)
Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoExit", "-Command", $LogCommand)

Start-Sleep -Seconds 3
Start-Process "http://localhost:5500/account.html?api=http%3A%2F%2Flocalhost%3A8080"

Write-Host ""
Write-Host "MobiTech запущен локально."
Write-Host "Сайт: http://localhost:5500/account.html"
Write-Host "API:  http://localhost:8080/health"
Write-Host "Тестовый OTP ищите в окне Docker Compose logs -f api."
Write-Host "Чтобы остановить базу и API: в папке mobitech-backend выполните docker compose down."
Write-Host "Не используйте реальные персональные данные в локальном режиме."

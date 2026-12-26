# Render the NSIS UI at its native dimensions using the app title and vector mark.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore, WindowsBase
$root = Split-Path -Parent $PSScriptRoot
$desktop = Join-Path $root 'apps/universal-desktop/src-tauri'
$title = (Get-Content -Raw -Encoding utf8 (Join-Path $desktop 'tauri.conf.json') | ConvertFrom-Json).productName
[xml]$logo = Get-Content -Raw -Encoding utf8 (Join-Path $root 'frontend/src/assets/logo/transparent_white.svg')

function Write-InstallerPanel([string]$name, [int]$width, [int]$height, [int]$markSize, [int]$cx, [int]$cy) {
    $visual = [Windows.Media.DrawingVisual]::new()
    $dc = $visual.RenderOpen()
    $dc.DrawRectangle([Windows.Media.Brushes]::Black, $null, [Windows.Rect]::new(0, 0, $width, $height))
    $dc.PushTransform([Windows.Media.TranslateTransform]::new(($cx - $markSize / 2), ($cy - $markSize / 2)))
    $dc.PushTransform([Windows.Media.ScaleTransform]::new(($markSize / 1024), ($markSize / 1024)))
    foreach ($path in $logo.svg.g.path) {
        $dc.DrawGeometry([Windows.Media.Brushes]::White, $null, [Windows.Media.Geometry]::Parse($path.d))
    }
    $dc.Pop()
    $dc.Pop()
    $header = $name -eq 'header'
    $fontSize = if ($header) { 21 } else { 30 }
    $word = [Windows.Media.FormattedText]::new(
        $title, [Globalization.CultureInfo]::InvariantCulture, [Windows.FlowDirection]::LeftToRight,
        [Windows.Media.Typeface]::new('Segoe UI Bold'), $fontSize, [Windows.Media.Brushes]::White, 1.0)
    $x = if ($header) { 61 } else { ($width - $word.Width) / 2 }
    $y = if ($header) { ($height - $word.Height) / 2 } else { 187 }
    $dc.DrawText($word, [Windows.Point]::new($x, $y))
    $dc.Close()
    $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new($width, $height, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
    $bitmap.Render($visual)
    $pixels = [Windows.Media.Imaging.FormatConvertedBitmap]::new($bitmap, [Windows.Media.PixelFormats]::Bgr24, $null, 0)
    $encoder = [Windows.Media.Imaging.BmpBitmapEncoder]::new()
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($pixels))
    $file = [IO.File]::Create((Join-Path $desktop "nsis/$name.bmp"))
    try { $encoder.Save($file) } finally { $file.Dispose() }
}

Write-InstallerPanel header 150 57 44 36 28
Write-InstallerPanel sidebar 164 314 112 82 131

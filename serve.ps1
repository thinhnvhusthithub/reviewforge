# Máy chủ tĩnh tối giản cho ReviewForge (không cần Python/Node).
# Chạy:  powershell -ExecutionPolicy Bypass -File serve.ps1   rồi mở http://localhost:8765
param([int]$Port = 8765)
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$types = @{ '.html'='text/html; charset=utf-8'; '.js'='text/javascript; charset=utf-8'; '.css'='text/css; charset=utf-8'; '.json'='application/json'; '.svg'='image/svg+xml'; '.png'='image/png'; '.md'='text/markdown; charset=utf-8'; '.pdf'='application/pdf'; '.jpg'='image/jpeg' }
$l = New-Object System.Net.HttpListener
$l.Prefixes.Add("http://localhost:$Port/")
$l.Start()
Write-Host "ReviewForge: http://localhost:$Port  (Ctrl+C de dung)"
while ($l.IsListening) {
  $ctx = $l.GetContext()
  $path = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath.TrimStart('/'))
  if ($path -eq 'proxy') {
    # Proxy GET cho cac API hoc thuat khong ho tro CORS (chi cho phep danh sach host duoi day)
    $allowed = @('export.arxiv.org', 'api.semanticscholar.org')
    try {
      $target = [Uri]$ctx.Request.QueryString['url']
      if ($allowed -notcontains $target.Host -or $target.Scheme -ne 'https') { throw 'host not allowed' }
      $wc = New-Object System.Net.WebClient
      $wc.Headers.Add('User-Agent', 'ReviewForge/1.0')
      $k = $ctx.Request.Headers['x-api-key']; if ($k) { $wc.Headers.Add('x-api-key', $k) }
      $bytes = $wc.DownloadData($target)
      $ctx.Response.ContentType = $wc.ResponseHeaders['Content-Type']
      $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    } catch {
      $ctx.Response.StatusCode = 502
      $msg = [Text.Encoding]::UTF8.GetBytes("proxy error: $($_.Exception.Message)")
      $ctx.Response.OutputStream.Write($msg, 0, $msg.Length)
    }
    $ctx.Response.Close(); continue
  }
  if ($path -eq '') { $path = 'index.html' }
  $file = [IO.Path]::GetFullPath((Join-Path $root $path))
  if ($file.StartsWith($root) -and (Test-Path $file -PathType Leaf)) {
    $bytes = [IO.File]::ReadAllBytes($file)
    $ext = [IO.Path]::GetExtension($file).ToLower()
    $ctx.Response.ContentType = $(if ($types[$ext]) { $types[$ext] } else { 'application/octet-stream' })
    $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  } else { $ctx.Response.StatusCode = 404 }
  $ctx.Response.Close()
}

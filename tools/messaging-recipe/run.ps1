param([switch]$BuildOnly, [string[]]$Provider = @('claude', 'vibe', 'opencode', 'zcode', 'codex-history'))
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$recipe = Join-Path ([System.IO.Path]::GetTempPath()) ('svlight-messaging-' + [guid]::NewGuid().ToString('N'))
$copy = Join-Path $recipe 'source'
$tauri = Join-Path $copy 'src-tauri'
$target = Join-Path $project 'src-tauri/target'
New-Item -ItemType Directory -Path $tauri,(Join-Path $copy 'tools') -Force | Out-Null
Push-Location $project
try {
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'Échec du build JS.' }
    Get-ChildItem -LiteralPath 'src-tauri' | Where-Object Name -ne 'target' | Copy-Item -Destination $tauri -Recurse
    Copy-Item -LiteralPath 'dist' -Destination $copy -Recurse
    Copy-Item -LiteralPath 'tools/zcode-refresh.cjs','tools/zcode-standalone.patch' -Destination (Join-Path $copy 'tools')
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'mailbox.rs') -Destination (Join-Path $tauri 'src/recipe_mailbox.rs')
    @'

[[bin]]
name = "svlight-messaging-recipe"
path = "src/main.rs"
'@ | Add-Content -Encoding utf8NoBOM -LiteralPath (Join-Path $tauri 'Cargo.toml')
    $entry = Join-Path $tauri 'src/main.rs'
    $source = (Get-Content -Raw -LiteralPath $entry).Replace('mod acp;', "mod recipe_mailbox;`nmod acp;")
    $builder = 'if let Err\(error\) = builder\.build\(\) \{\s*self\.windows\.lock\(\)\.unwrap\(\)\.remove\(&label\);\s*return Err\(detail\(error\)\);\s*\}'
    $dispatch = '(?m)^        let window_state = self\s*\r?\n            \.windows'
    if ([regex]::Matches($source, $builder).Count -ne 1 -or [regex]::Matches($source, $dispatch).Count -ne 1) {
        throw "Points d'instrumentation Tauri introuvables dans la copie."
    }
    $source = [regex]::Replace($source, $builder, @'
match builder.build() {
            Ok(window) => recipe_mailbox::launch(window),
            Err(error) => {
                self.windows.lock().unwrap().remove(&label);
                return Err(detail(error));
            }
        }
'@)
    $source = [regex]::Replace($source, $dispatch, @'
        if route == "recipe/result" { return recipe_mailbox::result(&window, body); }
        let window_state = self
            .windows
'@)
    Set-Content -NoNewline -Encoding utf8NoBOM -LiteralPath $entry -Value $source
    cargo build --manifest-path (Join-Path $tauri 'Cargo.toml') --target-dir $target --locked --features custom-protocol --bin svlight-messaging-recipe
    if ($LASTEXITCODE -ne 0) { throw 'Échec du build Rust de la recette.' }
    $binary = Join-Path $recipe 'svlight-messaging-recipe.exe'
    Copy-Item -LiteralPath (Join-Path $target 'debug/svlight-messaging-recipe.exe') -Destination $binary
    Write-Output "RECETTE=$recipe"
    if (-not $BuildOnly) {
        node (Join-Path $PSScriptRoot 'run.mjs') $binary $recipe @Provider
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
} finally {
    Pop-Location
}

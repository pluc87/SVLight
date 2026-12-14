# Analyse temporelle des campagnes (horodatages réels, mesures originales conservées)

Générée le 2026-12-13T19:29:54.617Z par `tools/bench/analyse-temporelle.mjs`.
Les fichiers bruts (raw/, raw-6paires/, raw-contre/) ne sont pas modifiés.

La boucle d'échantillonnage visait 1 Hz, mais chaque échantillon exécute
plusieurs requêtes WMI (Win32_Process, compteurs de performance) plus
EnumWindows : la fréquence effective est donc inférieure à 1 Hz et irrégulière.
Cette analyse la documente et recalcule les statistiques de la fenêtre de
stabilisation (dernier 40 % de la durée réelle lue sur les horodatages) sur les
seuls échantillons horodatés dans cette fenêtre.

## Fréquence effective par passage

| Campagne | Passage | Échantillons | Durée réelle (s) | Fréquence effective (Hz) | Intervalle médian (s) | p95 (s) | Max (s) | Échantillons en fenêtre stab. | Couverture stab. (vs 1 Hz) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| raw | A-svlight-p1 | 16 | 23.0 | 0.70 | 1.99 | 2.01 | 2.01 | 6 | 0.65 |
| raw | A-svlight-p2 | 20 | 24.0 | 0.83 | 1.00 | 2.02 | 2.02 | 10 | 1.04 |
| raw | A-vscode-p1 | 19 | 24.0 | 0.79 | 1.00 | 2.01 | 2.01 | 10 | 1.04 |
| raw | A-vscode-p2 | 13 | 23.0 | 0.57 | 2.00 | 2.01 | 2.01 | 5 | 0.54 |
| raw | B-svlight-p1 | 20 | 24.0 | 0.83 | 1.01 | 2.02 | 2.02 | 9 | 0.94 |
| raw | B-svlight-p2 | 17 | 24.0 | 0.71 | 1.50 | 2.01 | 2.01 | 8 | 0.83 |
| raw | B-vscode-p1 | 13 | 23.0 | 0.57 | 2.00 | 2.01 | 2.01 | 5 | 0.54 |
| raw | B-vscode-p2 | 23 | 24.0 | 0.96 | 1.00 | 2.00 | 2.00 | 10 | 1.04 |
| raw | Bw3-svlight-p1 | 13 | 24.0 | 0.54 | 2.00 | 2.02 | 2.02 | 5 | 0.52 |
| raw | Bw3-svlight-p2 | 12 | 23.0 | 0.52 | 2.00 | 3.01 | 3.01 | 5 | 0.54 |
| raw | Bw3-vscode-p1 | 12 | 23.0 | 0.52 | 2.00 | 3.00 | 3.00 | 5 | 0.54 |
| raw | Bw3-vscode-p2 | 12 | 23.0 | 0.52 | 2.00 | 3.01 | 3.01 | 5 | 0.54 |
| raw | Bw5-svlight-p1 | 10 | 23.0 | 0.43 | 2.98 | 3.02 | 3.02 | 5 | 0.54 |
| raw | Bw5-svlight-p2 | 6 | 23.0 | 0.26 | 3.00 | 11.01 | 11.01 | 4 | 0.43 |
| raw | Bw5-vscode-p1 | 8 | 23.0 | 0.35 | 2.99 | 5.99 | 5.99 | 4 | 0.43 |
| raw | Bw5-vscode-p2 | 8 | 23.0 | 0.35 | 3.01 | 5.00 | 5.00 | 4 | 0.43 |
| raw | Cc1-svlight-p1 | 25 | 24.0 | 1.04 | 1.00 | 1.02 | 1.02 | 10 | 1.04 |
| raw | Cc1-svlight-p2 | 13 | 24.0 | 0.54 | 2.00 | 2.02 | 2.02 | 5 | 0.52 |
| raw | Cc10-svlight-p1 | 25 | 24.0 | 1.04 | 1.00 | 1.02 | 1.02 | 10 | 1.04 |
| raw | Cc10-svlight-p2 | 14 | 23.0 | 0.61 | 2.00 | 2.01 | 2.01 | 5 | 0.54 |
| raw | Cc5-svlight-p1 | 25 | 24.0 | 1.04 | 1.00 | 1.01 | 1.02 | 10 | 1.04 |
| raw | Cc5-svlight-p2 | 13 | 24.0 | 0.54 | 2.00 | 2.01 | 2.01 | 5 | 0.52 |
| raw | Dc10-svlight-p1 | 22 | 24.0 | 0.92 | 1.00 | 2.00 | 2.01 | 8 | 0.83 |
| raw | Dc10-svlight-p2 | 13 | 23.0 | 0.56 | 2.00 | 2.01 | 2.01 | 6 | 0.65 |
| raw | Dw5c2-svlight-p1 | 13 | 24.0 | 0.54 | 2.00 | 2.01 | 2.01 | 5 | 0.52 |
| raw | Dw5c2-svlight-p2 | 8 | 22.0 | 0.36 | 3.00 | 4.00 | 4.00 | 3 | 0.34 |
| raw | SIMt1-svlight-p1 | 24 | 24.0 | 1.00 | 1.00 | 1.01 | 2.01 | 10 | 1.04 |
| raw | SIMt1-svlight-p2 | 15 | 23.0 | 0.65 | 2.00 | 2.02 | 2.02 | 6 | 0.65 |
| raw | SIMt1-vscode-p1 | 9 | 24.0 | 0.37 | 2.00 | 10.01 | 10.01 | 5 | 0.52 |
| raw | SIMt1-vscode-p2 | 13 | 24.0 | 0.54 | 2.00 | 2.02 | 2.02 | 5 | 0.52 |
| raw | SIMt10-svlight-p1 | 13 | 24.0 | 0.54 | 2.00 | 2.02 | 2.02 | 5 | 0.52 |
| raw | SIMt10-svlight-p2 | 12 | 23.0 | 0.52 | 2.00 | 3.00 | 3.00 | 5 | 0.54 |
| raw | SIMt10-vscode-p1 | 18 | 24.0 | 0.75 | 1.01 | 2.01 | 2.01 | 5 | 0.52 |
| raw | SIMt10-vscode-p2 | 13 | 24.0 | 0.54 | 2.00 | 2.01 | 2.01 | 5 | 0.52 |
| raw | SIMt5-svlight-p1 | 17 | 24.0 | 0.71 | 1.50 | 2.01 | 2.01 | 9 | 0.94 |
| raw | SIMt5-svlight-p2 | 13 | 24.0 | 0.54 | 2.00 | 2.02 | 2.02 | 5 | 0.52 |
| raw | SIMt5-vscode-p1 | 13 | 24.0 | 0.54 | 2.00 | 2.01 | 2.01 | 5 | 0.52 |
| raw | SIMt5-vscode-p2 | 13 | 24.0 | 0.54 | 2.00 | 2.01 | 2.01 | 5 | 0.52 |
| raw-6paires | B-svlight-p1 | 16 | 44.0 | 0.36 | 3.00 | 8.01 | 8.01 | 8 | 0.45 |
| raw-6paires | B-svlight-p2 | 21 | 44.0 | 0.48 | 2.00 | 4.01 | 4.01 | 9 | 0.51 |
| raw-6paires | B-svlight-p3 | 21 | 43.0 | 0.49 | 2.00 | 4.00 | 4.00 | 9 | 0.52 |
| raw-6paires | B-svlight-p4 | 21 | 43.0 | 0.49 | 2.00 | 4.01 | 4.01 | 9 | 0.52 |
| raw-6paires | B-svlight-p5 | 21 | 43.0 | 0.49 | 2.00 | 4.01 | 4.01 | 9 | 0.52 |
| raw-6paires | B-svlight-p6 | 21 | 43.0 | 0.49 | 2.00 | 4.00 | 4.00 | 9 | 0.52 |
| raw-6paires | B-vscode-p1 | 15 | 43.0 | 0.35 | 3.00 | 5.01 | 5.01 | 6 | 0.35 |
| raw-6paires | B-vscode-p2 | 22 | 43.0 | 0.51 | 2.00 | 2.01 | 3.00 | 9 | 0.52 |
| raw-6paires | B-vscode-p3 | 17 | 43.0 | 0.40 | 2.00 | 10.01 | 10.01 | 6 | 0.35 |
| raw-6paires | B-vscode-p4 | 18 | 44.0 | 0.41 | 2.01 | 5.00 | 5.00 | 8 | 0.45 |
| raw-6paires | B-vscode-p5 | 21 | 43.0 | 0.49 | 2.00 | 3.01 | 3.01 | 9 | 0.52 |
| raw-6paires | B-vscode-p6 | 18 | 43.0 | 0.42 | 2.01 | 5.01 | 5.01 | 7 | 0.41 |
| raw-6paires | Bw3-svlight-p1 | 15 | 43.0 | 0.35 | 3.00 | 4.02 | 4.02 | 6 | 0.35 |
| raw-6paires | Bw3-svlight-p2 | 15 | 43.0 | 0.35 | 3.00 | 4.01 | 4.01 | 6 | 0.35 |
| raw-6paires | Bw3-svlight-p3 | 16 | 43.0 | 0.37 | 3.00 | 3.01 | 3.01 | 7 | 0.41 |
| raw-6paires | Bw3-svlight-p4 | 15 | 43.0 | 0.35 | 3.00 | 4.00 | 4.00 | 6 | 0.35 |
| raw-6paires | Bw3-svlight-p5 | 16 | 43.0 | 0.37 | 3.00 | 4.00 | 4.00 | 7 | 0.41 |
| raw-6paires | Bw3-svlight-p6 | 15 | 42.0 | 0.36 | 3.00 | 3.01 | 3.01 | 6 | 0.36 |
| raw-6paires | Bw3-vscode-p1 | 14 | 42.0 | 0.33 | 3.00 | 5.02 | 5.02 | 6 | 0.36 |
| raw-6paires | Bw3-vscode-p2 | 15 | 44.0 | 0.34 | 3.00 | 5.01 | 5.01 | 6 | 0.34 |
| raw-6paires | Bw3-vscode-p3 | 14 | 42.0 | 0.33 | 3.00 | 5.01 | 5.01 | 6 | 0.36 |
| raw-6paires | Bw3-vscode-p4 | 14 | 42.0 | 0.33 | 3.00 | 4.01 | 4.01 | 6 | 0.36 |
| raw-6paires | Bw3-vscode-p5 | 11 | 42.0 | 0.26 | 3.00 | 12.00 | 12.00 | 6 | 0.36 |
| raw-6paires | Bw3-vscode-p6 | 6 | 39.0 | 0.15 | 8.99 | 8.99 | 8.99 | 2 | 0.13 |
| raw-6paires | Bw5-svlight-p1 | 12 | 42.0 | 0.29 | 4.00 | 4.02 | 4.02 | 5 | 0.30 |
| raw-6paires | Bw5-svlight-p2 | 13 | 44.0 | 0.30 | 3.99 | 4.01 | 4.01 | 5 | 0.28 |
| raw-6paires | Bw5-svlight-p3 | 13 | 43.0 | 0.30 | 3.99 | 4.01 | 4.01 | 6 | 0.35 |
| raw-6paires | Bw5-svlight-p4 | 14 | 42.0 | 0.33 | 3.01 | 4.02 | 4.02 | 6 | 0.36 |
| raw-6paires | Bw5-svlight-p5 | 13 | 43.0 | 0.30 | 3.99 | 4.01 | 4.01 | 5 | 0.29 |
| raw-6paires | Bw5-svlight-p6 | 14 | 43.0 | 0.33 | 3.01 | 4.01 | 4.01 | 6 | 0.35 |
| raw-6paires | Bw5-vscode-p1 | 11 | 43.0 | 0.26 | 4.00 | 7.00 | 7.00 | 5 | 0.29 |
| raw-6paires | Bw5-vscode-p2 | 11 | 44.0 | 0.25 | 4.00 | 7.01 | 7.01 | 5 | 0.28 |
| raw-6paires | Bw5-vscode-p3 | 10 | 43.0 | 0.23 | 4.01 | 7.00 | 7.00 | 5 | 0.29 |
| raw-6paires | Bw5-vscode-p4 | 11 | 44.0 | 0.25 | 4.00 | 7.01 | 7.01 | 5 | 0.28 |
| raw-6paires | Bw5-vscode-p5 | 10 | 41.0 | 0.24 | 4.00 | 8.02 | 8.02 | 5 | 0.30 |
| raw-6paires | Bw5-vscode-p6 | 10 | 41.0 | 0.24 | 4.00 | 6.01 | 6.01 | 4 | 0.24 |
| raw-contre | BS-svlight-p1 | 16 | 43.0 | 0.37 | 2.99 | 7.00 | 7.00 | 8 | 0.47 |
| raw-contre | BS-svlight-p2 | 21 | 43.0 | 0.49 | 2.00 | 4.00 | 4.00 | 9 | 0.52 |
| raw-contre | BS-svlight-p3 | 17 | 43.0 | 0.40 | 3.00 | 4.01 | 4.01 | 7 | 0.41 |
| raw-contre | BS-svlight-p4 | 22 | 43.0 | 0.51 | 2.00 | 2.01 | 3.01 | 9 | 0.52 |
| raw-contre | BS-svlight-p5 | 21 | 44.0 | 0.48 | 2.00 | 4.01 | 4.01 | 9 | 0.51 |
| raw-contre | BS-svlight-p6 | 18 | 44.0 | 0.41 | 2.99 | 3.02 | 3.02 | 7 | 0.40 |
| raw-contre | BS-vscode-p1 | 13 | 44.0 | 0.30 | 3.00 | 13.01 | 13.01 | 7 | 0.40 |
| raw-contre | BS-vscode-p2 | 16 | 44.0 | 0.36 | 3.00 | 4.01 | 4.01 | 7 | 0.40 |
| raw-contre | BS-vscode-p3 | 22 | 43.0 | 0.51 | 2.00 | 2.02 | 3.01 | 9 | 0.52 |
| raw-contre | BS-vscode-p4 | 22 | 44.0 | 0.50 | 2.00 | 2.01 | 4.01 | 9 | 0.51 |
| raw-contre | BS-vscode-p5 | 18 | 42.0 | 0.43 | 2.00 | 4.01 | 4.01 | 9 | 0.54 |
| raw-contre | BS-vscode-p6 | 16 | 44.0 | 0.36 | 3.00 | 4.01 | 4.01 | 6 | 0.34 |
| raw-contre | BSw3-svlight-p1 | 14 | 42.0 | 0.33 | 3.00 | 6.00 | 6.00 | 6 | 0.36 |
| raw-contre | BSw3-svlight-p2 | 22 | 43.0 | 0.51 | 2.00 | 2.03 | 3.00 | 9 | 0.52 |
| raw-contre | BSw3-svlight-p3 | 16 | 44.0 | 0.36 | 3.00 | 5.01 | 5.01 | 7 | 0.40 |
| raw-contre | BSw3-svlight-p4 | 20 | 39.0 | 0.51 | 2.00 | 3.01 | 3.01 | 8 | 0.51 |
| raw-contre | BSw3-svlight-p5 | 18 | 44.0 | 0.41 | 2.99 | 4.00 | 4.00 | 7 | 0.40 |
| raw-contre | BSw3-svlight-p6 | 17 | 44.0 | 0.39 | 2.99 | 5.01 | 5.01 | 7 | 0.40 |
| raw-contre | BSw3-vscode-p1 | 15 | 44.0 | 0.34 | 3.00 | 5.01 | 5.01 | 6 | 0.34 |
| raw-contre | BSw3-vscode-p2 | 16 | 44.0 | 0.36 | 2.99 | 5.01 | 5.01 | 7 | 0.40 |
| raw-contre | BSw3-vscode-p3 | 16 | 44.0 | 0.36 | 3.00 | 5.02 | 5.02 | 7 | 0.40 |
| raw-contre | BSw3-vscode-p4 | 16 | 44.0 | 0.36 | 3.00 | 4.03 | 4.03 | 7 | 0.40 |
| raw-contre | BSw3-vscode-p5 | 15 | 43.0 | 0.35 | 3.00 | 4.01 | 4.01 | 6 | 0.35 |
| raw-contre | BSw3-vscode-p6 | 15 | 43.0 | 0.35 | 3.00 | 4.02 | 4.02 | 6 | 0.35 |
| raw-contre | BSw5-svlight-p1 | 16 | 42.0 | 0.38 | 3.00 | 5.00 | 5.00 | 6 | 0.36 |
| raw-contre | BSw5-svlight-p2 | 22 | 43.0 | 0.51 | 2.00 | 2.02 | 3.02 | 9 | 0.52 |
| raw-contre | BSw5-svlight-p3 | 22 | 43.0 | 0.51 | 2.00 | 2.02 | 3.00 | 9 | 0.52 |
| raw-contre | BSw5-svlight-p4 | 17 | 43.0 | 0.40 | 2.99 | 5.00 | 5.00 | 8 | 0.47 |
| raw-contre | BSw5-svlight-p5 | 16 | 44.0 | 0.36 | 2.99 | 5.01 | 5.01 | 7 | 0.40 |
| raw-contre | BSw5-svlight-p6 | 16 | 44.0 | 0.36 | 2.00 | 11.00 | 11.00 | 9 | 0.51 |
| raw-contre | BSw5-vscode-p1 | 14 | 42.0 | 0.33 | 3.00 | 6.01 | 6.01 | 6 | 0.36 |
| raw-contre | BSw5-vscode-p2 | 14 | 43.0 | 0.33 | 3.00 | 7.03 | 7.03 | 6 | 0.35 |
| raw-contre | BSw5-vscode-p3 | 18 | 44.0 | 0.41 | 2.01 | 5.01 | 5.01 | 8 | 0.45 |
| raw-contre | BSw5-vscode-p4 | 17 | 44.0 | 0.39 | 2.99 | 6.02 | 6.02 | 8 | 0.45 |
| raw-contre | BSw5-vscode-p5 | 14 | 42.0 | 0.33 | 3.00 | 5.01 | 5.01 | 6 | 0.36 |
| raw-contre | BSw5-vscode-p6 | 14 | 42.0 | 0.33 | 3.00 | 6.01 | 6.01 | 6 | 0.36 |

## Statistiques recalculées sur la fenêtre stabilisée (horodatages réels)

| Campagne | Passage | Médiane privée engagée, fenêtre stabilisée | Médiane privée engagée, passage entier | Écart relatif |
| --- | --- | ---: | ---: | ---: |
| raw | A-svlight-p1 | 204.8 Mio | 235.0 Mio | -12.9 % |
| raw | A-svlight-p2 | 211.1 Mio | 211.1 Mio | -0.0 % |
| raw | A-vscode-p1 | 1615.2 Mio | 1615.2 Mio | 0.0 % |
| raw | A-vscode-p2 | 1724.5 Mio | 1724.0 Mio | 0.0 % |
| raw | B-svlight-p1 | 205.9 Mio | 205.9 Mio | -0.0 % |
| raw | B-svlight-p2 | 206.7 Mio | 206.8 Mio | -0.0 % |
| raw | B-vscode-p1 | 1598.6 Mio | 1598.6 Mio | 0.0 % |
| raw | B-vscode-p2 | 1635.7 Mio | 1635.9 Mio | -0.0 % |
| raw | Bw3-svlight-p1 | 619.0 Mio | 673.3 Mio | -8.1 % |
| raw | Bw3-svlight-p2 | 627.6 Mio | 675.8 Mio | -7.1 % |
| raw | Bw3-vscode-p1 | 4601.3 Mio | 4601.1 Mio | 0.0 % |
| raw | Bw3-vscode-p2 | 5028.7 Mio | 4922.5 Mio | 2.2 % |
| raw | Bw5-svlight-p1 | 1038.7 Mio | 1038.8 Mio | -0.0 % |
| raw | Bw5-svlight-p2 | 1042.9 Mio | 1042.9 Mio | 0.0 % |
| raw | Bw5-vscode-p1 | 8031.3 Mio | 7890.3 Mio | 1.8 % |
| raw | Bw5-vscode-p2 | 8995.0 Mio | 8592.2 Mio | 4.7 % |
| raw | Cc1-svlight-p1 | 229.7 Mio | 229.7 Mio | -0.0 % |
| raw | Cc1-svlight-p2 | 228.4 Mio | 228.5 Mio | -0.0 % |
| raw | Cc10-svlight-p1 | 233.9 Mio | 233.7 Mio | 0.1 % |
| raw | Cc10-svlight-p2 | 229.8 Mio | 229.7 Mio | 0.1 % |
| raw | Cc5-svlight-p1 | 231.2 Mio | 231.3 Mio | -0.0 % |
| raw | Cc5-svlight-p2 | 233.1 Mio | 231.9 Mio | 0.5 % |
| raw | Dc10-svlight-p1 | 236.2 Mio | 236.0 Mio | 0.1 % |
| raw | Dc10-svlight-p2 | 231.4 Mio | 231.4 Mio | -0.0 % |
| raw | Dw5c2-svlight-p1 | 1167.5 Mio | 1166.3 Mio | 0.1 % |
| raw | Dw5c2-svlight-p2 | 1166.8 Mio | 1166.8 Mio | 0.0 % |
| raw | SIMt1-svlight-p1 | 213.3 Mio | 213.4 Mio | -0.0 % |
| raw | SIMt1-svlight-p2 | 213.0 Mio | 213.7 Mio | -0.3 % |
| raw | SIMt1-vscode-p1 | 1671.1 Mio | 1672.2 Mio | -0.1 % |
| raw | SIMt1-vscode-p2 | 1782.1 Mio | 1783.5 Mio | -0.1 % |
| raw | SIMt10-svlight-p1 | 233.1 Mio | 233.2 Mio | -0.0 % |
| raw | SIMt10-svlight-p2 | 233.4 Mio | 237.7 Mio | -1.8 % |
| raw | SIMt10-vscode-p1 | 1253.0 Mio | 1389.1 Mio | -9.8 % |
| raw | SIMt10-vscode-p2 | 1425.7 Mio | 1448.4 Mio | -1.6 % |
| raw | SIMt5-svlight-p1 | 221.1 Mio | 221.2 Mio | -0.0 % |
| raw | SIMt5-svlight-p2 | 221.7 Mio | 221.8 Mio | -0.0 % |
| raw | SIMt5-vscode-p1 | 1535.8 Mio | 1637.5 Mio | -6.2 % |
| raw | SIMt5-vscode-p2 | 1533.3 Mio | 1799.9 Mio | -14.8 % |
| raw-6paires | B-svlight-p1 | 212.3 Mio | 212.3 Mio | 0.0 % |
| raw-6paires | B-svlight-p2 | 210.8 Mio | 210.8 Mio | 0.0 % |
| raw-6paires | B-svlight-p3 | 207.0 Mio | 206.9 Mio | 0.1 % |
| raw-6paires | B-svlight-p4 | 208.1 Mio | 208.2 Mio | -0.0 % |
| raw-6paires | B-svlight-p5 | 209.3 Mio | 209.3 Mio | 0.0 % |
| raw-6paires | B-svlight-p6 | 208.0 Mio | 208.0 Mio | 0.0 % |
| raw-6paires | B-vscode-p1 | 1273.0 Mio | 1664.0 Mio | -23.5 % |
| raw-6paires | B-vscode-p2 | 1242.0 Mio | 1604.7 Mio | -22.6 % |
| raw-6paires | B-vscode-p3 | 1223.0 Mio | 1528.3 Mio | -20.0 % |
| raw-6paires | B-vscode-p4 | 1249.1 Mio | 1466.5 Mio | -14.8 % |
| raw-6paires | B-vscode-p5 | 1237.8 Mio | 1553.6 Mio | -20.3 % |
| raw-6paires | B-vscode-p6 | 1277.9 Mio | 1660.0 Mio | -23.0 % |
| raw-6paires | Bw3-svlight-p1 | 630.5 Mio | 630.4 Mio | 0.0 % |
| raw-6paires | Bw3-svlight-p2 | 626.4 Mio | 626.0 Mio | 0.1 % |
| raw-6paires | Bw3-svlight-p3 | 624.4 Mio | 624.5 Mio | -0.0 % |
| raw-6paires | Bw3-svlight-p4 | 633.1 Mio | 632.7 Mio | 0.1 % |
| raw-6paires | Bw3-svlight-p5 | 626.3 Mio | 626.3 Mio | -0.0 % |
| raw-6paires | Bw3-svlight-p6 | 632.1 Mio | 631.7 Mio | 0.1 % |
| raw-6paires | Bw3-vscode-p1 | 3768.9 Mio | 4899.8 Mio | -23.1 % |
| raw-6paires | Bw3-vscode-p2 | 3847.5 Mio | 4501.3 Mio | -14.5 % |
| raw-6paires | Bw3-vscode-p3 | 3738.7 Mio | 5075.7 Mio | -26.3 % |
| raw-6paires | Bw3-vscode-p4 | 3953.3 Mio | 4520.9 Mio | -12.6 % |
| raw-6paires | Bw3-vscode-p5 | 3824.8 Mio | 4289.2 Mio | -10.8 % |
| raw-6paires | Bw3-vscode-p6 | 10573.5 Mio | 10924.7 Mio | -3.2 % |
| raw-6paires | Bw5-svlight-p1 | 1045.9 Mio | 1044.8 Mio | 0.1 % |
| raw-6paires | Bw5-svlight-p2 | 1052.5 Mio | 1052.1 Mio | 0.0 % |
| raw-6paires | Bw5-svlight-p3 | 1046.8 Mio | 1046.8 Mio | 0.0 % |
| raw-6paires | Bw5-svlight-p4 | 1053.8 Mio | 1053.4 Mio | 0.0 % |
| raw-6paires | Bw5-svlight-p5 | 1046.4 Mio | 1046.2 Mio | 0.0 % |
| raw-6paires | Bw5-svlight-p6 | 1046.3 Mio | 1045.2 Mio | 0.1 % |
| raw-6paires | Bw5-vscode-p1 | 6335.4 Mio | 7498.8 Mio | -15.5 % |
| raw-6paires | Bw5-vscode-p2 | 6466.6 Mio | 7367.3 Mio | -12.2 % |
| raw-6paires | Bw5-vscode-p3 | 6509.4 Mio | 7236.7 Mio | -10.0 % |
| raw-6paires | Bw5-vscode-p4 | 6090.9 Mio | 7430.7 Mio | -18.0 % |
| raw-6paires | Bw5-vscode-p5 | 6737.2 Mio | 8174.1 Mio | -17.6 % |
| raw-6paires | Bw5-vscode-p6 | 6742.2 Mio | 7910.8 Mio | -14.8 % |
| raw-contre | BS-svlight-p1 | 210.6 Mio | 210.6 Mio | -0.0 % |
| raw-contre | BS-svlight-p2 | 209.4 Mio | 209.3 Mio | 0.0 % |
| raw-contre | BS-svlight-p3 | 208.4 Mio | 208.4 Mio | 0.0 % |
| raw-contre | BS-svlight-p4 | 208.2 Mio | 208.2 Mio | 0.0 % |
| raw-contre | BS-svlight-p5 | 207.0 Mio | 206.9 Mio | 0.0 % |
| raw-contre | BS-svlight-p6 | 208.4 Mio | 208.4 Mio | 0.0 % |
| raw-contre | BS-vscode-p1 | 1377.3 Mio | 1442.4 Mio | -4.5 % |
| raw-contre | BS-vscode-p2 | 1266.0 Mio | 1433.8 Mio | -11.7 % |
| raw-contre | BS-vscode-p3 | 1354.5 Mio | 1594.9 Mio | -15.1 % |
| raw-contre | BS-vscode-p4 | 1211.8 Mio | 1628.5 Mio | -25.6 % |
| raw-contre | BS-vscode-p5 | 1249.3 Mio | 1477.0 Mio | -15.4 % |
| raw-contre | BS-vscode-p6 | 1240.6 Mio | 1499.4 Mio | -17.3 % |
| raw-contre | BSw3-svlight-p1 | 340.5 Mio | 352.7 Mio | -3.5 % |
| raw-contre | BSw3-svlight-p2 | 333.7 Mio | 343.8 Mio | -2.9 % |
| raw-contre | BSw3-svlight-p3 | 339.3 Mio | 349.4 Mio | -2.9 % |
| raw-contre | BSw3-svlight-p4 | 353.8 Mio | 351.8 Mio | 0.6 % |
| raw-contre | BSw3-svlight-p5 | 338.4 Mio | 350.2 Mio | -3.4 % |
| raw-contre | BSw3-svlight-p6 | 340.1 Mio | 350.7 Mio | -3.0 % |
| raw-contre | BSw3-vscode-p1 | 2465.5 Mio | 3110.6 Mio | -20.7 % |
| raw-contre | BSw3-vscode-p2 | 2447.9 Mio | 3049.5 Mio | -19.7 % |
| raw-contre | BSw3-vscode-p3 | 2408.6 Mio | 3065.9 Mio | -21.4 % |
| raw-contre | BSw3-vscode-p4 | 2507.8 Mio | 3018.9 Mio | -16.9 % |
| raw-contre | BSw3-vscode-p5 | 2409.6 Mio | 3312.4 Mio | -27.3 % |
| raw-contre | BSw3-vscode-p6 | 2478.8 Mio | 3304.9 Mio | -25.0 % |
| raw-contre | BSw5-svlight-p1 | 465.7 Mio | 487.3 Mio | -4.4 % |
| raw-contre | BSw5-svlight-p2 | 467.4 Mio | 490.3 Mio | -4.7 % |
| raw-contre | BSw5-svlight-p3 | 467.9 Mio | 489.9 Mio | -4.5 % |
| raw-contre | BSw5-svlight-p4 | 469.6 Mio | 493.3 Mio | -4.8 % |
| raw-contre | BSw5-svlight-p5 | 472.7 Mio | 495.9 Mio | -4.7 % |
| raw-contre | BSw5-svlight-p6 | 467.1 Mio | 467.8 Mio | -0.2 % |
| raw-contre | BSw5-vscode-p1 | 3712.2 Mio | 5162.1 Mio | -28.1 % |
| raw-contre | BSw5-vscode-p2 | 3633.6 Mio | 4626.7 Mio | -21.5 % |
| raw-contre | BSw5-vscode-p3 | 3665.4 Mio | 5151.1 Mio | -28.8 % |
| raw-contre | BSw5-vscode-p4 | 3687.4 Mio | 4199.3 Mio | -12.2 % |
| raw-contre | BSw5-vscode-p5 | 3708.6 Mio | 5278.0 Mio | -29.7 % |
| raw-contre | BSw5-vscode-p6 | 3906.7 Mio | 5419.8 Mio | -27.9 % |

## Synthèse globale

- 1728 échantillons au total sur 110 passages ; fréquence effective entre 0.15 et 1.04 Hz (cible 1 Hz non atteinte à cause du coût de chaque échantillon) ; plus grand intervalle observé : 13.0 s (ralentissement ponctuel d'une requête WMI, ex. trou de 6 s signalé par FIL-1).
- La fenêtre de stabilisation (dernier 40 % du temps réel) contient suffisamment d'échantillons pour une médiane robuste dans tous les passages ; la couverture y est documentée passage par passage.
- Les statistiques publiées dans les rapports restent calculées sur le dernier 40 % des lignes ; l'écart avec un calcul strictement horodaté est indiqué ci-dessus (colonne « écart relatif »).
- Recommandation pour les prochaines campagnes : horodatage réel déjà présent, mais il faudrait ralentir la boucle à une période fixe (ex. 2 s) pour une fréquence régulière, ou réduire le coût par échantillon (requête WMI unique par lot).

@echo off
setlocal
if defined SVLIGHT_SIM_NODE (
  "%SVLIGHT_SIM_NODE%" "%~dp0..\simulators\codex-sim.mjs" %*
) else (
  node "%~dp0..\simulators\codex-sim.mjs" %*
)

@echo off
setlocal
if defined SVLIGHT_SIM_NODE (
  "%SVLIGHT_SIM_NODE%" "%~dp0..\simulators\zcode-sim.mjs" %*
) else (
  node "%~dp0..\simulators\zcode-sim.mjs" %*
)

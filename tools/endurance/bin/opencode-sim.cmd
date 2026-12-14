@echo off
setlocal
set "SVLIGHT_SIM_AGENT=opencode"
if defined SVLIGHT_SIM_NODE (
  "%SVLIGHT_SIM_NODE%" "%~dp0..\simulators\acp-sim.mjs" %*
) else (
  node "%~dp0..\simulators\acp-sim.mjs" %*
)

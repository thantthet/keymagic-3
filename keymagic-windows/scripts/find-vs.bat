@echo off
:: Sets KM_CMAKE_GENERATOR and CMAKE_EXE for the newest installed Visual Studio with C++ tools.
:: Call it (call "%~dp0scripts\find-vs.bat") before running CMake; it sets variables in the caller's scope.
::
:: GitHub's windows-latest image now ships only Visual Studio 18 2026, and a standalone CMake may not know
:: that generator yet, so prefer the CMake bundled with Visual Studio. Set KM_CMAKE_GENERATOR beforehand
:: to override the generator.

set "CMAKE_EXE=cmake"
set "KM_VS_PATH="
set "KM_VS_MAJOR="
set "KM_VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%KM_VSWHERE%" (
    for /f "usebackq delims=" %%i in (`"%KM_VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "KM_VS_PATH=%%i"
    for /f "usebackq tokens=1 delims=." %%i in (`"%KM_VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationVersion`) do set "KM_VS_MAJOR=%%i"
)
if not defined KM_CMAKE_GENERATOR (
    if "%KM_VS_MAJOR%"=="18" (set "KM_CMAKE_GENERATOR=Visual Studio 18 2026") else (set "KM_CMAKE_GENERATOR=Visual Studio 17 2022")
)
if defined KM_VS_PATH if exist "%KM_VS_PATH%\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe" (
    set "CMAKE_EXE=%KM_VS_PATH%\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
)
echo [INFO] CMake generator: %KM_CMAKE_GENERATOR%
echo [INFO] CMake: %CMAKE_EXE%
exit /b 0

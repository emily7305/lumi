@echo off
rem Builds ..\Lumi.exe (the launcher) and ..\app\LumiWindow.exe (Lumi's app window) with the C# compiler that
rem ships with Windows (.NET Framework 4). LumiWindow needs Microsoft's WebView2 files, already in ..\app.
cd /d "%~dp0"
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
"%CSC%" /nologo /target:winexe /optimize+ /win32icon:..\lumi.ico /r:System.Windows.Forms.dll /out:..\Lumi.exe Lumi.cs || exit /b 1
"%CSC%" /nologo /target:winexe /optimize+ /platform:x64 /win32icon:..\lumi.ico /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:..\app\Microsoft.Web.WebView2.Core.dll /r:..\app\Microsoft.Web.WebView2.WinForms.dll /out:..\app\LumiWindow.exe LumiWindow.cs || exit /b 1
echo Built Lumi.exe and app\LumiWindow.exe

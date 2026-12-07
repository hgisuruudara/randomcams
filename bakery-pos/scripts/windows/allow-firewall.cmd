@echo off
rem Lets phones on the same Wi-Fi reach the till (port 8080). Needs administrator rights.
netsh advfirewall firewall delete rule name="Bakery Till" >nul 2>nul
netsh advfirewall firewall add rule name="Bakery Till" dir=in action=allow protocol=TCP localport=8080 profile=private,domain

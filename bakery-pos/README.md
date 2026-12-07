# Bakery Till

An order and receipt till for a small bakery, cafe or market stall. It runs on one Windows laptop and keeps everything in one database file on that laptop. On the laptop it installs as an app with its own window and icon. Phones open it in the browser over Wi-Fi, so nothing has to be installed on them. There is no web hosting and no monthly fee, and it works with no internet connection.

## Install on the Windows laptop

1. Install Node.js (the LTS version, 22.13 or newer) from https://nodejs.org. Keep the default options.
2. Copy this folder to the laptop, for example to `C:\BakeryTill`.
3. Double-click `Install Till (Windows).bat`. It does three things: it sets the till server to start by itself, hidden, each time you sign in to Windows; it asks Windows to let phones on the Wi-Fi reach the till (click Yes when Windows asks); and it opens the till in the browser.
4. In the browser, click Install app at the top of the till (Edge or Chrome). The till now has an icon on the desktop and in the Start menu and opens in its own window. You can pin it to the taskbar.

The first time, you choose the shop name, your name and your PIN, and you can add a sample menu to try things out.

To run the till without installing it, double-click `Start Till (Windows).bat` and keep its window open while you trade. To remove the automatic start, run `scripts\Uninstall Till (Windows).bat`, then uninstall the app from the Start menu.

All data is in `data\bakery.db` inside the till folder. Backups go to `data\backups` unless you choose another folder. The server log is `data\server.log`.

## Open it on a phone

Connect the phone to the same Wi-Fi as the laptop. With no Wi-Fi at a market, turn on the laptop's Mobile hotspot (Settings, Network and internet) and connect the phone to it. Open the address shown under Settings, Open the till on a phone (for example `http://192.168.137.1:8080`), or scan the QR code there. Then add it to the home screen: on Android use the browser menu and "Add to Home screen", on iPhone use Share and "Add to Home Screen".

If the phone cannot connect, check that the Wi-Fi network is set to Private on the laptop (Settings, Network and internet, the network's properties) and run the installer again so the firewall rule is added.

Each person signs in with their own PIN, and their name is saved on every sale they take.

## How it works

The laptop runs a small server (`server\server.js`) that saves each sale to the SQLite database the moment it is taken and sends a live update to every open screen, so the queue and totals change on both devices at once.

Order numbers start at 1 for each selling day and come only from the laptop, so they never repeat within a day. Closing the day (Day screen) resets the numbers, and the next sale opens a new day. If the phone loses the Wi-Fi link, it keeps taking sales, saves them on the phone and gives the customer a short number such as B1 (B is the phone's register letter). When the link is back it sends them to the laptop without any action from you. The page must stay open on the phone while the link is down. A phone that reloads the page while the laptop is out of reach cannot open the till until the link returns.

Prices include tax (GST or VAT). Each item can have its own tax rate, for example 0% for basic food, and the receipt and the tax report show the tax per rate.

## Screens

- Order: large item buttons with search by name or barcode (a USB barcode scanner works), categories, meal deals, add-ons, a note per item, customer name, discount by amount or percent, free items, undo and cancel, and a running total. Payment by cash (with change calculator and note buttons), card or mobile pay. Card payments are taken on your own card reader; the app only records the method and amount.
- Queue: open orders with items, notes and waiting time; tap Ready, then Collected. A sound plays for each new order.
- Sales: the day's sales, reprint, QR code or email receipt, and refunds with a reason.
- Reports: live totals for today, cash, card and mobile totals, best sellers, weekly and monthly totals, events compared with costs and profit, the tax summary per rate, and CSV or Excel export.
- Menu: items with price, category, allergens, barcode and photo, add-ons, meal deals, saved menus (for example summer market and winter) with one-tap switching, sold-out switches and stock counts.
- Day: event or location, cash float, costs (pitch fee, fuel, ingredients), and the end-of-day close with a cash count and the difference from the expected cash. Closing saves the leftover stock and makes a backup.
- Settings: install button, screen mode (light, dark, high contrast for sunlight), text size, printer, shop details, people and PINs, backup and restore.

## Receipt printer (SK58)

The receipt follows the usual cafe layout: the order number in large print, the shop details, TAX INVOICE, the items, the total including tax, the payment method and the tax included. Choose the paper width (58 mm, 80 mm or 40 mm) and the printing method per device under Settings:

- Through the laptop (best for the SK58): pair the SK58 with the laptop in Windows Bluetooth settings. Under More Bluetooth settings, COM Ports, note the Outgoing COM port, for example COM5. Type it under Settings, Printer on the laptop, and click Test print. Any device, phone included, can then print through the laptop.
- Print dialog: uses the Windows printer driver, if you installed one for the SK58. Set the paper to 58 mm with no margins.
- Bluetooth and USB / serial: Edge or Chrome on the laptop connects to the printer directly.

## Backup and restore

A backup is made when you close the day and every evening at the time you set (23:30 by default). Point the backup folder at a USB stick (for example `E:\TillBackup`) or a OneDrive folder under Settings. If the folder cannot be written, for example because the USB stick is not plugged in, the backup goes to `data\backups` and the app shows a warning. To restore, pick a backup from the list or upload a `.db` file. The current data is backed up before it is replaced.

## Other settings

The server uses port 8080. To keep the data in another folder, set the `BAKERY_DATA_DIR` environment variable.

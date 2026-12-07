# Bakery Till

An order and receipt till for a small bakery, cafe or market stall. It runs on one laptop and keeps everything in one database file on that laptop. Phones open it in the browser over Wi-Fi, so nothing has to be installed on them. There is no web hosting and no monthly fee, and it works with no internet connection.

## Install on the laptop

1. Install Node.js (the LTS version, 22.13 or newer) from https://nodejs.org. This is the only install.
2. Copy this folder anywhere on the laptop, for example to Documents.
3. Double-click the start file for your system:
   - Windows: `Start Till (Windows).bat`
   - macOS: `Start Till (Mac).command` (the first time, right-click it and choose Open)
   - Linux: `start-till-linux.sh` or `Bakery Till.desktop`

A window opens with the till's addresses and the browser opens the till. Keep that window open while you trade. The first time, you choose the shop name, your name and your PIN, and you can add a sample menu to try things out.

All data is in `data/bakery.db`. Backups go to `data/backups` unless you choose another folder.

## Open it on a phone

Connect the phone to the same Wi-Fi as the laptop. With no Wi-Fi at a market, turn on the laptop's own hotspot and connect the phone to it. Open the address shown in the start window (for example `http://192.168.1.20:8080`), or scan the QR code under Settings on the laptop. Then add it to the home screen: on Android use the browser menu and "Add to Home screen", on iPhone use Share and "Add to Home Screen".

Each person signs in with their own PIN, and their name is saved on every sale they take.

## How it works

The laptop runs a small server (`server/server.js`) that saves each sale to the SQLite database the moment it is taken and sends a live update to every open screen, so the queue and totals change on both devices at once.

Order numbers start at 1 for each selling day and come only from the laptop, so they never repeat within a day. Closing the day (Day screen) resets the numbers, and the next sale opens a new day. If the phone loses the Wi-Fi link, it keeps taking sales, saves them on the phone and gives the customer a short number such as B1 (B is the phone's register letter). When the link is back it sends them to the laptop without any action from you. The page must stay open on the phone while the link is down. A phone that reloads the page while the laptop is out of reach cannot open the till until the link returns.

Prices include tax (GST or VAT). Each item can have its own tax rate, for example 0% for basic food, and the receipt and the tax report show the tax per rate.

## Screens

- Order: large item buttons with search by name or barcode (a USB barcode scanner works), categories, meal deals, add-ons, a note per item, customer name, discount by amount or percent, free items, undo and cancel, and a running total. Payment by cash (with change calculator and note buttons), card or mobile pay. Card payments are taken on your own card reader; the app only records the method and amount.
- Queue: open orders with items, notes and waiting time; tap Ready, then Collected. A sound plays for each new order.
- Sales: the day's sales, reprint, QR code or email receipt, and refunds with a reason.
- Reports: live totals for today, cash, card and mobile totals, best sellers, weekly and monthly totals, events compared with costs and profit, the tax summary per rate, and CSV or Excel export.
- Menu: items with price, category, allergens, barcode and photo, add-ons, meal deals, saved menus (for example summer market and winter) with one-tap switching, sold-out switches and stock counts.
- Day: event or location, cash float, costs (pitch fee, fuel, ingredients), and the end-of-day close with a cash count and the difference from the expected cash. Closing saves the leftover stock and makes a backup.
- Settings: screen mode (light, dark, high contrast for sunlight), text size, printer, shop details, people and PINs, backup and restore.

## Receipt printer (SK58 and similar)

The receipt follows the usual cafe layout: the order number in large print, the shop details, TAX INVOICE, the items, the total including tax, the payment method and the tax included. Choose the paper width (58 mm, 80 mm or 40 mm) and the printing method per device under Settings:

- Print dialog: uses the printer driver on the device. Set the paper to 58 mm with no margins.
- Through the laptop: any device, phone included, sends the receipt to the printer connected to the laptop. Set the port under Settings, Printer on the laptop. For a Bluetooth SK58, pair it with the laptop first. Windows gives it a COM port (enter for example `COM5`). On macOS use `/dev/cu.<printer name>`, on Linux `/dev/rfcomm0` or `/dev/usb/lp0`. A printer installed in the system can be used with `cmd:lp -d SK58 -o raw {file}` (macOS and Linux) or, on Windows when shared as SK58, `cmd:copy /b {file} \\localhost\SK58`.
- Bluetooth and USB / serial: Chrome or Edge on the laptop connects to the printer directly. Browsers only allow this on the laptop itself or over HTTPS, so on a phone use "Through the laptop".

## Backup and restore

A backup is made when you close the day and every evening at the time you set (23:30 by default). Point the backup folder at a USB stick or a synced folder under Settings. If the folder cannot be written (for example the USB stick is not plugged in) the backup goes to `data/backups` and the app shows a warning. To restore, pick a backup from the list or upload a `.db` file. The current data is backed up before it is replaced.

## Other settings

The server uses port 8080. To change it, start it with `PORT=9000 node server/server.js`. To keep the data elsewhere, set `BAKERY_DATA_DIR`.

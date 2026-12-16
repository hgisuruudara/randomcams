# Ceylonin Herkut / Ceylon Delights till

An order and receipt till for a small bakery, cafe or market stall. It runs on one Windows laptop and keeps everything in one database file on that laptop. On the laptop it installs as an app with its own window and icon. Phones open it in the browser over Wi-Fi, so nothing has to be installed on them. There is no web hosting and no monthly fee, and it works with no internet connection.

## Install on the Windows laptop

1. Install Node.js (the LTS version, 22.13 or newer) from https://nodejs.org. Keep the default options.
2. Copy this folder to the laptop, for example to `C:\BakeryTill`.
3. Double-click `Install Till (Windows).bat`. It does three things: it sets the till server to start by itself, hidden, each time you sign in to Windows; it asks Windows to let phones on the Wi-Fi reach the till (click Yes when Windows asks); and it opens the till in the browser.
4. In the browser, click Install app at the top of the till (Edge or Chrome). The till now has an icon on the desktop and in the Start menu and opens in its own window. You can pin it to the taskbar.

The first time, you create the shop and your owner account: the shop name, your name, a username, a password and a PIN. The till then shows a recovery code once. Write it down, because it is the only way to reset a forgotten password without another owner. You can also add a sample menu to try things out.

To run the till without installing it, double-click `Start Till (Windows).bat` and keep its window open while you trade. To remove the automatic start, run `scripts\Uninstall Till (Windows).bat`, then uninstall the app from the Start menu.

All data is in `data\bakery.db` inside the till folder. Backups go to `data\backups` unless you choose another folder. The server log is `data\server.log`.

## Updating the till

The till server on the laptop runs the program it loaded when it started, but it sends the screens to the browser fresh from the till folder. After you copy in new files or pull an update, the screens change at once while the server keeps the old version until it restarts. The app then shows an orange bar at the top. An owner taps Restart now in that bar, and the till is back in a few seconds with the update. You can also double-click `Restart Till (Windows).bat` in the till folder, or restart the laptop. Sales are saved the moment they are taken, so a restart loses nothing, and a phone that takes a sale during it sends the sale afterwards. A till started before this bar existed cannot restart from the app: use `Restart Till (Windows).bat` or restart the laptop that one time.

## Open it on a phone

Connect the phone to the same Wi-Fi as the laptop. With no Wi-Fi at a market, turn on the laptop's Mobile hotspot (Settings, Network and internet) and connect the phone to it. Open the address shown under Settings, Open the till on a phone (for example `http://192.168.137.1:8080`), or scan the QR code there. Then add it to the home screen: on Android use the browser menu and "Add to Home screen", on iPhone use Share and "Add to Home Screen".

If the phone cannot connect, check that the Wi-Fi network is set to Private on the laptop (Settings, Network and internet, the network's properties) and run the installer again so the firewall rule is added.

The first time on each phone, sign in with your username (or email) and password. After that the phone shows the PIN pad, and anyone with an account can unlock it with their own PIN. Their name is saved on every sale they take.

## Accounts and sign-in

Each person has their own account with a username, a password and a PIN. The first person to sign up is the owner.

New staff tap Create an account on the sign-in screen and type the shop's 6-digit join code, which the owner finds under Settings, People. The account then waits until the owner taps Approve on the same page. The owner can also add a person directly with a starting password. Owners can also change shop settings, manage people and devices, and make or restore backups.

A device has to be signed in once with a password before the PIN pad works on it, so a PIN on its own cannot open the till on a new phone. The Devices list under Settings shows every device; Remove signs a lost phone out and stops PIN unlock there. Sessions end after 12 hours without use when unlocked with a PIN, and after 30 days when signed in with a password.

After five wrong passwords the account is locked for 15 minutes, and repeated wrong PINs or passwords from one device are slowed down. Forgot password on the sign-in screen sets a new password with the recovery code. If the code is lost, an owner sets a new password for that person under Settings, People. If the owner cannot sign in at all (no password yet, password forgotten and recovery code lost), double-click Reset owner password (Windows).bat in the till folder on the laptop, or run `node server/reset-owner.js`. It asks for a new password, adds a username if the account has none, and shows a new recovery code. Under Settings, My account, each person can change their name, username, email, password and PIN, or make a new recovery code. Changing the password signs the account out on every other device.

Passwords, PINs and recovery codes are stored only as scrypt hashes. Passwords need at least 8 characters with a letter and a number, and PINs cannot be repeated or sequential digits such as 1111 or 1234.

A till that was set up before accounts were added keeps working: devices that were already in use still unlock with a PIN. Each person then chooses a username and password under Settings, My account.

## Checks before saving

The laptop checks every field before anything is saved: required fields, lengths, whole-cent prices, number ranges, dates, emails, PINs and lists such as categories and allergens. It also checks that items, deals, add-ons, events and days that a request refers to exist, and refuses duplicate item names and barcodes. A sale taken online must match the menu's current prices and the stock on hand. Sales queued on a phone while offline are accepted as taken. The forms run the same checks as people type, and when the laptop refuses a value the box it names is outlined in red.

## How it works

The laptop runs a small server (`server\server.js`) that saves each sale to the SQLite database the moment it is taken and sends a live update to every open screen, so the queue and totals change on both devices at once.

Order numbers start at 1 for each selling day and come only from the laptop, so they never repeat within a day. Closing the day (Day screen) resets the numbers, and the next sale opens a new day. The Sales page, the weekly and monthly reports, the events report and the export list each sale on the date it was made. A day that is not closed keeps taking sales on the following dates, and its cash count and order numbers run on. The Order, Sales, Day and Reports screens then show an orange note with the date the day was opened, until someone closes it under Day. The day report still covers everything sold while that day was open. If the phone loses the Wi-Fi link, it keeps taking sales, saves them on the phone and gives the customer a short number such as B1 (B is the phone's register letter). When the link is back it sends them to the laptop without any action from you. The page must stay open on the phone while the link is down. A phone that reloads the page while the laptop is out of reach cannot open the till until the link returns.

Prices include VAT. VAT is off until the owner ticks "Add VAT to sales and show it on the receipt" under Settings, Shop and receipt, and enters the VAT percentage. While it is off, new sales count no VAT and the receipt prints no VAT lines. While it is on, the receipt shows the total "(incl VAT)" and a line such as "TOTAL INCLUDES VAT 14% OF" (with your percentage) and the amount, and the tax report shows VAT per rate. Each item or meal deal can have its own percentage. Tills set up earlier with GST and ABN move to VAT and Business ID once, with VAT off.

## Card payment fee

An owner can add a fixed fee to each card payment, for example the 0.10 that a card payment app charges per payment. Go to Settings, Card payments, tick "Add a card fee to each card payment", type the fee (0.10 or 0,10) and tap Save card fee. Untick the box and save to stop it. While it is on, the order panel shows the price by card under the total, the Card button on the payment screen shows the fee, and the payment screen shows the full amount to take on the card reader. The receipt prints a Card fee line above the total, the card totals in the reports include the fees, the reports show a Card fees box, and the export has a Card fee column. Cash and mobile pay have no fee. A sale keeps the fee its payment screen showed, so the receipt matches what the card reader took even if the fee is changed in the meantime. When VAT is on, the fee is counted in the VAT at the rates of the items in the order.

Check with your card payment provider before you turn it on. The EU Payment Services Directive (Directive (EU) 2015/2366, Article 62(4)) does not allow a charge for paying with a card whose interchange fees are capped by Regulation (EU) 2015/751, which covers consumer debit and credit cards. Finland applies the directive through its Payment Services Act. The fee is off until an owner turns it on.

## Screens

- Order: large item buttons with search by name or barcode (a USB barcode scanner works), categories, meal deals, add-ons, a note per item, customer name, discount by amount or percent, free items, undo and cancel, and a running total. Payment by cash (with change calculator and note buttons), card or mobile pay. Card payments are taken on your own card reader; the app only records the method and amount, with the card fee if the owner turned it on. Amounts can be typed with a dot or a comma (4.50 or 4,50).
- Queue: open orders with items, notes and waiting time; tap Ready, then Collected. A sound plays for each new order.
- Sales: the sales made on the chosen date, reprint, QR code or email receipt, refunds with a reason, and deleting an order taken by mistake (an owner approves with their PIN).
- Reports: live totals for today, cash, card and mobile totals, best sellers, weekly and monthly totals, events compared with costs and profit, the tax summary per rate, and CSV or Excel export.
- Menu: items with price, category, allergens, barcode and photo, add-ons, meal deals, saved menus (for example summer market and winter) with one-tap switching, sold-out switches and stock counts.
- Day: event or location, cash float, costs (pitch fee, fuel, ingredients), and the end-of-day close with a cash count and the difference from the expected cash. Closing saves the leftover stock and makes a backup.
- Settings: install button, screen mode (light, dark, high contrast for sunlight), text size, printer, shop details, my account, people and approvals, devices, backup and restore.

## Receipt printer (SK58, 58 mm paper)

The till is set up for the SINMARK SK58 mini thermal printer: 58 mm wide paper on rolls up to 40 mm across. It prints 48 mm wide (384 dots), centred, so about 5 mm of paper stays blank on each side. The 80 mm and 40 mm paper widths are still available for other printers.

The receipt follows the usual cafe layout: the logo, "Your order number is" and the order number in large print between dashed lines, the shop details, RECEIPT, the order and register number with the date, the items, Subtotal, the total, the payment method and, when VAT is on, the VAT included. A receipt gets longer with each item, as on any till roll.

The till sends the receipt to the printer as a black-and-white picture, not as the printer's own font. The letters are typewriter style in fixed columns, so all amounts line up on the right, and each letter is the same size on any paper (about 3.25 mm tall at Large). On 58 mm paper a line holds 28 letters at Large and 31 at Normal. A long item name wraps inside the space left of the amount, and the amount goes on its last line.

The Print button on a receipt opens the print dialog. It has the receipt at real size on the paper, every print setting, and Print. Changes there are saved for that device and are the same as under Settings, Receipt printing:

- How to print: Straight to the printer (best), Print window, Bluetooth, USB / serial, or Off. In Print window mode on the Windows laptop, an orange box explains that the receipt can come out on its side and lists the laptop's printers, so the owner can switch to Straight to the printer with one tap.
- Page in the print window (Print window only): One page, as long as the receipt (the default), or Printer's paper size, which lets the print window offer paper size, portrait or landscape, margins and scale. Both follow the paper size Windows has for the printer: if that paper is shorter than it is wide, a one-page receipt comes out on its side and small, and Printer's paper size cuts it into pages.
- Paper width: 58 mm (SK58, the default), 80 mm or 40 mm.
- Receipt length: Standard (the default, the full layout above) or Paper saver. Paper saver prints the same order on fewer, tighter lines: the shop name, the address and phone on one line, the Business ID, ORDER and the number in double-size letters, the receipt number and date on one line, the items, the total, the payment, and the VAT included on one line per rate. It leaves out the welcome line, "Served by", the column heads, Subtotal (unless there is a discount) and blank lines. The logo is off in the Paper saver unless you choose Small. With the shop details and VAT filled in, one item takes 53 mm against 152 mm for Standard, three items 60 mm against 160 mm, and fourteen items 100 mm against 213 mm. The line above the preview shows how long the receipt prints in each layout. Like the other print settings, it is saved for each device.
- Letter size: Normal, Large (the default) or Extra large.
- Letter weight: Regular (the default, thin clear letters like a shop receipt), Bold, or Extra bold for a pale printer.
- Logo at the top: Large (the default, about 31 mm wide), Small or Off. In the Paper saver: Small or Off (the default).
- Print as: Sharp picture (the default) or Printer letters. Use Printer letters only if the picture comes out as random symbols.
- Advanced: the print width in dots (384 for 58 mm paper) and "Ask the printer to heat more", which makes the print darker on many small printers. Turn it off if odd symbols appear at the top of the receipt.
- Print a receipt after every sale, and Cut the paper for printers with a cutter.

Width test prints a frame with a mark every millimetre. All four edges of the frame should show on the paper. If the left or right edge is missing, lower the print width under Advanced in steps of 8 dots.

How to connect the printer:

- Straight to the printer (best): install the SK58 in Windows as usual. In the till, as owner, tap the SK58 in the print dialog, or open Settings, Printer on the laptop, and tap it there. The laptop then sends each receipt to the printer as printer data, line by line across the paper, so it comes out upright, at full width, and as long as the order. The Windows paper size, portrait or landscape, margins and scaling play no part. Click Test print. Every other device that used the print window, phones included, switches to Straight to the printer when it next loads the till, and can be set back in its print settings.
- Straight to the printer over a COM port: pair the printer with the laptop in Windows Bluetooth settings. Under More Bluetooth settings, COM Ports, note the Outgoing COM port, for example COM5. Type it under Settings, Printer on the laptop, and click Test print. Any device, phone included, can then print straight to the printer.
- Print window: uses the Windows printer driver. In the print window choose the SK58, no margins and 100% scale, not "fit to page". The print window fits the receipt to the paper size set in the Windows driver, so with a short paper size the receipt comes out on its side and small, or in pieces. Use Straight to the printer, or open Printing preferences for the SK58 in Windows and choose its longest paper size (often 58 x 3276 mm). If the driver has a darkness or density setting, turn it up.
- Bluetooth and USB / serial: Edge or Chrome on the laptop connects to the printer directly.

If the print is still pale, check that the paper is thermal paper and that its coated side faces the print head. Test by scratching the paper with a fingernail: the coated side turns dark. Old or cheap rolls also print pale, and so does a printer whose battery is low.

## Deleting mistaken or test orders

To delete one order, open it under Sales (or tap Delete this order on the receipt right after the sale), choose or type a reason, and have an owner type their PIN. Staff can start the deletion, but it only goes through with an owner's PIN. The items go back in stock unless you untick the box. If it was the last order of the day, its order number is used again for the next order. Use Refund instead when a customer paid and gets the money back, so the refund stays in the reports. Press Enter or tap Delete order after typing the PIN. PIN boxes show dots but are not password boxes, so the browser does not offer a saved or suggested password in them. A dialog with boxes to fill in closes only with its Close button, not by tapping outside it. The deleted order leaves the queue on every device at once; a device that missed the live update catches up within 20 seconds.

To start fresh, for example after practising, an owner goes to Settings, Delete test or mistaken sales. Clear today's sales deletes the open day's sales and restarts the order numbers at 1. Clear all sales and start fresh deletes every sale, closed day and cost, so order and invoice numbers start again at 1. The menu, stock, people and settings stay. Both need the owner's password and the word RESET typed in. A backup is made first, so a reset can be undone with Restore.

Every deletion and reset is listed in the log on the same page, with the time, who asked, who approved and the reason.

## Backup and restore

A backup is made when you close the day and every evening at the time you set (23:30 by default). Point the backup folder at a USB stick (for example `E:\TillBackup`) or a OneDrive folder under Settings. If the folder cannot be written, for example because the USB stick is not plugged in, the backup goes to `data\backups` and the app shows a warning. To restore, pick a backup from the list or upload a `.db` file. The current data is backed up before it is replaced.

## Other settings

The server uses port 8080. To keep the data in another folder, set the `BAKERY_DATA_DIR` environment variable.

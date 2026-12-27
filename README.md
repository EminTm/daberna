# 🎲 دبرنا — مینی‌گیم تلگرام (نسخه ۱، بدون پول)

همه‌چیز رایگان: Cloudflare Workers + Durable Objects + GitHub.

## فایل‌ها
- `wrangler.toml` — تنظیمات Cloudflare
- `src/worker.js` — سرور: احراز هویت تلگرام، ساخت اتاق، قرعه‌کشی، بررسی تک‌خط/دبرنا، پیام به مدیر
- `public/index.html` — صفحه بازی (مینی‌اپ)
- `botfather-cover.png` — عکس ۶۴۰×۳۶۰ برای BotFather

## راه‌اندازی (از گوشی)
1. **BotFather** → `/newbot` → توکن را نگه دار.
2. **GitHub** → ریپوی جدید `daberna` → همین فایل‌ها را با همین پوشه‌بندی آپلود کن.
3. **Cloudflare** → Workers & Pages → Create → Import a repository → `daberna` → Deploy.
   آدرس می‌شود مثل `https://daberna.<اسم‌تو>.workers.dev`
4. Cloudflare → Worker → Settings → Variables and Secrets:
   - `BOT_TOKEN` (Secret) = توکن بات
   - `WEBHOOK_SECRET` (Secret) = یک رمز دلخواه انگلیسی/عدد، مثلاً `dab2026xyz`
   - `BOT_USERNAME` (Text) = یوزرنیم بات بدون @
   - `ADMIN_IDS` (Text) = آیدی عددی تلگرام خودت (از @userinfobot). چند نفر با کاما.
   - `APP_SHORTNAME` (Text) = بعد از مرحله ۵
5. **BotFather** → `/newapp` → بات را انتخاب کن → عنوان و توضیح → عکس `botfather-cover.png` → GIF را با `/empty` رد کن → URL = آدرس Worker → short name مثلاً `play` → همین را در `APP_SHORTNAME` بگذار.
6. در مرورگر یک بار باز کن: `https://آدرس-Worker/setup?key=WEBHOOK_SECRET` → باید `"ok":true` ببینی.
7. در تلگرام به بات `/start` بده → «ورود به بازی».

## تست بدون تلگرام (اختیاری)
متغیر `DEV_MODE=1` بگذار و باز کن: `https://آدرس-Worker/?dev=1&name=Ali` — بعد از تست حتماً پاکش کن.

## روند بازی
مدیر اتاق می‌سازد → لینک را کپی/ارسال می‌کند → بازیکن‌ها وارد می‌شوند و ۱ تا ۱۰ کارت انتخاب می‌کنند →
مدیر تعداد کارت‌ها را می‌بیند و «شروع» می‌زند → هر چند ثانیه یک عدد → بازیکن دکمه «تک‌خط» یا «دبرنا» را می‌زند →
سرور چک می‌کند؛ اگر درست بود به همه اعلام و به مدیر پیام می‌رود. با دبرنا بازی تمام می‌شود و مدیر می‌تواند «دست جدید» بزند.

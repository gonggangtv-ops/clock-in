# ระบบลงเวลาเข้างานบน Cloudflare

หน้าลงเวลาสำหรับแท็บเล็ต และหน้าหลังบ้านสำหรับเจ้าของ ข้อมูลพนักงาน เวลา และรูป เก็บบน Cloudflare
ทุกครั้งที่พนักงานลงเวลา ระบบส่งรูปพร้อมชื่อและเวลาเข้า LINE ของร้าน

ใช้แพ็กเกจฟรีของ Cloudflare ได้ (Workers + Durable Object แบบ SQLite) ไม่ต้องตั้งฐานข้อมูลแยก

## 1. ขึ้นเว็บบน Cloudflare (ครั้งแรกครั้งเดียว)
1. สมัคร Cloudflare แบบฟรี แล้วเปิดเมนู **Workers & Pages** ครั้งแรกจะให้ตั้งชื่อโดเมนย่อย `xxxx.workers.dev`
2. สร้างกุญแจ: รูปโปรไฟล์ → **My Profile → API Tokens → Create Token** → เลือกแบบ **Edit Cloudflare Workers** → คัดลอกไว้
3. คัดลอก **Account ID** (อยู่ในหน้า Workers & Pages ด้านขวา)
4. ใน GitHub ที่เก็บนี้: **Settings → Secrets and variables → Actions → New repository secret** ใส่
   - `CLOUDFLARE_API_TOKEN` = กุญแจจากข้อ 2
   - `CLOUDFLARE_ACCOUNT_ID` = จากข้อ 3
5. merge PR นี้ (หรือ **Actions → Clock-in Cloudflare → Run workflow**) ระบบจะขึ้นที่
   `https://clock-in.xxxx.workers.dev`
6. เปิดเว็บนั้นทันที กด **ผู้ดูแล** แล้วตั้งรหัสผ่านผู้ดูแล (ใครเปิดก่อนจะเป็นคนตั้ง จึงควรทำทันที)

## 2. เชื่อม LINE
LINE Notify ปิดบริการไปแล้ว จึงต้องใช้บัญชี LINE Official Account ของร้าน (แบบฟรีส่งได้ 300 ข้อความต่อเดือน)
1. สร้าง LINE Official Account ของร้าน แล้วใน LINE Official Account Manager ไปที่ **ตั้งค่า → Messaging API → เปิดใช้**
2. เข้า LINE Developers Console เลือก channel ของร้าน
   - แท็บ **Basic settings** คัดลอก **Channel secret**
   - แท็บ **Messaging API** กด **Issue** ที่ **Channel access token (long-lived)** แล้วคัดลอก
3. ใส่ใน GitHub secrets เพิ่มอีก 2 ตัว: `LINE_CHANNEL_ACCESS_TOKEN` และ `LINE_CHANNEL_SECRET`
   แล้วกด **Actions → Clock-in Cloudflare → Run workflow** อีกครั้ง
4. ในแท็บ Messaging API ใส่ **Webhook URL** = `https://clock-in.xxxx.workers.dev/line/webhook` กด **Verify** และเปิด **Use webhook**
5. หน้าหลังบ้าน → แท็บ **LINE** → **เชื่อม LINE** จะได้รหัส 6 หลัก
   - ส่งให้ตัวเอง: เพิ่มบัญชีร้านเป็นเพื่อน แล้วพิมพ์รหัสส่งในแชตนั้น
   - ส่งเข้ากลุ่ม: เปิด "อนุญาตให้บัญชีเข้าร่วมกลุ่ม" ใน LINE Official Account Manager เชิญบัญชีร้านเข้ากลุ่ม แล้วพิมพ์รหัสในกลุ่ม
     (ส่งเข้ากลุ่มนับข้อความตามจำนวนคนในกลุ่ม โควตาจะหมดเร็วกว่า)
6. กด **ส่งข้อความทดสอบ** แล้วเลือกว่าจะส่งรูปเมื่อไหร่ (ทุกครั้ง / เฉพาะเข้างาน / เฉพาะคนมาสาย / ไม่ส่ง)

## 3. ตั้งแท็บเล็ต
1. ติดตั้ง `clock-in.apk` จากหน้า Releases เปิดแอป ใส่ที่อยู่ `https://clock-in.xxxx.workers.dev`
2. กด **ผู้ดูแล** เข้าสู่ระบบ → แท็บ **ตั้งค่า** → **ตั้งเครื่องนี้เป็นเครื่องลงเวลา** → **ออกจากระบบ**
3. เพิ่มพนักงานในแท็บ **พนักงาน** และกด **บัตร QR** เพื่อพิมพ์บัตร

แท็บเล็ตที่ไม่ได้ตั้งเป็นเครื่องลงเวลาจะลงเวลาไม่ได้ เจ้าของดูหลังบ้านจากมือถือได้ที่ `https://clock-in.xxxx.workers.dev/#admin`
ถ้าแท็บเล็ตหาย เข้าหลังบ้าน → ตั้งค่า → กด **เลิกใช้เครื่องนี้**

## สำหรับนักพัฒนา
- `src/index.js` เซิร์ฟเวอร์ (Worker + Durable Object `ClockStore`), `src/page.html` หน้าลงเวลาและหลังบ้าน
- ลองบนเครื่อง: `npx wrangler dev` (ใส่ LINE ทดสอบใน `.dev.vars`)
- รูปเก็บใน SQLite ของ Durable Object (ย่อเหลือกว้าง 720 px ราว 50–100 KB ต่อรูป) เปิดดูได้ที่ `/photo/<id>.jpg` ด้วยรหัสสุ่มที่เดาไม่ได้ เพราะ LINE ต้องดึงรูปจากลิงก์สาธารณะ

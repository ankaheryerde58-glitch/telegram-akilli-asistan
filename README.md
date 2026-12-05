# Telegram Akıllı Asistan

Kişisel Telegram hesabına MTProto ile bağlanan, gelen özel mesajlara OpenAI üzerinden otomatik yanıt üreten küçük bir panel.

## Render kurulumu
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Node sürümü: package.json içindeki engines alanı

Render Environment:
- `DASHBOARD_PASSWORD`: Panel için güçlü, benzersiz parola.
- `ENCRYPTION_KEY`: 64 karakter hex (32 byte) rastgele anahtar.
- `DATA_DIR`: Kalıcı disk bağlanırsa `/var/data`.

Anahtar üretmek için yerel bilgisayarda:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Önemli kalıcılık uyarısı
Render ücretsiz servisinin dosya sistemi kalıcı değildir. Telegram oturumunun ve ayarların yeniden dağıtım/yeniden başlatma sonrası korunması için Render üzerinde kalıcı disk gerekir; bu özellik ücret doğurabilir. Ücretli disk veya plan, açık onay olmadan oluşturulmamalıdır.

## İlk kullanım
1. `my.telegram.org` üzerinden kendi Telegram API ID ve API Hash bilgilerini al.
2. Panelde Telegram API bilgilerini ve OpenAI API anahtarını girip kaydet.
3. Telefon numaranı +905... biçiminde gir ve Telegram koduyla doğrula.
4. Bağlandıktan sonra otomatik yanıt anahtarını kendin aç.

Asistan yalnızca birebir özel sohbetlerde gelen mesajları yanıtlar; grup/kanallara yazmaz ve kendiliğinden yeni sohbet başlatmaz. Otomatik yanıt varsayılan olarak kapalıdır. Telegram giriş kodunu, iki aşamalı şifreni ve API anahtarlarını sohbetlerde kimseyle paylaşma.

# QuickRequest

Üyelik gerektirmeyen, Postman benzeri hafif bir API istemcisi. Sunucuda hiçbir şey saklanmaz.

## Veriler nerede saklanır?

Sekmeler, kayıtlı istekler ve geçmiş (son 500) tarayıcının **IndexedDB**'sinde tutulur. Gelen yanıtlar saklanmaz. Veriler cihaza, tarayıcıya ve site adresine özeldir: `localhost` ile Vercel adresinin verileri ayrıdır. Uygulama, tarayıcıdan verileri kendi kendine silmemesini (`navigator.storage.persist()`) ister.

Yedeklemek ya da başka cihaza taşımak için sol alttaki **Export** ile JSON dosyası indir, diğer tarafta **Import** ile yükle. Import mevcut verilerin üzerine yazmaz, eksik olanları ekler. Export dosyası token ve şifre içerebilir, güvenli bir yerde sakla.

## Özellikler

- Çoklu sekme, GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS
- Params (URL ile senkron), Headers (otomatik eklenen header'lar görünür), Authorization (Bearer, Basic, API Key)
- Body: raw (JSON/Text/XML/HTML/JS + Beautify), x-www-form-urlencoded, form-data (dosya dahil)
- Yanıt: status, süre, boyut, Pretty (renkli JSON) / Raw / Preview, header'lar, kopyala, indir
- URL alanına **cURL yapıştırınca** isteğe dönüştürür; `</>` ile isteği cURL olarak alırsın
- Save, History, Share (isteği linkin içine gömer, sunucuda bir şey saklanmaz)
- Kısayollar: `Ctrl/⌘ + Enter` gönder, `Ctrl/⌘ + S` kaydet

## CORS ve proxy

Tarayıcı başka sitelere doğrudan istek atınca CORS engeline takılır. Bu yüzden istekler varsayılan olarak `api/proxy.js` (Vercel serverless function) üzerinden gider. Proxy güvenlik için localhost ve özel ağ adreslerine (10.x, 192.168.x, 169.254.x…) istek atmaz. Yerel bir API'yi denemek için isteğin **Settings** sekmesinden "Send via proxy"yi kapat; istek doğrudan tarayıcından gider.

## Yerelde çalıştırma

```bash
npm run dev
```

http://localhost:3000 adresini aç. (Node 20+ gerekir, bağımlılık yok.)

## Vercel'e yayınlama

1. Repoyu GitHub'a push'la.
2. vercel.com → **Add New… → Project** → bu repoyu seç.
3. Framework Preset: **Other**, build ayarlarını boş bırak → **Deploy**.

`vercel.json` statik dosyaları `public/` klasöründen sunar, `api/proxy.js` otomatik olarak fonksiyon olur.

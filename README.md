# Edukasi Museum Mulawarman

## Menjalankan situs dan chat AI

Gunakan Node.js 18 atau lebih baru. Chat membutuhkan provider yang mendukung format OpenAI Chat Completions.

Di PowerShell, isi pengaturan dari provider AI Anda lalu jalankan server:

```powershell
$env:AI_API_URL = 'https://alamat-provider-anda/v1/chat/completions'
$env:AI_MODEL = 'nama-model-dari-provider'
$env:AI_API_KEY = 'api-key-anda'
npm start
```

Buka `http://localhost:3000` di komputer yang menjalankan server. Untuk mengakses dari perangkat lain, gunakan alamat IP lokal komputer server, misalnya `http://192.168.1.10:3000`. Endpoint harus berupa URL lengkap ke endpoint chat completions. Untuk endpoint lokal, `AI_API_KEY` dapat dikosongkan. Jangan menyimpan atau mengirim API key di `index.html`, repositori, maupun browser.

Server membatasi ukuran pesan dan jumlah permintaan per alamat IP. Bila kredensial atau endpoint belum dikonfigurasi, widget akan menampilkan pesan kesalahan.

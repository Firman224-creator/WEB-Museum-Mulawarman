const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const rootDirectory = __dirname;
const maxBodyBytes = 48 * 1024;
const maxMessages = 12;
const maxMessageLength = 2000;
const rateLimitWindowMs = 60 * 1000;
const rateLimitMaxRequests = 12;
const requestCounts = new Map();
const contentTypes = {
    '.html': 'text/html; charset=utf-8',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp'
};

function sendJson(response, status, body) {
    response.writeHead(status, {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
    });
    response.end(JSON.stringify(body));
}

function isRateLimited(clientAddress) {
    const now = Date.now();
    const record = requestCounts.get(clientAddress);

    if (!record || now - record.startedAt >= rateLimitWindowMs) {
        requestCounts.set(clientAddress, { startedAt: now, count: 1 });
        return false;
    }

    if (record.count >= rateLimitMaxRequests) return true;
    record.count += 1;
    return false;
}

function readJsonBody(request) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let tooLarge = false;

        request.on('data', chunk => {
            size += chunk.length;
            if (size > maxBodyBytes) {
                tooLarge = true;
                chunks.length = 0;
            } else if (!tooLarge) {
                chunks.push(chunk);
            }
        });
        request.on('end', () => {
            if (tooLarge) {
                const error = new Error('Ukuran pesan terlalu besar.');
                error.status = 413;
                reject(error);
                return;
            }

            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                const error = new Error('Format permintaan tidak valid.');
                error.status = 400;
                reject(error);
            }
        });
        request.on('error', reject);
    });
}

function getAIConfiguration() {
    const endpointValue = process.env.AI_API_URL;
    const apiKey = process.env.AI_API_KEY;
    const model = process.env.AI_MODEL;

    if (!endpointValue || !model) {
        throw new Error('AI_API_URL dan AI_MODEL harus dikonfigurasi di server.');
    }

    let endpoint;
    try {
        endpoint = new URL(endpointValue);
    } catch {
        throw new Error('AI_API_URL bukan URL yang valid.');
    }

    const localHosts = ['localhost', '127.0.0.1', '[::1]'];
    const isLocalEndpoint = localHosts.includes(endpoint.hostname);
    if (endpoint.username || endpoint.password ||
        (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && isLocalEndpoint))) {
        throw new Error('AI_API_URL harus menggunakan HTTPS, kecuali endpoint lokal.');
    }
    if (!isLocalEndpoint && !apiKey) {
        throw new Error('AI_API_KEY harus dikonfigurasi untuk layanan AI eksternal.');
    }

    return { endpoint, apiKey, model };
}

async function handleChat(request, response) {
    if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST');
        sendJson(response, 405, { error: 'Metode permintaan tidak didukung.' });
        return;
    }

    if (!String(request.headers['content-type'] || '').includes('application/json')) {
        sendJson(response, 415, { error: 'Permintaan harus menggunakan format JSON.' });
        return;
    }

    if (isRateLimited(request.socket.remoteAddress || 'unknown')) {
        sendJson(response, 429, { error: 'Terlalu banyak pertanyaan. Silakan coba lagi sebentar.' });
        return;
    }

    let payload;
    try {
        payload = await readJsonBody(request);
    } catch (error) {
        sendJson(response, error.status || 400, { error: error.message || 'Permintaan tidak dapat dibaca.' });
        return;
    }

    const messages = payload && payload.messages;
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > maxMessages) {
        sendJson(response, 400, { error: 'Riwayat percakapan tidak valid.' });
        return;
    }

    const validMessages = messages.every(message =>
        message &&
        (message.role === 'user' || message.role === 'assistant') &&
        typeof message.content === 'string' &&
        message.content.trim().length > 0 &&
        message.content.length <= maxMessageLength
    );
    if (!validMessages || messages[messages.length - 1].role !== 'user') {
        sendJson(response, 400, { error: 'Pesan kosong atau terlalu panjang.' });
        return;
    }

    let configuration;
    try {
        configuration = getAIConfiguration();
    } catch (error) {
        sendJson(response, 503, { error: `Layanan AI belum siap: ${error.message}` });
        return;
    }

    const developerMessage = {
        role: 'developer',
        content: 'Anda adalah asisten edukasi Museum Mulawarman. Jawab dalam bahasa Indonesia dengan jelas dan ramah. Bantu pertanyaan tentang Museum Mulawarman, sejarah Kutai, koleksi, dan materi edukasi. Jangan mengarang fakta sejarah; jika tidak yakin, katakan bahwa informasinya perlu diverifikasi. Untuk pertanyaan yang tidak terkait museum atau edukasi, arahkan kembali dengan sopan.'
    };
    const headers = { 'Content-Type': 'application/json' };
    if (configuration.apiKey) headers.Authorization = `Bearer ${configuration.apiKey}`;

    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 45 * 1000);
    try {
        const providerResponse = await fetch(configuration.endpoint, {
            method: 'POST',
            headers,
            signal: abortController.signal,
            body: JSON.stringify({
                model: configuration.model,
                messages: [developerMessage, ...messages],
                reasoning_effort: 'low',
                max_completion_tokens: 1000
            })
        });

        let providerData;
        try {
            providerData = await providerResponse.json();
        } catch {
            sendJson(response, 502, { error: 'Layanan AI mengirim balasan yang tidak valid.' });
            return;
        }

        if (!providerResponse.ok) {
            const status = providerResponse.status === 429 ? 429 : 502;
            const providerError = providerData &&
                providerData.error &&
                typeof providerData.error.message === 'string'
                ? providerData.error.message.trim().slice(0, 300)
                : '';
            const detail = providerError ? `: ${providerError}` : '';
            sendJson(response, status, {
                error: `Layanan AI gagal memproses pertanyaan (HTTP ${providerResponse.status})${detail}.`
            });
            return;
        }

        const content = providerData &&
            providerData.choices &&
            providerData.choices[0] &&
            providerData.choices[0].message &&
            providerData.choices[0].message.content;
        const reply = typeof content === 'string'
            ? content.trim()
            : Array.isArray(content)
                ? content.map(part => typeof part.text === 'string' ? part.text : '').join('').trim()
                : '';

        if (!reply) {
            sendJson(response, 502, { error: 'Layanan AI tidak mengirim jawaban.' });
            return;
        }

        sendJson(response, 200, { reply: reply.slice(0, 8000) });
    } catch (error) {
        const status = error.name === 'AbortError' ? 504 : 502;
        const message = status === 504
            ? 'Layanan AI terlalu lama merespons. Silakan coba lagi.'
            : 'Tidak dapat terhubung ke layanan AI. Periksa konfigurasi server.';
        sendJson(response, status, { error: message });
    } finally {
        clearTimeout(timeout);
    }
}

function servePublicFile(request, response, pathname) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' });
        response.end('Metode permintaan tidak didukung.');
        return;
    }

    let fileName;
    try {
        fileName = decodeURIComponent(pathname === '/' ? '/index.html' : pathname).slice(1);
    } catch {
        response.writeHead(400);
        response.end('URL tidak valid.');
        return;
    }

    const isIndex = fileName === 'index.html';
    const isPublicImage = /^[A-Za-z0-9 _().-]+\.(?:jpeg|jpg|png|svg|webp)$/i.test(fileName);
    if ((!isIndex && !isPublicImage) || fileName.includes('/') || fileName.includes('\\') || fileName.startsWith('.')) {
        response.writeHead(404);
        response.end('Tidak ditemukan.');
        return;
    }

    const filePath = path.join(rootDirectory, fileName);
    fs.readFile(filePath, (error, content) => {
        if (error) {
            response.writeHead(error.code === 'ENOENT' ? 404 : 500);
            response.end(error.code === 'ENOENT' ? 'Tidak ditemukan.' : 'Gagal membaca berkas.');
            return;
        }

        response.writeHead(200, {
            'Cache-Control': isIndex ? 'no-cache' : 'public, max-age=3600',
            'Content-Length': content.length,
            'Content-Type': contentTypes[path.extname(fileName).toLowerCase()],
            'X-Content-Type-Options': 'nosniff'
        });
        response.end(request.method === 'HEAD' ? undefined : content);
    });
}

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT harus berupa angka antara 1 dan 65535.');
}

const server = http.createServer((request, response) => {
    let requestUrl;
    try {
        requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    } catch {
        response.writeHead(400);
        response.end('URL tidak valid.');
        return;
    }

    if (requestUrl.pathname === '/api/chat') {
        handleChat(request, response);
        return;
    }
    if (requestUrl.pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: 'Endpoint tidak ditemukan.' });
        return;
    }

    servePublicFile(request, response, requestUrl.pathname);
});

server.listen(port, host, () => {
    console.log(`Museum Mulawarman berjalan di http://localhost:${port} (bind ${host})`);
});

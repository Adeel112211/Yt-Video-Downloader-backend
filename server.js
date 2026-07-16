/**
 * SaveFrom-style backend
 * 1) /api/info  → title, thumbnail, quality list (+ direct CDN URLs when available)
 * 2) /api/go    → refresh signed URL + 302 redirect to YouTube CDN (instant)
 * Optional merge endpoints kept for HD+audio when progressive isn't available.
 */
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ytExe = require('youtube-dl-exec');
const ffmpegPath = require('ffmpeg-static');

const isLinux = process.platform === 'linux';
const ytBinary = isLinux ? path.join(__dirname, 'bin', 'yt-dlp_wrapper.sh') : null;
const youtubedl = isLinux ? ytExe.create(ytBinary) : ytExe;

const app = express();
const PORT = process.env.PORT || 5000;
const PROXY = process.env.PROXY_URL || '';
const PUBLIC_API = process.env.PUBLIC_API_URL || `http://localhost:${PORT}`;

// Hostinger / Linux: ensure binaries are executable
try {
    if (isLinux) {
        if (ytBinary && fs.existsSync(ytBinary)) fs.chmodSync(ytBinary, 0o755);
        const zipApp = path.join(__dirname, 'bin', 'yt-dlp_zipapp');
        if (fs.existsSync(zipApp)) fs.chmodSync(zipApp, 0o755);
    }
    if (ffmpegPath && fs.existsSync(ffmpegPath)) fs.chmodSync(ffmpegPath, 0o755);
} catch (e) {
    console.error('Failed to chmod binaries:', e);
}

const YT_HEADERS = [
    'referer:https://www.youtube.com/',
    'user-agent:Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
];

app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: true, credentials: false }));
app.use(express.json());
app.use('/api/', rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    message: { error: 'Too many requests, try again shortly.' },
    standardHeaders: true,
    legacyHeaders: false,
}));

function baseYtOptions(extra = {}) {
    const opts = {
        noWarnings: true,
        noCheckCertificates: true,
        noPlaylist: true,
        // Default client — do NOT force ios/web (those often omit real formats)
        addHeader: YT_HEADERS,
        ...extra,
    };
    const cookiesPath = path.join(__dirname, 'cookies.txt');
    if (fs.existsSync(cookiesPath)) opts.cookies = cookiesPath;
    if (PROXY) opts.proxy = PROXY;
    return opts;
}

function heightOf(f) {
    if (f.height) return f.height;
    const m = String(f.resolution || '').match(/(\d+)\s*$/);
    return m ? parseInt(m[1], 10) : 0;
}
function isStoryboard(f) {
    const id = String(f.format_id || '');
    return id.startsWith('sb') || f.ext === 'mhtml' || f.format_note === 'storyboard';
}
function hasVideo(f) { return f.vcodec && f.vcodec !== 'none'; }
function hasAudio(f) { return f.acodec && f.acodec !== 'none'; }
function filesizeOf(f) { return f.filesize || f.filesize_approx || 0; }

function preferVideo(a, b) {
    const score = (f) => {
        let s = 0;
        if (f.ext === 'mp4') s += 5;
        if (String(f.vcodec || '').startsWith('avc1')) s += 4;
        s -= (f.tbr || 0) / 5000;
        return s;
    };
    return score(a) - score(b);
}

function safeFilename(title, ext) {
    const ascii = String(title || 'video')
        .normalize('NFKD')
        .replace(/[^\x20-\x7E]/g, '')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || 'video';
    return `${ascii}.${ext || 'mp4'}`;
}

function contentDispositionHeader(title, ext) {
    const asciiName = safeFilename(title, ext);
    const utf8Name = `${String(title || 'video').replace(/[<>:"/\\|?*\x00-\x1F]/g, '').trim().slice(0, 120) || 'video'}.${ext || 'mp4'}`;
    return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(utf8Name)}`;
}

/** SaveFrom-style go URL (always opens/redirects to fresh CDN link) */
function goUrl(pageUrl, formatId, title, { inline = false } = {}) {
    const qs = new URLSearchParams({
        url: pageUrl,
        format: formatId,
        title: title || 'video',
    });
    if (inline) qs.set('inline', '1');
    return `${PUBLIC_API}/api/go?${qs}`;
}

/**
 * SaveFrom link sets:
 * - with_audio: progressive (video+audio) = instant CDN
 *               + DASH heights that need merge (optional slower path)
 * - without_audio: video-only = instant CDN (new tab)
 * - audio_only: instant CDN
 */
function buildDownloadLinks(info, pageUrl) {
    const formats = (info.formats || []).filter((f) => f && !isStoryboard(f) && (f.url || f.format_id));
    const progressive = formats.filter((f) => hasVideo(f) && hasAudio(f));
    const videoOnly = formats.filter((f) => hasVideo(f) && !hasAudio(f));
    const audioOnly = formats.filter((f) => !hasVideo(f) && hasAudio(f));
    const bestAudio = audioOnly.slice().sort((a, b) => (b.abr || 0) - (a.abr || 0) || filesizeOf(b) - filesizeOf(a))[0];
    const audioSize = bestAudio ? filesizeOf(bestAudio) : 0;
    const title = info.title || 'video';

    // Progressive = true SaveFrom instant (with sound)
    const withAudioByHeight = new Map();
    for (const f of progressive) {
        const h = heightOf(f) || 360;
        const prev = withAudioByHeight.get(h);
        if (!prev || preferVideo(f, prev.format) > 0) {
            withAudioByHeight.set(h, { kind: 'instant', format: f });
        }
    }
    // Higher DASH = optional merge (not classic SaveFrom, but keeps HD+audio)
    for (const f of videoOnly) {
        const h = heightOf(f);
        if (!h || withAudioByHeight.has(h)) continue;
        const prev = withAudioByHeight.get(h);
        if (!prev || preferVideo(f, prev.format) > 0) {
            withAudioByHeight.set(h, { kind: 'merge', format: f });
        }
    }

    const with_audio = [...withAudioByHeight.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([height, entry]) => {
            const f = entry.format;
            const needsMerge = entry.kind === 'merge';
            return {
                format_id: f.format_id,
                label: `${height}p`,
                height,
                ext: f.ext || 'mp4',
                filesize: filesizeOf(f) + (needsMerge ? audioSize : 0),
                has_audio: true,
                needs_merge: needsMerge,
                // Direct CDN URL when yt-dlp provided one (SaveFrom-style)
                direct_url: (!needsMerge && f.url) ? f.url : null,
                quality_note: needsMerge ? 'Video + Audio (prepare)' : 'Video + Audio · instant',
                download_url: needsMerge
                    ? `${PUBLIC_API}/api/prepare-merged?url=${encodeURIComponent(pageUrl)}&format=${encodeURIComponent(f.format_id)}`
                    : goUrl(pageUrl, f.format_id, title, { inline: true }),
            };
        });

    const noAudioByHeight = new Map();
    for (const f of videoOnly) {
        const h = heightOf(f);
        if (!h) continue;
        const prev = noAudioByHeight.get(h);
        if (!prev || preferVideo(f, prev) > 0) noAudioByHeight.set(h, f);
    }

    const without_audio = [...noAudioByHeight.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([height, f]) => ({
            format_id: f.format_id,
            label: `${height}p`,
            height,
            ext: f.ext || 'mp4',
            filesize: filesizeOf(f),
            has_audio: false,
            needs_merge: false,
            direct_url: f.url || null,
            quality_note: 'Video only · instant',
            download_url: goUrl(pageUrl, f.format_id, title, { inline: true }),
        }));

    const audio_only = bestAudio
        ? [{
            format_id: bestAudio.format_id,
            label: 'MP3 / Audio',
            height: 0,
            ext: bestAudio.ext || 'm4a',
            filesize: filesizeOf(bestAudio),
            has_audio: true,
            needs_merge: false,
            direct_url: bestAudio.url || null,
            quality_note: 'Audio only · instant',
            download_url: goUrl(pageUrl, bestAudio.format_id, title, { inline: true }),
        }]
        : [];

    return {
        with_audio,
        without_audio,
        audio_only,
        links: [...with_audio, ...audio_only],
    };
}

// ─── SaveFrom: video info + quality buttons ───
app.get('/api/info', async (req, res) => {
    const { url } = req.query;
    if (!url) return res.status(400).json({ error: 'URL is required' });

    try {
        console.log(`SaveFrom info: ${url}`);
        const info = await youtubedl(url, baseYtOptions({
            dumpJson: true,
            preferFreeFormats: true,
        }));

        const linkSets = buildDownloadLinks(info, url);
        const thumb =
            info.thumbnail ||
            (Array.isArray(info.thumbnails) && info.thumbnails.length
                ? info.thumbnails[info.thumbnails.length - 1].url
                : null);

        res.json({
            title: info.title,
            thumbnail: thumb,
            duration: info.duration,
            webpage_url: info.webpage_url || url,
            mode: 'savefrom',
            links: linkSets.links,
            with_audio: linkSets.with_audio,
            without_audio: linkSets.without_audio,
            audio_only: linkSets.audio_only,
        });
    } catch (error) {
        console.error('Info error:', error);
        res.status(500).json({
            error: 'Failed to fetch video information',
            details: error.stderr || error.message || String(error),
        });
    }
});

/**
 * SaveFrom core: resolve a fresh googlevideo URL and 302 redirect.
 * Browser / new tab then hits YouTube CDN directly — no file stored on our server.
 */
app.get('/api/go', async (req, res) => {
    const { url, format, title, inline } = req.query;
    if (!url) return res.status(400).send('URL is required');

    try {
        console.log(`SaveFrom go: format=${format || 'best'}`);
        const streamUrl = await youtubedl(url, baseYtOptions({
            getUrl: true,
            format: format || 'best[ext=mp4]/best',
        }));

        const firstUrl = String(streamUrl).trim().split(/\r?\n/).find((line) => /^https?:\/\//i.test(line));
        if (!firstUrl) {
            return res.status(502).send('Could not resolve a download URL for this format.');
        }

        // inline=1 → open/play in tab (SaveFrom). Otherwise hint as attachment.
        if (String(inline) !== '1') {
            const extGuess = String(format || '').match(/^(139|140|249|250|251)/) ? 'm4a' : 'mp4';
            res.setHeader('Content-Disposition', contentDispositionHeader(title, extGuess));
        }
        res.redirect(302, firstUrl);
    } catch (error) {
        console.error('Go error:', error);
        res.status(500).send('Failed to start download: ' + (error.stderr || error.message || error));
    }
});

// ─── Optional: HD merge (when progressive with-audio isn't available) ───
const downloadPromises = {};
const downloadErrors = {};
const downloadReady = new Set();

function findMergedFile(tempPrefix) {
    const files = fs.readdirSync(__dirname);
    const finalRe = new RegExp(`^${tempPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[^.]+$`);
    return files.find((f) => finalRe.test(f) && !f.endsWith('.part') && !f.endsWith('.ytdl'));
}

function startMergedDownload(url, format) {
    const hash = crypto.createHash('md5').update(url + (format || 'best')).digest('hex');
    const tempPrefix = `merged-${hash}`;

    if (downloadReady.has(hash)) {
        const existing = findMergedFile(tempPrefix);
        if (existing) return { hash, promise: Promise.resolve(path.join(__dirname, existing)) };
        downloadReady.delete(hash);
    }

    const existing = findMergedFile(tempPrefix);
    if (existing && !downloadPromises[hash]) {
        downloadReady.add(hash);
        return { hash, promise: Promise.resolve(path.join(__dirname, existing)) };
    }

    if (!downloadPromises[hash]) {
        delete downloadErrors[hash];
        downloadReady.delete(hash);

        downloadPromises[hash] = (async () => {
            try {
                const tempPathTemplate = path.join(__dirname, `${tempPrefix}.%(ext)s`);
                console.log(`Merge HD+audio: ${format || 'best'}`);
                await youtubedl(url, baseYtOptions({
                    ffmpegLocation: ffmpegPath,
                    concurrentFragments: 16,
                    format: format
                        ? `${format}+bestaudio[ext=m4a]/${format}+bestaudio/${format}/best`
                        : 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best',
                    mergeOutputFormat: 'mp4',
                    output: tempPathTemplate,
                    continue: true,
                }));
                const downloadedFile = findMergedFile(tempPrefix);
                if (!downloadedFile) throw new Error('Merge finished but output file was not found.');
                downloadReady.add(hash);
                return path.join(__dirname, downloadedFile);
            } catch (err) {
                delete downloadPromises[hash];
                downloadReady.delete(hash);
                downloadErrors[hash] = err.stderr || err.message || String(err);
                throw err;
            }
        })();
    }

    return { hash, promise: downloadPromises[hash] };
}

app.get('/api/prepare-merged', (req, res) => {
    const { url, format } = req.query;
    if (!url) return res.status(400).json({ error: 'URL is required' });
    try {
        const { hash } = startMergedDownload(url, format);
        const ready = downloadReady.has(hash) && !!findMergedFile(`merged-${hash}`);
        res.json({
            hash,
            status: ready ? 'ready' : (downloadErrors[hash] ? 'error' : 'preparing'),
            error: downloadErrors[hash] || undefined,
        });
    } catch (error) {
        res.status(500).json({ error: error.message || String(error) });
    }
});

app.get('/api/merged-status', (req, res) => {
    const { hash } = req.query;
    if (!hash || !/^[a-f0-9]{32}$/.test(hash)) {
        return res.status(400).json({ error: 'Valid hash is required' });
    }
    const tempPrefix = `merged-${hash}`;
    if (downloadPromises[hash] && !downloadReady.has(hash)) {
        return res.json({ status: 'preparing', hash });
    }
    if (findMergedFile(tempPrefix)) {
        downloadReady.add(hash);
        return res.json({ status: 'ready', hash });
    }
    if (downloadErrors[hash]) return res.json({ status: 'error', hash, error: downloadErrors[hash] });
    if (downloadPromises[hash]) return res.json({ status: 'preparing', hash });
    return res.json({ status: 'unknown', hash });
});

app.get('/api/download-merged', async (req, res) => {
    const { url, format, hash: hashQuery, title } = req.query;
    try {
        let actualPath;
        if (hashQuery && /^[a-f0-9]{32}$/.test(hashQuery)) {
            if (downloadPromises[hashQuery] && !downloadReady.has(hashQuery)) {
                return res.status(409).json({ error: 'File not ready yet.' });
            }
            const file = findMergedFile(`merged-${hashQuery}`);
            if (!file) return res.status(409).json({ error: 'File not ready yet.' });
            actualPath = path.join(__dirname, file);
        } else if (url) {
            actualPath = await startMergedDownload(url, format).promise;
        } else {
            return res.status(400).send('URL or hash is required');
        }
        if (req.destroyed || req.socket.destroyed) return;
        res.download(actualPath, safeFilename(title, path.extname(actualPath).slice(1) || 'mp4'));
    } catch (error) {
        console.error('Merge error:', error);
        if (!res.headersSent) res.status(500).send('Failed to merge: ' + (error.message || error));
    }
});

app.get('/api/health', (_req, res) => {
    res.json({ ok: true, mode: 'savefrom-style', port: PORT });
});

app.listen(PORT, () => {
    console.log(`SaveFrom-style backend → http://localhost:${PORT}`);
    console.log(`  GET /api/info?url=...`);
    console.log(`  GET /api/go?url=...&format=...&inline=1   (CDN redirect)`);
});
